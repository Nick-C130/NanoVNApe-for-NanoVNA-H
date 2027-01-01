# Size record: NanoVNA-H

The H has 128 KB of flash: 96 KB (98,304 bytes) for code, 5 calibration slots of 6 KB, 2 KB of settings.
Sizes are bytes of `build/H.bin`, arm-none-eabi-gcc 13.2.1.

| Build | Size | Free |
|---|---|---|
| V0.1.3 as released | 95,120 | 3,184 |
| V0.1.3, same features, new flags (before `-fno-tree-loop-optimize`) | 85,208 | 13,096 |
| V0.1.3-sd1: delete fix, exact-match dots, SD calibrations | 90,168 | 8,136 |
| V0.1.3-sd2: sd1 and the USB lockup fix | 90,208 | 8,096 |
| V0.1.3-sd3: start-up fix, larger interrupt stack | 90,252 | 8,052 |
| V0.1.3-sd4: calibrations over USB, faster Smith chart | 91,256 | 7,048 |
| V0.1.3-sd5: prepare a card, checked card transfers | 92,696 | 5,608 |
| V0.1.3-sd6: card driver with limits and error numbers | 93,476 | 4,828 |
| V0.1.3-sd7: Marine, UHF CB and 915 bands | 93,816 | 4,488 |

No feature was removed.

## Steps, all on the unmodified V0.1.3 features (`dsp.c` kept at -O2)

| Flags | Size |
|---|---|
| -O2 (original) | 95,132 |
| -Os, or -Oz | 89,412 |
| -Oz + LTO | 86,852 |
| + `-fno-inline-small-functions`, `-flto-partition=one` | 85,696 |
| + `-fno-jump-tables`, `-fno-move-loop-invariants` | 85,532 |
| + `-fno-tree-loop-im` | 85,208 |

About 45 more single flags were then tried on top. Two helped by more than 52 bytes. On the finished sd1 build:

| Extra flag | Size | Kept |
|---|---|---|
| none | 90,252 | |
| `-fno-tree-loop-optimize` | 90,168 | yes |
| `-fmerge-all-constants` | 90,192 | no: breaks the C rule that different objects have different addresses |
| both | 90,108 | no |

So compiler settings are at the point of diminishing returns: under 100 bytes left. This was a search, not
a mathematical proof. Rewriting code by hand could still save some.

## SD card: raw sectors or FAT files

| Added to V0.1.3 at the original flags | Size | |
|---|---|---|
| FatFs with calibration files | 104,768 | 6,464 over the limit |
| FatFs with S1P/S2P saving | 104,592 | 6,288 over the limit |

Raw sectors were used instead.

## Kept in reserve

Packing the 5 flash slots (4,252 bytes used of 6,144 each) would give about 8 KB more, but slots
saved by the stock firmware could no longer be read.

## A cost of building for size

`-Os` and `-Oz` stop aligning byte arrays. Code that reads a byte array 16 bits at a time then faults on the
H's Cortex-M0. That is why sd1 did not start: the USB descriptors landed on an odd address. The USB driver now
copies bytes. sd1 and sd2 must not be used.
