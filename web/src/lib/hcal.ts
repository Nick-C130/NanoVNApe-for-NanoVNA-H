// Calibrations stored on the NanoVNA-H itself (NanoVNApe firmware): what each place holds, and the text rows that
// carry one over. The H stores error terms, not raw readings, as 32-bit floats:
//   ED = directivity, ES = source match, ER = reflection tracking, ET = 1 / transmission tracking.
import { computeErrorTerms, type CalData } from "./calibration";
import { ALL_HF, CABLE, H_BANDS, H_POINTS, type CalRange } from "./multiCal";

export const FLASH_SLOTS = 5;
const SD = 100;
const SD_HF = 115;
const SD_CABLE = SD_HF + 1;
const SD_CUSTOM = SD_CABLE + 1;
const SD_CUSTOM_END = 132;
const STATUS_APPLY = 1 << 8, STATUS_ET = 1 << 7;

export interface HPlace { id: number; start: number; stop: number; points: number; thru: boolean; used: boolean }
export interface HPlaces { sd: "ok" | "none" | "layout" | "error"; places: HPlace[] }

/** Read the reply to `xcal list`. Null when the firmware does not know the command. */
export function parsePlaces(lines: string[]): HPlaces | null {
  const sd = /^sd (\d)$/.exec(lines[0] ?? "");
  if (!sd) return null;
  const places = lines.slice(1).map((l) => {
    const v = l.split(/\s+/).map(Number);
    if (v.length !== 5 || !v.every(Number.isInteger)) throw new Error(`Unexpected reply: "${l}"`);
    const [id, start, stop, points, status] = v;
    return { id, start, stop, points, thru: !!(status & STATUS_ET), used: !!(status & STATUS_APPLY) };
  });
  if (places.filter((p) => p.id < SD).length !== FLASH_SLOTS) throw new Error("The list of calibrations is incomplete.");
  return { sd: (["ok", "none", "layout"] as const)[Number(sd[1])] ?? "error", places };
}

export const placeName = (id: number) =>
  id < SD ? `Slot ${id}` : id === SD_HF ? "SD All HF" : id === SD_CABLE ? "SD Cable"
    : id >= SD_CUSTOM && id < SD_CUSTOM_END ? `SD custom ${id - SD_CUSTOM + 1}` : `SD ${H_BANDS.find((b) => b.place === id)?.name ?? id}`;

/** What a place holds, named like the app's own ranges where it matches one. */
export function placeContent(p: HPlace): string {
  return p.used ? `${p.start / 1e6}–${p.stop / 1e6} MHz${p.thru ? ", THRU" : ""}` : "";
}

/** Places on the H where it will find this range again: its own on the card (or the custom ones), then the slots. */
export function placesFor(range: CalRange, list: HPlaces): HPlace[] {
  const band = H_BANDS.find((b) => `band:${b.name}` === range.id);
  // Firmware that doesn't know a band doesn't list its place: there it is a custom range.
  const own = band ? (band.place < SD_CUSTOM_END || list.places.some((p) => p.id === band.place) ? band.place : null) : range.id === ALL_HF.id ? SD_HF : range.id === CABLE.id ? SD_CABLE : null;
  const card = list.places.filter((p) => (own != null ? p.id === own : p.id >= SD_CUSTOM && p.id < SD_CUSTOM_END));
  return [...card, ...list.places.filter((p) => p.id < SD)];
}

/** Places that hold a calibration for exactly this range, where the H looks for it. */
export const storedFor = (range: CalRange, list: HPlaces): HPlace[] =>
  placesFor(range, list).filter((p) => p.used && p.start === range.start && p.stop === range.stop);

/** A place for each range that replaces nothing, or null where there is none left. */
export function suggestPlaces(ranges: readonly CalRange[], list: HPlaces): Record<string, number | null> {
  const taken = new Set<number>();
  return Object.fromEntries(ranges.map((r) => {
    const free = placesFor(r, list).find((p) => !p.used && !taken.has(p.id));
    if (free) taken.add(free.id);
    return [r.id, free?.id ?? null];
  }));
}

/** Why the H refused, from its `err <reason>` reply. */
export function refusal(reply: string): string {
  const reason = reply.replace(/^err\s*/, "");
  switch (reason) {
    // Only these two happen while writing. Everything else leaves the stored calibrations as they were.
    case "card": return "Writing to the SD card failed. That place on the card may now be empty.";
    case "slot": return "Writing to the slot failed. That slot may now be empty.";
    case "not started": return "The H was used during the transfer, so it was cancelled. Nothing was replaced. Try again without touching the H.";
    case "sum": case "row": return "The calibration arrived damaged. Nothing was replaced. Try again.";
    case "place": return "The H doesn't accept this range in that place. Nothing was replaced.";
    default: return `The H refused the calibration: ${reply || "no answer"}`;
  }
}

const view = new DataView(new ArrayBuffer(4));
const bits = (v: number) => { view.setFloat32(0, v); return view.getUint32(0); };
const hex = (w: number) => w.toString(16).padStart(8, "0");

/** The rows to send, without the command name, and the checksum the H must arrive at. */
export function encodeCal(cal: CalData): { rows: string[]; sum: string } {
  // The H applies its own enhanced-response setting to these same terms.
  const t = computeErrorTerms({ ...cal, enhancedResponse: false });
  if (!t.e00 || !t.e11 || !t.T || cal.freqs.length !== H_POINTS || t.iso || t.port2 || t.twelveTerm) throw new Error("The H can't store this kind of calibration.");
  const et = t.tr?.map(([re, im]) => { const d = re * re + im * im; return [re / d, -im / d]; });
  const words = [t.e00, t.e11, t.T, et ?? t.e00.map(() => [1, 0])].map((a) => a.map((c) => {
    if (!c.every((v) => Number.isFinite(Math.fround(v)))) throw new Error("The calibration contains invalid values. Measure this range again.");
    return c.map(bits);
  }));
  let sum = 0;
  // Rotate by 31 and add, as the firmware does for everything it stores.
  for (const w of words.flat(2)) sum = ((((sum << 1) | (sum >>> 31)) >>> 0) + w) >>> 0;
  const row = (i: number, terms: number[][][]) => terms.flatMap((a) => a[i]).map(hex).join("");
  const rows = cal.freqs.map((_, i) => `${i} ${row(i, words.slice(0, 3))}`);
  if (et) rows.push(...cal.freqs.map((_, i) => `${i + 128} ${row(i, [words[3]])}`));
  return { rows, sum: hex(sum) };
}
