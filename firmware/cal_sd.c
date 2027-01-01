/*
 * Calibration storage on an SD card, without a filesystem. See cal_sd.h.
 * Uses spi_buffer as its work area, as the display does: call from the UI thread only.
 */
#include "ch.h"
#include "hal.h"
#include "nanovna.h"

#ifdef __SD_RAW_CAL__
#include <string.h>
#include "cal_sd.h"

_Static_assert(sizeof(properties_t) <= SDC_SECTORS * 512, "calibration does not fit its sectors");
_Static_assert(offsetof(properties_t, _cal_status) < 510, "header fields must be in the first sector");
_Static_assert(sizeof(spi_buffer) >= 512, "work area too small");

uint64_t sdc_have, sdc_thru;
static bool sdc_ours;                     // the card was prepared here: nothing else can be in the gap
uint8_t sdc_why;

#define SDC_BUF   ((uint8_t *)spi_buffer)
#define SDC_HEAD  ((const properties_t *)spi_buffer)
#define SDC_WHOLE (sizeof(properties_t) / 512)            // whole sectors
#define SDC_TAIL  (sizeof(properties_t) % 512)            // bytes in the last one

#define sdc_rd sd_read
#define sdc_wr sd_write
static uint32_t sdc_sector(int k) { return SDC_FIRST + k * SDC_SECTORS; }

// The card shares its bus and work area with the display. A USB command such as capture may run in the
// middle of UI work, so while the card is in use such commands wait, and one already running ends first.
static uint8_t sdc_lock(uint8_t op) {
  uint8_t ui = sweep_mode & SWEEP_UI_MODE;
  sweep_mode &= ~SWEEP_UI_MODE;
  // A command whose reader is gone never ends: it can't be using the display either, so don't wait for ever
  for (int i = 0; shell_direct && i < 1000; i++) chThdSleepMilliseconds(1);
  lcd_bulk_finish();
  sd_start(op);
  return ui;
}
static void sdc_unlock(uint8_t *ui) { sd_end(); sweep_mode |= *ui; }
#define SDC_GUARD(op)  uint8_t guard __attribute__((cleanup(sdc_unlock))) = sdc_lock(op)

uint16_t sdc_last;

// At power-on: an operation that never ended, and a first hello to the card, which may disturb the display's bus without it
void sdc_boot(void) {
  uint32_t v = get_backup_data32(3);
  if (v >> 24 == 0x5D) sdc_last = v;
  sd_start(0);
  sd_init();
  sd_end();
}

int sdc_check_mbr(const uint8_t *s) {
  sdc_why = SDC_WHY_TABLE;
  if (s[510] != 0x55 || s[511] != 0xAA) return SDC_BAD_LAYOUT;                // never formatted
  if (!memcmp(s + 54, "FAT", 3) || !memcmp(s + 82, "FAT", 3) || !memcmp(s + 3, "EXFAT", 5) || !memcmp(s + 3, "NTFS", 4))
    return SDC_BAD_LAYOUT;                                                    // a volume with no partition table
  bool any = false;
  sdc_ours = s[447] == 0xFF && s[448] == 0xFF && s[449] == 0xFF && s[454] == 0 && s[455] == SDC_PART >> 8 && !s[456] && !s[457];
  for (const uint8_t *e = s + 446; e < s + 510; e += 16) {
    if (e[0] & 0x7F) return SDC_BAD_LAYOUT;                                   // not a partition table
    if (e[4] == 0) continue;
    uint32_t lba = e[8] | e[9] << 8 | e[10] << 16 | (uint32_t)e[11] << 24;
    if (e[4] == 0xEE) { sdc_why = SDC_WHY_GPT; return SDC_BAD_LAYOUT; }
    if (lba < SDC_END) { sdc_why = SDC_WHY_ROOM; return SDC_BAD_LAYOUT; }     // the gap is too small
    any = true;
  }
  return any ? SDC_OK : SDC_BAD_LAYOUT;
}

// First sector of place k in the work area; false if it can't be read
static bool sdc_head(int k) { return sdc_rd(sdc_sector(k), SDC_BUF, 1); }

static void sdc_mark(int k, bool have, bool thru) {
  uint64_t b = 1ull << k;
  sdc_have = have ? sdc_have | b : sdc_have & ~b;
  sdc_thru = have && thru ? sdc_thru | b : sdc_thru & ~b;
}

int sdc_scan(bool (*ok)(int k, uint32_t f0, uint32_t f1)) {
  sdc_have = sdc_thru = 0;
  SDC_GUARD(SDO_SCAN);
  if (!sd_init()) return SDC_NO_CARD;
  if (!sdc_rd(0, SDC_BUF, 1)) return SDC_ERROR;
  int r = sdc_check_mbr(SDC_BUF);
  for (int k = 0; r == SDC_OK && k < SDC_COUNT; k++) {
    if (!sdc_head(k)) { sdc_have = sdc_thru = 0; return SDC_ERROR; }
    sdc_mark(k, SDC_HEAD->magic == PROPERTIES_MAGIC && (SDC_HEAD->_cal_status & CALSTAT_APPLY) &&
             ok(k, SDC_HEAD->_cal_frequency0, SDC_HEAD->_cal_frequency1), SDC_HEAD->_cal_status & CALSTAT_ET);
  }
  return r;
}

bool sdc_info(int k, sdc_info_t *o) {
  SDC_GUARD(SDO_INFO);
  if (!(sdc_have >> k & 1) || !sdc_head(k) || SDC_HEAD->magic != PROPERTIES_MAGIC) return false;
  o->f0 = SDC_HEAD->_cal_frequency0;   o->f1 = SDC_HEAD->_cal_frequency1;
  o->points = SDC_HEAD->_sweep_points; o->status = SDC_HEAD->_cal_status;
  return true;
}

// Read all of place k through the work area and compare the stored checksum
static bool sdc_verify(int k) {
  uint32_t sum = 0, w = 0, words = sizeof(properties_t) / 4 - 1;
  const uint32_t *p = (const uint32_t *)spi_buffer;
  for (int i = 0; i < SDC_SECTORS; i++) {
    if (!sdc_rd(sdc_sector(k) + i, SDC_BUF, 1)) return false;
    if (i == 0 && p[0] != PROPERTIES_MAGIC) return false;
    for (int j = 0; j < 128; j++, w++) {
      if (w == words) return p[j] == sum;
      sum = __ROR(sum, 31) + p[j];
    }
  }
  return false;
}

// Clear the first sector: the place reads as empty
static bool sdc_clear(int k) {
  sdc_mark(k, false, false);
  memset(SDC_BUF, 0, 512);
  return sdc_wr(sdc_sector(k), SDC_BUF, 1);
}

int sdc_delete(int k) {
  SDC_GUARD(SDO_DELETE);
  return sdc_clear(k) && sdc_head(k) && SDC_HEAD->magic == 0 ? SDC_OK : SDC_ERROR;
}

int sdc_prepare(void) {
  SDC_GUARD(SDO_PREPARE);
  if (!sd_init()) return SDC_NO_CARD;
  if (!sdc_rd(0, SDC_BUF, 1)) return SDC_ERROR;
  if (sdc_check_mbr(SDC_BUF) == SDC_OK) return SDC_OK;     // swapped for a good card since the question was asked
  uint32_t n = sd_sectors();
  if (n < 2 * SDC_PART) return SDC_ERROR;
  memset(SDC_BUF, 0, 512);
  // The old GPT header and file system must not be found again; the places must read as empty
  if (!sdc_wr(1, SDC_BUF, 1) || !sdc_wr(SDC_PART, SDC_BUF, 1)) return SDC_ERROR;
  for (int k = 0; k < SDC_COUNT; k++) if (!sdc_clear(k)) return SDC_ERROR;
  // One partition after the gap, left for a computer to format
  uint8_t *e = SDC_BUF + 446;
  n -= SDC_PART;
  e[1] = e[2] = e[3] = e[5] = e[6] = e[7] = 0xFF;          // no cylinder/head/sector address
  e[4] = n < 4u << 20 ? 0x0E : n < 64u << 20 ? 0x0C : 0x07;  // FAT16 below 2 GB, FAT32 to 32 GB, exFAT
  e[9] = SDC_PART >> 8;
  for (int i = 0; i < 4; i++) e[12 + i] = n >> 8 * i;
  SDC_BUF[510] = 0x55; SDC_BUF[511] = 0xAA;
  if (!sdc_wr(0, SDC_BUF, 1)) return SDC_ERROR;
  memset(SDC_BUF, 0, 512);
  return sdc_rd(0, SDC_BUF, 1) && sdc_check_mbr(SDC_BUF) == SDC_OK ? SDC_OK : SDC_ERROR;
}

int sdc_save(int k) {
  SDC_GUARD(SDO_SAVE);
  // The card may have been swapped since the last scan: check its layout again before writing
  if (!sdc_rd(0, SDC_BUF, 1) || sdc_check_mbr(SDC_BUF) != SDC_OK || !sdc_head(k)) return SDC_ERROR;
  uint32_t m = SDC_HEAD->magic;                           // something else is stored here: leave it alone,
  // unless it is what was on the card before it was prepared (a place added since)
  if (!sdc_ours && m != 0 && m != 0xFFFFFFFF && m != PROPERTIES_MAGIC) return SDC_BAD_LAYOUT;
  current_props.magic = PROPERTIES_MAGIC;
  current_props.checksum = props_checksum(&current_props);
  const uint8_t *src = (const uint8_t *)&current_props;
  uint32_t s = sdc_sector(k);
  // The first sector goes last, so a save cut short leaves an empty place, not a damaged one
  if (!sdc_clear(k) || !sdc_wr(s + 1, src + 512, SDC_WHOLE - 1)) return SDC_ERROR;
  memset(SDC_BUF, 0, 512);
  memcpy(SDC_BUF, src + SDC_WHOLE * 512, SDC_TAIL);
  if (!sdc_wr(s + SDC_WHOLE, SDC_BUF, 1) || !sdc_wr(s, src, 1)) return SDC_ERROR;
  if (!sdc_verify(k)) {
    uint8_t e = sdc_err ? sdc_err : SDE_VERIFY;
    sdc_clear(k);
    sdc_err = e;
    return SDC_ERROR;
  }
  sdc_mark(k, true, cal_status & CALSTAT_ET);
  lastsaveid = SDC_ID(k);
  return SDC_OK;
}

int sdc_load(int k) {
  SDC_GUARD(SDO_LOAD);
  if (!sdc_verify(k)) { sdc_mark(k, false, false); return SDC_ERROR; }       // current_props not touched
  uint32_t s = sdc_sector(k);
  uint8_t *dst = (uint8_t *)&current_props;
  bool ok = sdc_rd(s, dst, SDC_WHOLE) && sdc_rd(s + SDC_WHOLE, SDC_BUF, 1);
  if (ok) memcpy(dst + SDC_WHOLE * 512, SDC_BUF, SDC_TAIL);
  if (!ok || props_checksum(&current_props) != current_props.checksum) {     // card pulled half way
    load_default_properties();
    lastsaveid = NO_SAVE_SLOT;
    sdc_mark(k, false, false);
    return SDC_ERROR;
  }
  lastsaveid = SDC_ID(k);
  return SDC_OK;
}
#endif
