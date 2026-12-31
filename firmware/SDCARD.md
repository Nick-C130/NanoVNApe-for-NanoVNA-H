# Calibrations on the microSD card (NanoVNA-H)

- Raw sectors 1024 to 1311, in the unused gap before the first partition. No files are touched.
- 32 places of 9 sectors: 0-14 the bands, 15 All HF, 16 Cable, 17-31 custom ranges.
- Needs an MBR-partitioned card whose first partition starts at sector 1312 or later, which is usual.
  GPT, blank or unpartitioned cards are refused and not written; the save goes to a flash slot instead.
- A save is read back and checked. A place holding anything that is not a calibration is not overwritten.
- Computers do not show this area. Repartitioning or imaging the card can erase it.
