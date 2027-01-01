import { describe, expect, it } from "vitest";
import { C, type Complex } from "./complex";
import type { CalData } from "./calibration";
import { IDEAL_KIT } from "./calibration";
import { encodeCal, parsePlaces, placeName, placesFor, suggestPlaces } from "./hcal";
import { ALL_HF, bandRange, CABLE, customRange, H_BANDS } from "./multiCal";

const band = (n: string) => bandRange(H_BANDS.find((b) => b.name === n)!);
const lines = (used: number[], card = 32) => ["sd 0", ...[...Array(5).keys(), ...Array.from({ length: card }, (_, i) => 100 + i)]
  .map((id) => (used.includes(id) ? `${id} 6950000 7350000 101 353` : `${id} 0 0 0 0`))];

describe("places on the H", () => {
  it("reads the list, and knows firmware without the command", () => {
    const l = parsePlaces(lines([2]))!;
    expect(l.places).toHaveLength(37);
    expect(l.places[2]).toEqual({ id: 2, start: 6950000, stop: 7350000, points: 101, thru: false, used: true });
    expect(parsePlaces(["xcal?"])).toBeNull();
    expect(parsePlaces(["sd 1", ...lines([]).slice(1, 6)])!.sd).toBe("none");
    expect(() => parsePlaces(["sd 0", "0 1 2"])).toThrow();
    expect(() => parsePlaces(["sd 0", "0 0 0 0 0"])).toThrow();
  });

  it("offers a range its own place on the card, then the slots", () => {
    const l = parsePlaces(lines([]))!;
    const ids = (r: Parameters<typeof placesFor>[0]) => placesFor(r, l).map((p) => p.id);
    expect(ids(band("160m"))).toEqual([100, 0, 1, 2, 3, 4]);
    expect(ids(ALL_HF)[0]).toBe(115);
    expect(ids(CABLE)[0]).toBe(116);
    expect(ids(customRange(1e6, 2e6))).toEqual([...Array.from({ length: 15 }, (_, i) => 117 + i), 0, 1, 2, 3, 4]);
  });

  it("gives the bands added in sd7 their own place, or a custom one on firmware without them", () => {
    const edges = (["Marine", "UHF CB", "915"]).map(band);
    // As the H computes them; it only accepts an exact match.
    expect(edges.map((r) => [r.start, r.stop])).toEqual([[154991667, 163058333], [476245834, 477579166], [912833334, 930166666]]);
    const sd7 = parsePlaces(lines([], 35))!, sd6 = parsePlaces(lines([]))!;
    expect(edges.map((r) => placesFor(r, sd7).map((p) => p.id))).toEqual([132, 133, 134].map((id) => [id, 0, 1, 2, 3, 4]));
    expect(placesFor(edges[0], sd6).map((p) => p.id)).toEqual(placesFor(customRange(1e6, 2e6), sd6).map((p) => p.id));
    expect(placesFor(customRange(1e6, 2e6), sd7).at(-6)!.id).toBe(131);
    expect([100, 114, 115, 117, 131, 132, 134].map(placeName)).toEqual(["SD 160m", "SD 23cm", "SD All HF", "SD custom 1", "SD custom 15", "SD Marine", "SD 915"]);
  });

  it("never suggests replacing something", () => {
    const l = parsePlaces(lines([0, 1, 2, 3, 100]))!;
    const c = [customRange(1e6, 2e6), customRange(3e6, 4e6)];
    expect(suggestPlaces([band("160m"), band("80m"), ...c], l)).toEqual({ "band:160m": 4, "band:80m": 101, [c[0].id]: 117, [c[1].id]: 118 });
    expect(suggestPlaces([band("160m")], parsePlaces(lines([0, 1, 2, 3, 4, 100]))!)).toEqual({ "band:160m": null });
  });
});

describe("calibration rows", () => {
  // The firmware's own correction (apply_CH0_error_term / apply_CH1_error_term), fed with what the H would store.
  it("gives the H terms that correct a reading the way it does it", () => {
    const freqs = Array.from({ length: 101 }, (_, i) => 7e6 + i * 1e3);
    const e00: Complex = [0.05, -0.02], e11: Complex = [0.1, 0.06], T: Complex = [0.7, 0.3], tr: Complex = [0.6, -0.4];
    const m11 = (g: Complex) => C.add(e00, C.div(C.mul(T, g), C.sub([1, 0], C.mul(e11, g))));
    const all = (v: Complex) => freqs.map(() => v);
    const cal: CalData = { name: "t", created: "", freqs, kit: IDEAL_KIT, enhancedResponse: false, open: all(m11([1, 0])), short: all(m11([-1, 0])), load: all(e00), thru: all(tr), thru11: all(e00) };
    const { rows, sum } = encodeCal(cal);
    expect(rows).toHaveLength(202);
    expect(Math.max(...rows.map((r) => `xcal ${r}`.length))).toBeLessThan(64);
    expect(sum).toMatch(/^[0-9a-f]{8}$/);
    const f = (row: string) => row.split(" ")[1].match(/.{8}/g)!.map((h) => { const v = new DataView(new ArrayBuffer(4)); v.setUint32(0, parseInt(h, 16)); return v.getFloat32(0); });
    const [edr, edi, esr, esi, err, eri] = f(rows[50]);
    const [etr, eti] = f(rows[151]);
    const G: Complex = [0.3, -0.5], S: Complex = [0.2, 0.7];
    const m = C.sub(m11(G), [edr, edi]);
    const got = C.div(m, C.add([err, eri], C.mul(m, [esr, esi])));
    expect(got[0]).toBeCloseTo(G[0], 6); expect(got[1]).toBeCloseTo(G[1], 6);
    const s21 = C.mul(C.mul(tr, S), [etr, eti]);
    expect(s21[0]).toBeCloseTo(S[0], 6); expect(s21[1]).toBeCloseTo(S[1], 6);
    expect(encodeCal({ ...cal, thru: undefined, thru11: undefined }).rows).toHaveLength(101);
  });

  it("refuses readings that give no valid terms", () => {
    const freqs = Array.from({ length: 101 }, (_, i) => i + 1);
    const same = freqs.map((): Complex => [0, 0]);
    expect(() => encodeCal({ name: "", created: "", freqs, kit: IDEAL_KIT, enhancedResponse: false, open: same, short: same, load: same })).toThrow(/Degenerate/);
    const g = (v: number) => freqs.map((): Complex => [v, 0]);
    expect(() => encodeCal({ name: "", created: "", freqs, kit: IDEAL_KIT, enhancedResponse: false, open: g(1), short: g(-1), load: same, thru: same })).toThrow(/invalid/);
  });
});
