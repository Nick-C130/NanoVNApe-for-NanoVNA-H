import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { checkBuild, FALLBACK, H_CODE_SIZE, H_FLASH_SIZE, H_PAGE, identifyFlash, padToPages, parseBuildList, updateModeReachable, WITHDRAWN, writeOrder } from "./hfirmware";
import { openDfu, testWriting, updateH, UpdateError } from "./dfu";
import { SimBootloader } from "./dfusim";

const root = new URL("../../../", import.meta.url);
const list = parseBuildList(JSON.parse(readFileSync(new URL("firmware-builds.json", root), "utf8")));
const image = (version: string) => new Uint8Array(readFileSync(new URL(`V${version}/NanoVNApe for NanoVNA H V${version}.bin`, root)));
const v013 = image("0.1.3"), sd3 = image("0.1.3-sd3");

function flashWith(fw: Uint8Array): Uint8Array {
  const f = new Uint8Array(H_FLASH_SIZE).fill(0xff);
  f.set(fw);
  for (let i = H_CODE_SIZE; i < H_FLASH_SIZE; i++) f[i] = (i * 7) & 255; // calibrations and settings
  return f;
}
const run = async (sim: SimBootloader, fw: Uint8Array) => {
  let backup: Uint8Array | null = null;
  const result = await updateH(await openDfu(sim as unknown as USBDevice), fw, { retryDelayMs: 0, onBackup: (b) => { backup = b; } });
  return { ...result, backup: backup as Uint8Array | null };
};

describe("list of builds", () => {
  it("every listed file exists and passes the updater's checks", async () => {
    expect(list.builds.length).toBeGreaterThan(1);
    for (const b of list.builds) await checkBuild(b, new Uint8Array(readFileSync(new URL(b.file, root))));
  });
  it("the shipped copy is V0.1.3", async () => {
    await checkBuild(FALLBACK, new Uint8Array(readFileSync(new URL("web/public/firmware/NanoVNApe-H-V0.1.3.bin", root))));
  });
  it("never offers a withdrawn, oversized or incomplete build, even if listed", () => {
    const good = { ...FALLBACK, version: "9", sha256: "a".repeat(64) };
    const bad = [{ ...good, sha256: WITHDRAWN[0].sha256 }, { ...good, version: "0.1.3-sd2" }, { ...good, size: H_CODE_SIZE + 1 }, { ...good, sha256: "" }, { ...good, file: "../x.bin" }, null];
    expect(parseBuildList({ builds: [...bad, good] }).builds.map((b) => b.version)).toEqual(["9", "0.1.3"]);
    expect(parseBuildList({ builds: [good], withdrawn: [{ version: "9", sha256: "", reason: "" }] }).builds).toEqual([FALLBACK]);
  });
  it("refuses a damaged file", async () => {
    const d = v013.slice(); d[5000] ^= 1;
    await expect(checkBuild(FALLBACK, d)).rejects.toThrow("checksum");
  });
});

describe("updating a simulated H", () => {
  for (const [name, from, to] of [["V0.1.3 to sd3", v013, sd3], ["sd3 back to V0.1.3", sd3, v013]] as const) {
    it(name, async () => {
      const sim = new SimBootloader(flashWith(from)), before = sim.flash.slice();
      const r = await run(sim, to);
      expect(r.backup).toEqual(before);
      expect(r.savedKept).toBe(true);
      expect(sim.flash.slice(0, to.length)).toEqual(to);
      expect(sim.flash.slice(H_CODE_SIZE)).toEqual(before.slice(H_CODE_SIZE));
      expect(Math.max(...sim.erased)).toBeLessThan(H_CODE_SIZE / H_PAGE);
      expect((await run(sim, to)).written).toBe(0); // nothing left to do
    });
  }

  it("identifies what was on the H", async () => {
    expect(await identifyFlash(flashWith(v013), list)).toBe("0.1.3");
    expect(await identifyFlash(flashWith(sd3), list)).toBe("0.1.3-sd3");
    expect(await identifyFlash(new Uint8Array(H_FLASH_SIZE).fill(0xff), list)).toBe(null);
  });

  it("stopped at any point, it can be finished afterwards", async () => {
    const steps = 2 * (padToPages(sd3).length / H_PAGE);
    for (let n = 0; n < steps; n += 7) {
      const sim = new SimBootloader(flashWith(v013));
      sim.unplugAfter = n;
      const e = await run(sim, sd3).catch((x: unknown) => x);
      expect(e).toBeInstanceOf(UpdateError);
      expect((e as UpdateError).wrote).toBe(true);
      // Up to the last few pages, the old way into update mode is whole.
      if ((e as UpdateError).jogWorks) expect(updateModeReachable(sim.flash)).toBe(true);
      const again = new SimBootloader(sim.flash);
      await run(again, sd3);
      expect(again.flash.slice(0, sd3.length)).toEqual(sd3);
    }
  }, 60000);

  it("replaces the start-up code last", () => {
    const { first, last } = writeOrder(flashWith(v013), padToPages(sd3));
    expect(last).toEqual([0, 3, 6]); // the pages an emulated V0.1.3 runs through on its way to update mode
    expect(first).not.toContain(0);
  });

  it("writes a page again when it reads back wrong, and gives up if that doesn't help", async () => {
    const sim = new SimBootloader(flashWith(v013));
    sim.corrupt = { page: 20, times: 1 };
    await run(sim, sd3);
    expect(sim.flash.slice(0, sd3.length)).toEqual(sd3);
    const bad = new SimBootloader(flashWith(v013));
    bad.corrupt = { page: 20, times: 99 };
    await expect(run(bad, sd3)).rejects.toMatchObject({ wrote: true, jogWorks: true });
    expect(bad.erased).not.toContain(0);
  });

  it("writes again after a write error from the bootloader", async () => {
    const sim = new SimBootloader(flashWith(v013));
    sim.failPage = 30;
    expect((await run(sim, sd3)).retries).toBe(1);
    expect(sim.flash.slice(0, sd3.length)).toEqual(sd3);
  });

  it("refuses an H4, and writes nothing if the backup can't be kept", async () => {
    const h4 = new SimBootloader(flashWith(v013));
    h4.memory = "@Internal Flash  /0x08000000/128*0002Kg";
    await expect(run(h4, sd3)).rejects.toMatchObject({ wrote: false });
    const sim = new SimBootloader(flashWith(v013));
    await expect(updateH(await openDfu(sim as unknown as USBDevice), sd3, { onBackup: () => { throw new Error("no room"); } })).rejects.toMatchObject({ wrote: false, message: "no room" });
    expect(h4.erased.concat(sim.erased)).toEqual([]);
  });

  it("gets past a step that never finishes, at any point, by reconnecting", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      for (let n = 0; n < 135; n += 9) { // erase, address and write for each page
        const sim = new SimBootloader(flashWith(sd3)), before = sim.flash.slice();
        sim.stickAfter = n;
        const done = run(sim, v013);
        let settled = false;
        done.then(() => { settled = true; }, () => { settled = true; });
        while (!settled) await vi.advanceTimersByTimeAsync(5000);
        const r = await done;
        expect(r.retries).toBe(1);
        expect(r.savedKept).toBe(true);
        expect(r.backup).toEqual(before);
        expect(sim.flash.slice(0, v013.length)).toEqual(v013);
      }
    } finally { vi.useRealTimers(); }
  }, 60000);

  it("survives a page whose timers are held back for a minute", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      const sim = new SimBootloader(flashWith(sd3));
      const original = sim.controlTransferIn.bind(sim);
      let n = 0;
      // Every 50th answer, the clock has jumped by the time the page runs again.
      sim.controlTransferIn = async (a, b) => { const r = await original(a, b); if (++n % 50 === 0) vi.setSystemTime(Date.now() + 60000); return r; };
      const done = run(sim, v013);
      let settled = false;
      done.then(() => { settled = true; }, () => { settled = true; });
      while (!settled) await vi.advanceTimersByTimeAsync(100);
      expect((await done).retries).toBe(0);
    } finally { vi.useRealTimers(); }
  }, 60000);

  it("the write test only touches the unused page, and leaves it blank", async () => {
    const sim = new SimBootloader(flashWith(sd3)), before = sim.flash.slice();
    const r = await testWriting(await openDfu(sim as unknown as USBDevice), 10, { retryDelayMs: 0 });
    expect(r.retries).toBe(0);
    expect(new Set(sim.erased)).toEqual(new Set([47]));
    expect(sim.flash).toEqual(before);
    sim.flash[47 * H_PAGE] = 1;
    await expect(testWriting(await openDfu(sim as unknown as USBDevice), 10)).rejects.toThrow("not empty");
    for (const b of list.builds) expect(b.size).toBeLessThanOrEqual(47 * H_PAGE);
  });
});
