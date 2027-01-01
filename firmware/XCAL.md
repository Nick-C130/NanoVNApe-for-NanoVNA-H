# xcal: calibrations over USB

A shell command (NanoVNA-H, from V0.1.3-sd4) that lets a computer see which calibrations are stored and store one it
made itself, on the SD card or in an internal slot. After that the H uses it on its own, like one made on the H.
Older firmware answers `xcal?`.

| Command | Meaning |
|---|---|
| `xcal list` | `sd <n>`: 0 card in use, 1 no card, 2 card layout not usable, 3 card error. Then one line for each place: `<id> <start Hz> <stop Hz> <points> <status>`, all 0 when empty. Ids 0-4 are the internal slots, 100-134 the card (100-131 before sd7) (only listed when `sd` is 0). |
| `xcal begin <start Hz> <stop Hz> <power>` | Start sending. Power 0-3, anything above is automatic. |
| `xcal <i> <48 hex digits>` | Point i, 0-100: ED, ES, ER, each real then imaginary. |
| `xcal <128 + i> <16 hex digits>` | Point i of ET, stored inverted (1 / transmission tracking). Send all points or none. |
| `xcal end <id> <sum>` | Check, then store in place `id`. |

- Each value is a 32-bit float as 8 hex digits, most significant first.
- `sum` covers the 32-bit words of ED (all points), ES, ER, ET, in that order: `sum = rotate_left(sum, 1) + word`.
  Without ET rows, ET counts as 1 + 0i.
- Card places: 100-114 the bands from 160m to 23cm, 115 All HF, 116 Cable, 117-131 custom ranges,
  and from sd7 132 Marine (156-162.05 MHz), 133 UHF CB (476.4125-477.4125 MHz), 134 915 (915-928 MHz). A band's place only takes
  that band's own sweep.
- Every command except `list` answers `ok` or `err <reason>`: `usage`, `range`, `row` (index, length, hex digits or a value
  that is not finite), `not started`, `place`, `sum` (also when rows are missing), `card`, `slot`.
- `begin` drops the calibration in use, because there is no memory for two, and shows the home screen. Nothing is stored
  before `end`. `begin` again starts over. Calibrating or loading a calibration on the H ends the transfer (`not started`).
- After `end`, right or wrong, the transfer is over. When right, the new calibration is stored and in use.
- `err card` and `err slot` mean that the write itself failed: that place may then be empty.
