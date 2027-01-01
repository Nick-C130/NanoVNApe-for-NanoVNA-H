/*
 * Calibration storage on an SD card, without a filesystem (NanoVNApe for NanoVNA H).
 *
 * The calibrations live in the unused gap between the partition table (sector 0) and the
 * first partition, so a card formatted in the usual way keeps its files. SDC_FIRST and up
 * are only touched when the partition table proves that gap is free.
 */
#pragma once
#include <stdint.h>
#include <stdbool.h>

#define SDC_FIRST     1024        // first sector used; cards made by any current tool start at 2048 or later
#define SDC_SECTORS   9           // sectors per calibration: sizeof(properties_t) rounded up
#define SDC_COUNT     35          // places: 15 bands, All HF, Cable, 15 custom ranges, 3 more bands. Never move one: cards in use rely on it
#define SDC_PART      8192        // where the partition starts on a card prepared here: 4 MB
#define SDC_END       (SDC_FIRST + SDC_COUNT * SDC_SECTORS)

enum { SDC_OK = 0, SDC_NO_CARD, SDC_BAD_LAYOUT, SDC_ERROR };

typedef struct { uint32_t f0, f1; uint16_t points, status; } sdc_info_t;   // status 0 = empty

extern uint64_t sdc_have, sdc_thru;       // bit per place: valid calibration, and with THRU

// Find the card, check it and read what it holds. ok: is this range right for place k?
int  sdc_scan(bool (*ok)(int k, uint32_t f0, uint32_t f1));
bool sdc_info(int k, sdc_info_t *o);      // false: empty, or the card can't be read
int  sdc_save(int k);                     // current_props -> card, then read back and checked
int  sdc_load(int k);                     // card -> current_props, only after a full check
int  sdc_delete(int k);
void sdc_boot(void);
extern uint16_t sdc_last;                 // operation and step that never ended before the H was switched off, or 0

// Lay out a refused card so that it can be used: EVERYTHING ON IT IS LOST. A card that is fine is left alone
int  sdc_prepare(void);
// Why the last card was SDC_BAD_LAYOUT
enum { SDC_WHY_TABLE, SDC_WHY_GPT, SDC_WHY_ROOM };
extern uint8_t sdc_why;

// sd_raw.c, the card itself. Everything between sd_start and sd_end has one time limit
enum { SDE_NONE, SDE_BUS, SDE_BUSY, SDE_CMD, SDE_NODATA, SDE_CRC, SDE_WRITE, SDE_TIME, SDE_VERIFY };
enum { SDO_SCAN = 1, SDO_INFO, SDO_DELETE, SDO_SAVE, SDO_LOAD, SDO_PREPARE };
extern uint8_t sdc_err;                   // why the last operation failed, 0 when it did not
void sd_start(uint8_t op);
void sd_end(void);
bool sd_init(void);
bool sd_read(uint32_t sector, void *b, int n);
bool sd_write(uint32_t sector, const void *b, int n);
uint32_t sd_sectors(void);
void lcd_spi_restart(void);               // lcd.c

int  sdc_check_mbr(const uint8_t *s);     // SDC_OK when the gap before the first partition is free
