// Many-band calibration: every ticked range is swept for one standard before the next standard is fitted.
// The NanoVNA-H holds one calibration at a time, so the raw readings are collected here, per range.
import { DeviceStalledError } from "./links";
import type { Complex } from "./complex";
import type { CalData, CalKit } from "./calibration";
import type { SweepPoint } from "./litevna";

/** NanoVNApe calibrates and measures at 101 points on the H. */
export const H_POINTS = 101;
const H_MIN_HZ = 600;

export type MultiStandard = "open" | "short" | "load" | "thru";

export interface CalRange {
  id: string;
  name: string;
  /** Sweep edges in Hz. The H matches a calibration to a range by these exact values. */
  start: number;
  stop: number;
  points: number;
}

/**
 * Band edges from sui_bands[] in NanoVNApe for NanoVNA H (simple_ui.c), by frequency. `place` is the band's own
 * place on the SD card (firmware/XCAL.md). The H has those at 132 and up from V0.1.3-sd7 on.
 */
export const H_BANDS: readonly { name: string; lo: number; hi: number; place: number }[] = [
  { name: "160m", lo: 1_800_000, hi: 2_000_000, place: 100 },
  { name: "80m", lo: 3_500_000, hi: 4_000_000, place: 101 },
  { name: "60m", lo: 5_330_000, hi: 5_405_000, place: 102 },
  { name: "40m", lo: 7_000_000, hi: 7_300_000, place: 103 },
  { name: "30m", lo: 10_100_000, hi: 10_150_000, place: 104 },
  { name: "20m", lo: 14_000_000, hi: 14_350_000, place: 105 },
  { name: "17m", lo: 18_068_000, hi: 18_168_000, place: 106 },
  { name: "15m", lo: 21_000_000, hi: 21_450_000, place: 107 },
  { name: "12m", lo: 24_890_000, hi: 24_990_000, place: 108 },
  { name: "10m", lo: 28_000_000, hi: 29_700_000, place: 109 },
  { name: "6m", lo: 50_000_000, hi: 54_000_000, place: 110 },
  { name: "2m", lo: 144_000_000, hi: 148_000_000, place: 111 },
  { name: "Marine", lo: 156_000_000, hi: 162_050_000, place: 132 },
  { name: "1.25m", lo: 222_000_000, hi: 225_000_000, place: 112 },
  { name: "70cm", lo: 420_000_000, hi: 450_000_000, place: 113 },
  { name: "UHF CB", lo: 476_412_500, hi: 477_412_500, place: 133 },
  { name: "915", lo: 915_000_000, hi: 928_000_000, place: 134 },
  { name: "23cm", lo: 1_240_000_000, hi: 1_300_000_000, place: 114 },
];

/** Same integer arithmetic as sui_band_sweep(): the band plus a 1/6-span margin each side. */
export function bandRange(band: { name: string; lo: number; hi: number }): CalRange {
  const margin = Math.floor((band.hi - band.lo) / 6);
  return {
    id: `band:${band.name}`,
    name: band.name,
    start: band.lo > H_MIN_HZ + margin ? band.lo - margin : H_MIN_HZ,
    stop: band.hi + margin,
    points: H_POINTS,
  };
}

export const ALL_HF: CalRange = { id: "hf", name: "All HF", start: 1_800_000, stop: 30_000_000, points: H_POINTS };
export const CABLE: CalRange = { id: "cable", name: "Cable", start: 2_000_000, stop: 202_000_000, points: H_POINTS };
export const PRESET_RANGES: readonly CalRange[] = [...H_BANDS.map(bandRange), ALL_HF, CABLE];

export function customRange(startHz: number, stopHz: number): CalRange {
  const start = Math.round(startHz), stop = Math.round(stopHz);
  if (!(start >= H_MIN_HZ) || !(stop > start)) throw new Error("Invalid frequency range.");
  return { id: `custom:${start}-${stop}`, name: "Custom", start, stop, points: H_POINTS };
}

/** What a range is called until the user names it. */
export const rangeLabel = (r: CalRange) => (r.id.startsWith("custom:") ? `${r.start / 1e6}–${r.stop / 1e6} MHz` : r.name);

export type RangeMeasurements = Partial<Record<MultiStandard | "thru11", Complex[]>> & { freqs?: number[] };
export type RangeResult = { range: CalRange; ok: true } | { range: CalRange; ok: false; error: string };

export type RangeSweep = (range: CalRange, std: MultiStandard) => Promise<SweepPoint[]>;

const finite = (c: Complex) => Number.isFinite(c[0]) && Number.isFinite(c[1]);

/** Null when the sweep is complete and on this range's grid, otherwise why it was rejected. */
export function sweepProblem(range: CalRange, std: MultiStandard, d: SweepPoint[]): string | null {
  if (d.length !== range.points) return `expected ${range.points} points, got ${d.length}`;
  if (d[0].f !== range.start || d[d.length - 1].f !== range.stop) return "frequencies do not match the range";
  for (let i = 0; i < d.length; i++) {
    if (i && !(d[i].f > d[i - 1].f)) return "frequencies are out of order";
    if (!finite(d[i].s11) || (std === "thru" && !finite(d[i].s21))) return "readings are not valid numbers";
  }
  const mag = (c: Complex) => Math.hypot(c[0], c[1]);
  if (d.every((p) => mag(std === "thru" ? p.s21 : p.s11) === 0)) return "all readings are zero";
  return null;
}

/** One calibration pass over many ranges. Failed ranges can be measured again without repeating the rest. */
export class MultiCalSession {
  readonly ranges: readonly CalRange[];
  readonly data = new Map<string, RangeMeasurements>();

  constructor(ranges: readonly CalRange[]) {
    if (!ranges.length) throw new Error("Choose at least one range.");
    if (new Set(ranges.map((r) => r.id)).size !== ranges.length) throw new Error("A range is listed twice.");
    this.ranges = ranges;
  }

  /** Sweep `std` over the ranges. A bad sweep is retried, then reported as failed and never stored. */
  async measure(std: MultiStandard, sweep: RangeSweep, o: {
    only?: readonly string[]; retries?: number; signal?: AbortSignal;
    onRange?: (r: RangeResult, done: number, total: number) => void;
  } = {}): Promise<RangeResult[]> {
    const todo = o.only ? this.ranges.filter((r) => o.only!.includes(r.id)) : this.ranges;
    const results: RangeResult[] = [];
    for (const range of todo) {
      // Drop the old reading first, so a failed repeat cannot leave a stale one looking complete.
      const entry = this.data.get(range.id);
      if (entry) { delete entry[std]; if (std === "thru") delete entry.thru11; }
      let error = "";
      let stored = false;
      for (let attempt = 0; attempt <= (o.retries ?? 2) && !stored; attempt++) {
        o.signal?.throwIfAborted();
        try {
          const d = await sweep(range, std);
          o.signal?.throwIfAborted();
          error = sweepProblem(range, std, d) ?? "";
          if (!error) { this.store(range, std, d); stored = true; }
        } catch (e) {
          o.signal?.throwIfAborted();
          // Nothing else will work until the device is restarted: leave the rest unmeasured, not failed.
          if (e instanceof DeviceStalledError) throw e;
          error = e instanceof Error ? e.message : String(e);
        }
      }
      const result: RangeResult = stored ? { range, ok: true } : { range, ok: false, error };
      results.push(result);
      o.onRange?.(result, results.length, todo.length);
    }
    return results;
  }

  private store(range: CalRange, std: MultiStandard, d: SweepPoint[]) {
    const m = this.data.get(range.id) ?? {};
    m.freqs = d.map((p) => p.f);
    m[std] = d.map((p) => (std === "thru" ? p.s21 : p.s11));
    if (std === "thru") m.thru11 = d.map((p) => p.s11);
    this.data.set(range.id, m);
  }

  has(id: string, std: MultiStandard): boolean { return !!this.data.get(id)?.[std]; }

  /** Everything measured so far, as text that `restore` reads back. */
  serialize(withThru: boolean): string {
    return JSON.stringify({ v: 1, withThru, ranges: this.ranges, data: [...this.data] });
  }
  /** Null when the text is damaged. */
  static restore(text: string): { session: MultiCalSession; withThru: boolean } | null {
    try {
      const o = JSON.parse(text) as { v: number; withThru: boolean; ranges: CalRange[]; data: [string, RangeMeasurements][] };
      if (o.v !== 1 || !o.ranges.every((r) => typeof r.id === "string" && typeof r.name === "string" && [r.start, r.stop, r.points].every(Number.isFinite))) return null;
      const session = new MultiCalSession(o.ranges);
      for (const [id, m] of o.data) {
        const n = o.ranges.find((r) => r.id === id)?.points;
        const { freqs, ...readings } = m;
        const whole = Object.values(readings).every((d) => d.length === n && d.every((c) => c.length === 2 && finite(c)));
        if (n && freqs?.length === n && freqs.every(Number.isFinite) && whole) session.data.set(id, m);
      }
      return { session, withThru: !!o.withThru };
    } catch { return null; }
  }

  /** Ranges with OPEN, SHORT and LOAD all measured. */
  complete(): CalRange[] {
    return this.ranges.filter((r) => { const m = this.data.get(r.id); return !!(m?.open && m.short && m.load); });
  }

  /** One ordinary WebVNA calibration per complete range, named by range id (default: the range's own name). */
  build(names: Readonly<Record<string, string>>, kit: CalKit, created = new Date().toISOString()): { range: CalRange; cal: CalData }[] {
    return this.complete().map((range) => {
      const m = this.data.get(range.id)!;
      return {
        range,
        cal: {
          name: names[range.id]?.trim() || rangeLabel(range), created, freqs: m.freqs!, kit, enhancedResponse: false,
          open: m.open, short: m.short, load: m.load, thru: m.thru, thru11: m.thru11,
        },
      };
    });
  }
}

/** Exact match on sweep edges, else the narrowest calibration that covers the range (flagged), else null. */
export function findCal<T extends { range: { start: number; stop: number } }>(
  cals: readonly T[], start: number, stop: number,
): { cal: T; exact: boolean } | null {
  const exact = cals.find((c) => c.range.start === start && c.range.stop === stop);
  if (exact) return { cal: exact, exact: true };
  const wide = cals.filter((c) => c.range.start <= start && c.range.stop >= stop)
    .sort((a, b) => (a.range.stop - a.range.start) - (b.range.stop - b.range.start));
  return wide.length ? { cal: wide[0], exact: false } : null;
}

/** Seconds per standard at 100 Hz IF bandwidth: 41 blocks of 0.25 ms plus 0.1 ms settling per point and channel. */
export const estimateSeconds = (ranges: readonly CalRange[], std: MultiStandard) =>
  ranges.reduce((n, r) => n + r.points, 0) * 0.01035 * (std === "thru" ? 2 : 1);

/** Largest distance from the ideal standard that still counts as a good check (about -26 dB). */
export const CHECK_LIMIT = 0.05;

/** Worst error of a corrected re-measurement of a standard against its ideal reflection. */
export function checkError(std: "open" | "short" | "load", corrected: SweepPoint[]): number {
  const ideal = std === "open" ? 1 : std === "short" ? -1 : 0;
  return corrected.reduce((m, p) => Math.max(m, Math.hypot(p.s11[0] - ideal, p.s11[1])), 0);
}
