import { describe, expect, it } from "vitest";
import { decodeFrame, rgb565, ScreenStream } from "./hscreen";
import { HSimLink } from "./hsim";
import { NanoVNA } from "./nanovna";

const text = (s: string) => [...new TextEncoder().encode(s)];
const packet = (kind: "bulk" | "fill", x: number, y: number, w: number, h: number, colours: number[]) => [
  ...text(kind + "\r\n"), ...[x, y, w, h].flatMap((v) => [v & 255, (v >> 8) & 255]),
  ...colours.flatMap((c) => [c >> 8, c & 255]), ...text("ch> \r\n"),
];
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("screen stream", () => {
  it("converts RGB565 to canvas pixels", () => {
    expect([0xf800, 0x07e0, 0x001f, 0xffff].map(rgb565)).toEqual([0xff0000ff, 0xff00ff00, 0xffff0000, 0xffffffff]);
    expect([...decodeFrame(new Uint8Array([0xf8, 0, 0, 0x1f]))]).toEqual([0xff0000ff, 0xffff0000]);
  });

  it("draws packets split at any byte, between shell text", () => {
    const bytes = [
      ...text("refresh on\r\nch> "), ...packet("fill", 1, 1, 3, 2, [0xf800]),
      ...text("touch 10 20\r\nch> "), ...packet("bulk", 0, 0, 2, 1, [0x07e0, 0x001f]),
    ];
    const want = new Uint32Array(5 * 4);
    for (const i of [6, 7, 8, 11, 12, 13]) want[i] = 0xff0000ff;
    want[0] = 0xff00ff00; want[1] = 0xffff0000;
    for (let size = 1; size <= bytes.length; size++) {
      const px = new Uint32Array(5 * 4), s = new ScreenStream(5, 4, px);
      for (let i = 0; i < bytes.length; i += size) s.push(new Uint8Array(bytes.slice(i, i + size)));
      expect(px).toEqual(want);
    }
  });

  it("recovers after a damaged header and after an echo inside the pixels", () => {
    const px = new Uint32Array(5 * 4), s = new ScreenStream(5, 4, px);
    const broken = packet("bulk", 0, 0, 2, 2, [1, 2, 3, 4]);
    broken.splice(16, 0, ...text("touch 1 1\r\n"));
    s.push(new Uint8Array([...packet("bulk", 4, 0, 2, 1, [1, 1]), ...broken, ...packet("fill", 4, 3, 1, 1, [0xffff])]));
    expect(px[19]).toBe(0xffffffff);
    expect(px[4]).toBe(0);
  });
});

describe("live screen on the simulated H", () => {
  it("mirrors, touches, then leaves the link clean for sweeps", async () => {
    const link = new HSimLink(), vna = new NanoVNA(link);
    await vna.init();
    await vna.touch(1, 1); // ignored: not live
    const ctl = new AbortController();
    let px: Uint32Array | null = null;
    const done = vna.liveScreen((p) => { px = p; }, ctl.signal);
    await sleep(500);
    expect(px).toHaveLength(320 * 240);
    await vna.touch(100, 50);
    await vna.release(100, 50);
    await sleep(150);
    expect(px![50 * 320 + 100]).toBe(0xff0000ff);
    ctl.abort();
    await done;
    expect(link.sent.filter((c) => /^(touch|release|refresh|capture|resume)/.test(c)))
      .toEqual(["refresh off", "resume", "capture", "refresh on", "touch 100 50", "release 100 50", "refresh off"]);
    expect(await vna.scanRaw(7e6, 7.3e6, 101, false)).toHaveLength(101);
    await link.close();
  });

  it("connects to an H that is still streaming its screen", async () => {
    const link = new HSimLink();
    await link.send(new TextEncoder().encode("refresh on\r"));
    await sleep(120);
    const info = await new NanoVNA(link).init();
    expect(info).toMatchObject({ model: "NanoVNA-H", maxPoints: 101, fwMajor: 1, fwMinor: 2 });
    await link.close();
  });
});
