import { describe, expect, it } from "vitest";
import type { SweepPoint } from "./litevna";
import { applyCalibration, computeErrorTerms, IDEAL_KIT } from "./calibration";
import { C, type Complex } from "./complex";
import { bandRange, findCal, H_BANDS, MultiCalSession, PRESET_RANGES, type CalRange, type MultiStandard } from "./multiCal";

const band = (name: string) => bandRange(H_BANDS.find((b) => b.name === name)!);

/** A frequency-dependent error box, so using another band's calibration gives a wrong answer. */
const measure = (g: Complex, f: number): Complex => {
  const e00: Complex = [0.05, f / 1e9], e11: Complex = [0.1, -f / 2e9], T: Complex = [0.9, f / 3e8];
  return C.add(e00, C.div(C.mul(T, g), C.sub([1, 0], C.mul(e11, g))));
};
const GAMMA: Record<MultiStandard, Complex> = { open: [1, 0], short: [-1, 0], load: [0, 0], thru: [0, 0] };
const sweepOf = (r: CalRange, g: Complex): SweepPoint[] => Array.from({ length: r.points }, (_, i) => {
  const f = Math.round(r.start + (i * (r.stop - r.start)) / (r.points - 1));
  return { f, s11: measure(g, f), s21: [0.5, 0] };
});

describe("ranges", () => {
  it("uses the H's own sweep edges, including truncated margins", () => {
    expect(band("40m")).toMatchObject({ start: 6_950_000, stop: 7_350_000, points: 101 });
    expect(band("30m")).toMatchObject({ start: 10_091_667, stop: 10_158_333 });
    expect(PRESET_RANGES).toHaveLength(17);
  });
});

describe("MultiCalSession", () => {
  it("sweeps every range per standard and gives each range a correct calibration", async () => {
    const ranges = [band("80m"), band("20m"), band("2m")];
    const s = new MultiCalSession(ranges);
    const order: string[] = [];
    for (const std of ["open", "short", "load"] as const)
      await s.measure(std, async (r, k) => { order.push(`${k}:${r.name}`); return sweepOf(r, GAMMA[k]); });
    expect(order.slice(0, 4)).toEqual(["open:80m", "open:20m", "open:2m", "short:80m"]);
    const built = s.build("Test", IDEAL_KIT);
    expect(built).toHaveLength(3);
    const dut: Complex = [0.3, -0.2];
    for (const { range, cal } of built)
      for (const p of applyCalibration(sweepOf(range, dut), computeErrorTerms(cal))) {
        expect(p.s11[0]).toBeCloseTo(dut[0], 9);
        expect(p.s11[1]).toBeCloseTo(dut[1], 9);
      }
  });

  it("retries, reports a failed range, and repeats only that range", async () => {
    const s = new MultiCalSession([band("40m"), band("20m")]);
    let calls = 0;
    const flaky = async (r: CalRange) => { calls++; return r.name === "20m" ? sweepOf(r, [1, 0]).slice(1) : sweepOf(r, [1, 0]); };
    const res = await s.measure("open", flaky);
    expect(res.map((r) => r.ok)).toEqual([true, false]);
    expect(calls).toBe(4);
    expect(s.data.has("band:20m")).toBe(false);
    const again = await s.measure("open", async (r) => sweepOf(r, [1, 0]), { only: ["band:20m"] });
    expect(again).toEqual([{ range: band("20m"), ok: true }]);
  });

  it("does not keep a stale reading when a repeat fails", async () => {
    const s = new MultiCalSession([band("40m")]);
    await s.measure("open", async (r) => sweepOf(r, [1, 0]));
    await s.measure("open", async () => { throw new Error("unplugged"); }, { retries: 0 });
    expect(s.data.get("band:40m")?.open).toBeUndefined();
  });
});

describe("findCal", () => {
  it("prefers the exact range and flags a wider one", () => {
    const hf = { range: PRESET_RANGES.find((r) => r.id === "hf")! }, b40 = { range: band("40m") };
    const r = band("40m"), r20 = band("20m");
    expect(findCal([hf, b40], r.start, r.stop)).toEqual({ cal: b40, exact: true });
    expect(findCal([hf, b40], r20.start, r20.stop)).toEqual({ cal: hf, exact: false });
    expect(findCal([b40], r20.start, r20.stop)).toBeNull();
  });
});
