/*
 * SD card driver for the calibrations (cal_sd.c). The card shares SPI1 with the display.
 *
 * Plain on purpose: one byte at a time, single blocks, no DMA. Each byte is complete before the next step, so the
 * bus is never switched or slowed down while it is busy. Every wait has a limit, and so has the whole operation:
 * a bad card gives an error, it can't stop the H.
 */
#include "ch.h"
#include "hal.h"
#include "nanovna.h"

#ifdef __SD_RAW_CAL__
#include "spi.h"
#include "cal_sd.h"

#define SD           SPI1
#define SD_FAST      SPI_BR_DIV4                 // 12 MHz: fine for any card
#define SD_SLOW      SPI_BR_DIV256               // 187 kHz, to start a card
#define SD_BUDGET    MS2ST(6000)                 // longest time for one operation of cal_sd.c
enum { T_NONE, T_BYTE, T_BLOCK };                // card type: addresses in bytes (up to 2 GB) or in blocks

uint8_t sdc_err;
static uint8_t   sd_type, sd_op;
static bool      sd_stuck;                       // the bus itself stopped
static systime_t sd_t0;

static bool past(systime_t t0, uint32_t limit) { return (uint32_t)(chVTGetSystemTimeX() - t0) > limit; }
static bool fail(uint8_t e) { sdc_err = e; return false; }
// Kept over a restart: shows where a save stopped
static void step(uint8_t n) { set_backup_data32(3, 0x5D000000 | (uint32_t)sd_op << 8 | n); }

void sd_start(uint8_t op) { sd_op = op; sd_t0 = chVTGetSystemTimeX(); sdc_err = 0; step(0); }
void sd_end(void) { set_backup_data32(3, 0); }

static void idle(void) {                         // wait until nothing moves on the bus
  for (uint32_t n = 20000; SD->SR & (SPI_SR_BSY | SPI_SR_FTLVL); )
    if (--n == 0) { sd_stuck = true; fail(SDE_BUS); return; }
}

static uint8_t x(uint8_t out) {                  // one byte out, one in; 0xFF when the bus is stuck
  if (sd_stuck) return 0xFF;
  SPI_WRITE_8BIT(SD, out);
  for (uint32_t n = 20000; SPI_RX_IS_EMPTY(SD); )
    if (--n == 0) { sd_stuck = true; fail(SDE_BUS); return 0xFF; }
  return SPI_READ_8BIT(SD);
}

static void sel(uint32_t speed) {
  sd_stuck = false;
  idle();
  while (SPI_RX_IS_NOT_EMPTY(SD)) (void)SPI_READ_8BIT(SD);     // what the display's writes left behind
  (void)SD->SR;                                                // and with the read above: the overrun flag
  palSetPad(GPIOB, GPIOB_LCD_CS);
  SPI_BR_SET(SD, speed);
  palClearPad(GPIOB, GPIOB_SD_CS);
}
static void desel(void) {
  idle();
  palSetPad(GPIOB, GPIOB_SD_CS);
  x(0xFF);                                                     // the card lets go of the bus after 8 clocks
  idle();
  if (sd_stuck) { sd_type = T_NONE; lcd_spi_restart(); }       // the display needs the bus
  else SPI_BR_SET(SD, SPI_BR_DIV2);                            // the display's speed
}

static uint8_t crc7(const uint8_t *p, int n) {
  uint8_t c = 0;
  while (n--) {
    c ^= *p++;
    for (int i = 0; i < 8; i++) c = c & 0x80 ? (c ^ 0x89) << 1 : c << 1;
  }
  return c | 1;
}
static uint16_t crc16(uint16_t c, uint8_t b) {
  c = c >> 8 | c << 8;
  c ^= b;
  c ^= (c & 0xFF) >> 4;
  c ^= c << 12;
  c ^= (c & 0xFF) << 5;
  return c;
}

static bool ready(uint32_t ms) {                 // the card holds the line low while it is busy
  systime_t t = chVTGetSystemTimeX();
  while (x(0xFF) != 0xFF) if (past(t, MS2ST(ms)) || past(sd_t0, SD_BUDGET)) return fail(SDE_BUSY);
  return !sd_stuck;
}

// Send a command; its first answer byte, 0xFF when none came
static uint8_t cmd(uint8_t c, uint32_t arg) {
  step(c);
  if (past(sd_t0, SD_BUDGET)) { fail(SDE_TIME); return 0xFF; }
  if (!ready(c == 0 ? 50 : 500)) return 0xFF;
  uint8_t b[6] = {0x40 | c, arg >> 24, arg >> 16, arg >> 8, arg};
  b[5] = crc7(b, 5);
  for (int i = 0; i < 6; i++) x(b[i]);
  uint8_t r = 0xFF;
  for (int i = 0; i < 10 && (r & 0x80); i++) r = x(0xFF);
  if (r > 1) fail(SDE_CMD);
  return r;
}
static uint8_t acmd(uint8_t c, uint32_t arg) { uint8_t r = cmd(55, 0); return r > 1 ? r : cmd(c, arg); }

static bool get(uint8_t *b, int n) {             // a data block from the card
  systime_t t = chVTGetSystemTimeX();
  uint8_t r;
  while ((r = x(0xFF)) == 0xFF) if (sd_stuck || past(t, MS2ST(200))) return fail(SDE_NODATA);
  if (r != 0xFE) return fail(SDE_NODATA);
  uint16_t c = 0;
  while (n--) { uint8_t v = x(0xFF); *b++ = v; c = crc16(c, v); }
  uint16_t w = x(0xFF) << 8; w |= x(0xFF);
  return !sd_stuck && (w == c || fail(SDE_CRC));
}

static bool put(const uint8_t *b) {              // a block to the card, until it has written it
  step(0x40);
  x(0xFF);
  x(0xFE);
  uint16_t c = 0;
  for (int i = 0; i < 512; i++) { x(b[i]); c = crc16(c, b[i]); }
  x(c >> 8); x(c);
  uint8_t r = 0xFF;
  for (int i = 0; i < 10 && r == 0xFF; i++) r = x(0xFF);
  if ((r & 0x1F) != 0x05) return fail((r & 0x1F) == 0x0B ? SDE_CRC : SDE_WRITE);
  step(0x80);
  return ready(600);
}

static uint8_t start_card(void) {
  uint8_t r = 0xFF, type = T_NONE;
  for (int i = 0; i < 3 && r != 1; i++) r = cmd(0, 0);
  if (r != 1) return T_NONE;
  bool v2 = cmd(8, 0x1AA) == 1;
  if (v2) {
    uint32_t v = 0;
    for (int i = 0; i < 4; i++) v = v << 8 | x(0xFF);
    if ((v & 0xFFF) != 0x1AA) return T_NONE;
  }
  systime_t t = chVTGetSystemTimeX();
  uint32_t hc = v2 ? 1u << 30 : 0;
  bool mmc = !v2 && acmd(41, 0) > 1;
  while ((r = mmc ? cmd(1, 0) : acmd(41, hc)) != 0) {
    if (r > 1 || past(t, MS2ST(1500))) return T_NONE;
    chThdSleepMilliseconds(5);
  }
  type = T_BYTE;
  if (v2) {
    if (cmd(58, 0) != 0) return T_NONE;
    if (x(0xFF) & 0x40) type = T_BLOCK;
    x(0xFF); x(0xFF); x(0xFF);
  }
  if (cmd(59, 1) != 0) return T_NONE;                          // the card checks our checksums too
  if (type == T_BYTE && cmd(16, 512) != 0) return T_NONE;
  sdc_err = 0;                                                 // a card of version 1 refuses command 8
  return type;
}

bool sd_init(void) {
  sd_type = T_NONE;
  sel(SD_SLOW);
  palSetPad(GPIOB, GPIOB_SD_CS);
  for (int i = 0; i < 10; i++) x(0xFF);                        // 80 clocks, not selected
  idle();
  palClearPad(GPIOB, GPIOB_SD_CS);
  uint8_t t = start_card();
  desel();
  if (!sd_stuck) sd_type = t;
  return sd_type != T_NONE;
}

// One block, tried up to three times: the checksum catches damaged ones
static bool block(uint8_t c, uint32_t sector, uint8_t *b) {
  if (sd_type == T_NONE) { if (!sdc_err) sdc_err = SDE_CMD; return false; }
  bool ok = false;
  for (int i = 0; i < 3 && !ok && !past(sd_t0, SD_BUDGET); i++) {
    sel(SD_FAST);
    ok = cmd(c, sd_type == T_BLOCK ? sector : sector * 512) == 0 && (c == 17 ? get(b, 512) : put(b));
    desel();
    if (sd_type == T_NONE) return false;
  }
  return ok;
}
bool sd_read(uint32_t sector, void *b, int n) {
  for (uint8_t *p = b; n--; p += 512) if (!block(17, sector++, p)) return false;
  return true;
}
bool sd_write(uint32_t sector, const void *b, int n) {
  for (const uint8_t *p = b; n--; p += 512) if (!block(24, sector++, (uint8_t *)p)) return false;
  return true;
}

// Size in sectors from the CSD register, 0 if it can't be read
uint32_t sd_sectors(void) {
  uint8_t csd[16];
  if (sd_type == T_NONE) return 0;
  sel(SD_FAST);
  bool ok = cmd(9, 0) == 0 && get(csd, 16);
  desel();
  if (!ok) return 0;
  if ((csd[0] >> 6) == 1)                                                              // SDHC and SDXC
    return ((((uint32_t)csd[7] & 0x3F) << 16 | (uint32_t)csd[8] << 8 | csd[9]) + 1) << 10;
  uint32_t size = ((uint32_t)csd[6] & 3) << 10 | (uint32_t)csd[7] << 2 | csd[8] >> 6;  // up to 2 GB
  int n = (csd[5] & 0x0F) + ((csd[9] & 3) << 1 | csd[10] >> 7) + 2 - 9;
  return n < 0 ? 0 : (size + 1) << n;
}
#endif
