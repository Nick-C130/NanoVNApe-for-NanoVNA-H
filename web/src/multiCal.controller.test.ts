import { describe, expect, it, vi } from "vitest";
import { H_BANDS, bandRange, customRange, PRESET_RANGES } from "./lib/multiCal";
import { dutS } from "./lib/mock";
import type { HSimLink } from "./lib/hsim";

const mem = new Map<string, string>();
Object.defineProperty(globalThis, "localStorage", { configurable: true, value: {
  getItem: (k: string) => mem.get(k) ?? null, setItem: (k: string, v: string) => { mem.set(k, String(v)); },
  removeItem: (k: string) => { mem.delete(k); }, key: (i: number) => [...mem.keys()][i] ?? null, clear: () => mem.clear(),
  get length() { return mem.size; },
} });
const band = (n: string) => bandRange(H_BANDS.find((b) => b.name === n)!);
const HF = PRESET_RANGES.find((r) => r.id === "hf")!;

async function fresh() {
  vi.resetModules();
  mem.clear();
  const store = await import("./store");
  const c = await import("./controller");
  const { HSimLink } = await import("./lib/hsim");
  let link: HSimLink | null = null;
  const send = HSimLink.prototype.send;
  // eslint-disable-next-line typescript/no-this-alias
  vi.spyOn(HSimLink.prototype, "send").mockImplementation(function (this: HSimLink, b: Uint8Array) { link = this; return send.call(this, b); });
  await c.connectSimulator("nanovna-h");
  return { ...store, c, link: () => link! };
}
/** Worst S11 error of the displayed (corrected) antenna sweep against the simulated truth. */
const worst = (data: { f: number; s11: [number, number] }[]) =>
  Math.max(...data.map((p) => { const g = dutS("antenna", p.f).s11; return Math.hypot(p.s11[0] - g[0], p.s11[1] - g[1]); }));

describe("many-band calibration on the simulated H", () => {
  it("measures each standard over all ranges, saves the set and picks the right calibration", async () => {
    const { c, get, set, link } = await fresh();
    expect(get().info).toMatchObject({ model: "NanoVNA-H", maxPoints: 101 });
    const ranges = [band("40m"), band("2m"), HF, customRange(100e6, 110e6)];
    c.startMultiCal(ranges, true);
    link().sent.length = 0;
    for (const std of ["open", "short", "load", "thru"] as const) await c.measureMulti(std);
    const scans = link().sent.filter((x) => x.startsWith("scan"));
    expect(scans).toHaveLength(16);
    expect(scans[0]).toBe("scan 6950000 7350000 101 0b111011");
    expect(scans[12]).toBe("scan 6950000 7350000 101 0b111111");
    expect(link().sent.filter((x) => x.startsWith("bandwidth"))).toEqual(Array(4).fill(["bandwidth 39", "bandwidth 3"]).flat());
    await c.checkMulti("load");
    expect(Object.values(get().multiCal!.check!.worst).every((v) => v < 0.001)).toBe(true);
    expect(await c.saveMultiCal({ "band:40m": "Shack 40", "band:2m": "  " })).toEqual(["Shack 40", "2m", "All HF", "100–110 MHz"]);
    // The first one is in use straight away.
    expect(get()).toMatchObject({ start: 6950000, stop: 7350000, points: 101, multiCal: null });

    // Exact range: its own calibration, not interpolated.
    set({ start: ranges[0].start, stop: ranges[0].stop, points: 101 });
    expect(get().cal!.name).toBe("Shack 40");
    await c.sweepOnce();
    expect(get().calInterp).toBe(false);
    expect(worst(get().data)).toBeLessThan(0.001);
    // 20 m has none of its own: the wider All HF is used and flagged.
    set({ start: band("20m").start, stop: band("20m").stop });
    expect(get().calSetWide).toBe("All HF");
    // Nothing covers 70 cm: raw, not a wrong calibration.
    set({ start: band("70cm").start, stop: band("70cm").stop });
    expect(get().cal).toBeNull();
    set({ start: ranges[1].start, stop: ranges[1].stop });
    expect(get().cal!.name).toBe("2m");
    // Reconnecting keeps the set in use.
    await c.disconnect();
    await c.connectSimulator("nanovna-h");
    expect(get().calSetId).not.toBeNull();
    expect(get().cal!.name).toBe("2m");
    // Choosing a calibration by hand releases the set.
    c.resetCalibration();
    expect(get().calSetId).toBeNull();
  });

  it("uses, renames and deletes each saved calibration on its own", async () => {
    const { c, get } = await fresh();
    const { readCalSets } = await import("./profiles");
    c.startMultiCal([band("40m"), band("20m")], false);
    for (const std of ["open", "short", "load"] as const) await c.measureMulti(std);
    await c.saveMultiCal({ "band:40m": "A", "band:20m": "B" });
    const id = get().calSetId!;
    await c.activateSavedCal(id, "band:20m");
    expect(get()).toMatchObject({ start: band("20m").start, stop: band("20m").stop });
    expect(get().cal!.name).toBe("B");
    expect(c.renameSavedCal(id, "band:20m", " Attic ")).toBe(true);
    expect(get().cal!.name).toBe("Attic");
    expect(c.renameSavedCal(id, "band:20m", " ")).toBe(false);
    c.deleteSavedCal(id, "band:20m");
    expect(get().cal).toBeNull();
    expect(readCalSets()[0].items.map((i) => i.cal.name)).toEqual(["A"]);
    c.deleteSavedCal(id, "band:40m");
    expect(readCalSets()).toEqual([]);
  });

  it("stores calibrations on the H, and never writes over something the user has not seen", async () => {
    const { c, get, link } = await fresh();
    c.startMultiCal([band("40m"), band("2m")], false);
    for (const std of ["open", "short", "load"] as const) await c.measureMulti(std);
    await c.saveMultiCal();
    const id = get().calSetId!;
    const seen = await c.readStoredCals();
    if (!seen || seen === "unsupported") throw new Error("no list");
    const before = new Map(link().cals);
    // Changed behind our back: nothing is sent.
    link().cals.set(103, { f0: 1, f1: 2, status: 0x161, words: [] });
    await expect(c.storeOnH(id, [{ rangeId: "band:40m", place: 103 }], seen)).rejects.toThrow(/changed/);
    link().cals.delete(103);
    await expect(c.storeOnH(id, [{ rangeId: "band:40m", place: 0 }, { rangeId: "band:2m", place: 0 }], seen)).rejects.toThrow(/same place/);
    expect(link().cals).toEqual(before);
    // Stopping halfway leaves the place alone.
    const ctl = new AbortController();
    await expect(c.storeOnH(id, [{ rangeId: "band:40m", place: 2 }], seen, { signal: ctl.signal, onProgress: (_, p) => { if (p > 0.5) ctl.abort(); } })).rejects.toThrow();
    expect(link().cals).toEqual(before);
    const now = await c.storeOnH(id, [{ rangeId: "band:40m", place: 103 }, { rangeId: "band:2m", place: 2 }], seen);
    expect(now!.places.find((p) => p.id === 103)).toMatchObject({ start: 6950000, stop: 7350000, used: true });
    expect(now!.places.find((p) => p.id === 2)).toMatchObject({ start: band("2m").start, used: true });
    expect(link().cals.get(1)).toEqual(before.get(1));
    expect(link().cals.get(103)!.words).toHaveLength(808);
    expect(link().sent.some((x) => /^save/.test(x))).toBe(false);
    expect(get().running).toBe(false);
    // A failed write can empty the place, and the message must not claim otherwise.
    link().failWrite = true;
    await expect(c.storeOnH(id, [{ rangeId: "band:2m", place: 1 }], now!)).rejects.toThrow(/may now be empty/);
    const after = await c.readStoredCals();
    expect(after && after !== "unsupported" && after.places.find((p) => p.id === 1)!.used).toBe(false);
    link().noXcal = true;
    expect(await c.readStoredCals()).toBe("unsupported");
  });

  it("uses a band's own calibration from any saved set, and knows what the H has", async () => {
    const { c, get, set, link } = await fresh();
    const { storedFor } = await import("./lib/hcal");
    const make = async (r: ReturnType<typeof band>) => {
      c.startMultiCal([r], false);
      for (const std of ["open", "short", "load"] as const) await c.measureMulti(std);
      await c.saveMultiCal();
      return get().calSetId;
    };
    const hf = await make(HF), m40 = await make(band("40m"));
    expect(c.savedCalFor(band("20m").start, band("20m").stop)).toBeNull(); // All HF covers it, but is not its own
    await c.sweepRange(HF);
    expect(get().calSetId).toBe(hf);
    // Typing in the range works like the button: exact in another set beats the wider one in use.
    set({ start: band("40m").start, stop: band("40m").stop });
    expect(get()).toMatchObject({ calSetId: m40, calSetWide: null });
    expect(get().cal!.name).toBe("40m");
    await c.activateCalSet(null);
    await c.sweepRange(band("40m"));
    expect(get().cal!.name).toBe("40m");

    const list = get().hStored;
    if (!list || list === "unsupported") throw new Error("not read on connecting");
    expect(storedFor(band("40m"), list).map((p) => p.id)).toEqual([1]);
    expect(storedFor(band("80m"), list)).toEqual([]);
    await c.storeOnH(m40!, [{ rangeId: "band:40m", place: 103 }], list);
    expect(storedFor(band("40m"), get().hStored as typeof list).map((p) => p.id)).toEqual([103, 1]);
    link().noXcal = true;
    await c.readStoredCals();
    expect(get().hStored).toBe("unsupported");
    await c.disconnect();
    expect(get().hStored).toBeNull();
  });

  it("retries a short reply and never stores it", async () => {
    const { c, get, link } = await fresh();
    c.startMultiCal([band("40m"), band("20m")], false);
    link().dropLines = 1;
    await c.measureMulti("open");
    expect(get().multiCal!.status.open).toEqual({ "band:40m": "ok", "band:20m": "ok" });
    link().dropLines = 3;
    await c.measureMulti("short");
    expect(get().multiCal!.status.short).toEqual({ "band:40m": "failed", "band:20m": "ok" });
    await c.measureMulti("load");
    expect(c.multiCalComplete().length).toBe(1);
    await c.measureMulti("short", ["band:40m"]);
    expect(c.multiCalComplete().length).toBe(2);
  });

  it("flags a check made with the wrong connector", async () => {
    const { c, get, link } = await fresh();
    c.startMultiCal([band("40m")], false);
    for (const std of ["open", "short", "load"] as const) await c.measureMulti(std);
    const p = c.checkMulti("open");
    await vi.waitFor(() => expect(link().dut).toBe("open"));
    link().dut = "load";
    await p;
    expect(get().multiCal!.check!.worst["band:40m"]).toBeGreaterThan(0.5);
  });

  it("keeps finished ranges when paused", async () => {
    const { c, get } = await fresh();
    c.startMultiCal(PRESET_RANGES, false);
    const p = c.measureMulti("open");
    await vi.waitFor(() => expect(get().multiCal!.busy!.done).toBeGreaterThan(1));
    c.stopMultiCal();
    await p;
    const done = Object.keys(get().multiCal!.status.open!).length;
    expect(done).toBeGreaterThan(1);
    expect(done).toBeLessThan(17);
    expect(get().running).toBe(false);
  });

  it("stops at once when the H locks up, keeps the readings and finishes after a restart", async () => {
    vi.useFakeTimers();
    try {
      const started = fresh();
      await vi.advanceTimersByTimeAsync(5000);
      const { c, get, link } = await started;
      const ids = ["40m", "20m", "10m"].map(band);
      c.startMultiCal(ids, false);
      const run = async (p: Promise<unknown>, ms = 20000) => { await vi.advanceTimersByTimeAsync(ms); await p; };
      await run(c.measureMulti("open"));
      await run(c.measureMulti("short"));
      link().stallAfterScans = 1;
      const t0 = Date.now();
      let ended = 0;
      const p = c.measureMulti("load").then(() => { ended = Date.now() - t0; });
      await run(p, 40000);
      expect(ended).toBeLessThan(30000);
      expect(get()).toMatchObject({ stalled: true, status: "disconnected", running: false });
      expect(get().multiCal).toMatchObject({ busy: null, status: { load: { "band:40m": "ok" } } });
      expect(c.multiCalComplete().length).toBe(1);

      // The same readings come back after a page reload.
      vi.resetModules();
      const store = await import("./store");
      const again = await import("./controller");
      again.restoreMultiCal();
      expect(store.get().multiCal!.status).toMatchObject({ open: { "band:10m": "ok" }, load: { "band:40m": "ok" } });
      await run(again.connectSimulator("nanovna-h"), 5000);
      expect(store.get().stalled).toBe(false);
      await run(again.measureMulti("load", ["band:20m", "band:10m"]));
      expect(again.multiCalComplete().length).toBe(3);
      await run(again.saveMultiCal());
      expect(mem.has("webvna.caldraft.v1.nanovna")).toBe(false);
    } finally { vi.useRealTimers(); }
  });

  it("says which command the H stopped at while storing, and what was stored before", async () => {
    const { c, get, link } = await fresh();
    c.startMultiCal([band("40m"), band("2m")], false);
    for (const std of ["open", "short", "load"] as const) await c.measureMulti(std);
    await c.saveMultiCal();
    const seen = await c.readStoredCals();
    if (!seen || seen === "unsupported") throw new Error("no list");
    const id = get().calSetId!;
    vi.useFakeTimers();
    try {
      let n = 0;
      link().stallOn = { test: (cmd: string) => /^xcal 57 /.test(cmd) && ++n === 2 } as RegExp;
      const p = expect(c.storeOnH(id, [{ rangeId: "band:40m", place: 103 }, { rangeId: "band:2m", place: 2 }], seen)).rejects.toThrow(/stopped answering/);
      await vi.advanceTimersByTimeAsync(30000);
      await p;
    } finally { vi.useRealTimers(); }
    expect(get()).toMatchObject({ stalled: true, status: "disconnected", running: false });
    expect(get().stalledAt).toMatch(/^xcal 57: \d+ bytes, then no reply for \d+\.\d s; 2m to Slot 2, 1 of 2 stored before$/);
    expect(get().log.some((l) => l.msg.includes(get().stalledAt))).toBe(true);
  });

  it("leaves continuous sweeping when the H locks up", async () => {
    vi.useFakeTimers();
    try {
      const started = fresh();
      await vi.advanceTimersByTimeAsync(5000);
      const { c, get, link } = await started;
      link().stallAfterScans = 4;
      const p = c.startContinuous();
      await vi.advanceTimersByTimeAsync(40000);
      await p;
      expect(get()).toMatchObject({ stalled: true, status: "disconnected", running: false });
    } finally { vi.useRealTimers(); }
  });
});
