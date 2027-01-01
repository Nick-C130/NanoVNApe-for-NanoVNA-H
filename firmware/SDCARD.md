# Calibrations on the microSD card (NanoVNA-H)

- Raw sectors 1024 to 1338, in the unused gap before the first partition. No files are touched.
- 35 places of 9 sectors: 0-14 the bands from 160m to 23cm, 15 All HF, 16 Cable, 17-31 custom ranges, and from
  sd7 32 Marine, 33 UHF CB, 34 915. Places 0-31 are the same as in earlier builds.
- Needs an MBR partition table and a first partition at sector 1339 or later, which is usual on cards from 4 GB.
  Other cards are refused and not written; the save goes to a flash slot instead. The H says why: no partition table,
  a GPT partition table, or a partition that starts too early.
- "Prepare card" (Settings > SD card, or the arrows on the Save screen) makes a refused card usable, after a question.
  **Everything on the card is lost.** It writes a new partition table with one partition from 4 MB to the end. A computer
  can then format that partition for files; formatting leaves the calibrations alone, repartitioning may not.
- Needs a card of 8 MB or more (16,384 sectors). All cards run at 12 MHz, one block at a time. All transfers carry a CRC, and a damaged one is
  tried up to three times.
- A save is read back and checked. A place holding anything that is not a calibration is not overwritten,
  except on a card prepared by the H, where it can only be left over from before.
- Computers do not show this area. Repartitioning or imaging the card can erase it.
- Every wait has a limit, and one card operation stops after about 6 seconds. Error numbers: 1 bus, 2 card stays busy,
  3 command refused, 4 no data, 5 damaged data, 6 write refused, 7 out of time, 8 saved data reads back differently.
- "stopped N-N" on the SD card screen means the H was restarted in the middle of a card operation: the operation
  (1 list, 2 info, 3 delete, 4 save, 5 load, 6 prepare) and the step it had reached.
