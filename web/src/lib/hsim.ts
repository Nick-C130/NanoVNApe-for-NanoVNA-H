// NanoVNA-H simulator: the text protocol of NanoVNApe / NanoVNA-D 1.2.52, with an uncorrected frequency
// response that changes across the range, so a calibration for the wrong band gives visibly wrong readings.
import { C, type Complex } from "./complex";
import { LinkBase } from "./links";
import { dutS, type Dut, type SimFile } from "./mock";

const MAX_POINTS = 101;

export class HSimLink extends LinkBase {
  kind = "Simulator";
  dut: Dut = "antenna";
  file: SimFile | null = null;
  /** NanoVNApe build it runs. */
  build = "0.1.3";
  /** Commands received, oldest first (for tests). */
  sent: string[] = [];
  /** Return fewer lines for the next `dropLines` scans (for tests). */
  dropLines = 0;
  /** Lock up after this many more scans: no replies, and writes never finish (for tests). */
  stallAfterScans = Infinity;
  /** Lock up on this command, after echoing it (for tests). */
  stallOn: RegExp | null = null;
  /** Stored calibrations: place id → range, status and error terms (as sent). All five slots are in use, as on a used H. */
  cals = new Map<number, { f0: number; f1: number; status: number; words: number[] }>(
    [[1800000, 30000000], [6950000, 7350000], [13942000, 14408000], [2000000, 202000000], [143334000, 148666000]]
      .map(([f0, f1], i) => [i, { f0, f1, status: 0x161, words: [] }]));
  /** Like older firmware: no `xcal`. */
  noXcal = false;
  /** Fail the write itself, which can leave the place empty (for tests). */
  failWrite = false;
  private incoming: { f0: number; f1: number; rows: Map<number, number[]> } | null = null;
  private line = "";
  private refresh: ReturnType<typeof setInterval> | undefined;
  private sweepX = 0;
  private bw = 3; // divisor - 1 at 4000 Hz: 1000 Hz

  private raw(f: number): { s11: Complex; s21: Complex } {
    const { s11: G, s21: S } = dutS(this.dut, f, this.file);
    const ph = -2 * Math.PI * f * 1.2e-9;
    const e00 = C.polar(0.06, ph * 0.3 + 1), e11 = C.polar(0.08, ph * 0.5), T = C.polar(0.85, ph);
    const n = () => (Math.random() - 0.5) * 2e-5;
    const s11 = C.add(e00, C.div(C.mul(T, G), C.sub([1, 0], C.mul(e11, G))));
    const s21 = C.mul(C.polar(0.7, ph * 1.4), S);
    return { s11: [s11[0] + n(), s11[1] + n()], s21: [s21[0] + n(), s21[1] + n()] };
  }

  private xcal(a: string[]): string[] {
    if (a[0] === "list") {
      const line = (id: number) => { const c = this.cals.get(id); return c ? `${id} ${c.f0} ${c.f1} ${MAX_POINTS} ${c.status}` : `${id} 0 0 0 0`; };
      return ["sd 0", ...Array.from({ length: 5 }, (_, i) => line(i)), ...Array.from({ length: 32 }, (_, i) => line(100 + i))];
    }
    if (a[0] === "begin") { this.incoming = { f0: Number(a[1]), f1: Number(a[2]), rows: new Map() }; return ["ok"]; }
    const inc = this.incoming;
    if (!inc) return ["err not started"];
    if (a[0] === "end") {
      this.incoming = null;
      const at = (i: number) => inc.rows.get(i);
      const idx = Array.from({ length: MAX_POINTS }, (_, i) => i);
      const et = idx.filter((i) => at(i + 128)).length;
      if (!idx.every((i) => at(i)) || (et && et !== MAX_POINTS)) return ["err sum"];
      const words = [0, 1, 2].flatMap((t) => idx.flatMap((i) => at(i)!.slice(t * 2, t * 2 + 2))).concat(idx.flatMap((i) => at(i + 128) ?? [0x3f800000, 0]));
      const sum = words.reduce((s, w) => ((((s << 1) | (s >>> 31)) >>> 0) + w) >>> 0, 0);
      if (sum !== parseInt(a[2], 16)) return ["err sum"];
      if (this.failWrite) { this.cals.delete(Number(a[1])); return [Number(a[1]) < 100 ? "err slot" : "err card"]; }
      this.cals.set(Number(a[1]), { f0: inc.f0, f1: inc.f1, status: 0x161 | (et ? 0x80 : 0), words });
      return ["ok"];
    }
    const words = (a[1] ?? "").match(/.{8}/g)?.map((h) => parseInt(h, 16)) ?? [];
    if (words.length !== (Number(a[0]) < 128 ? 6 : 2)) return ["err row"];
    inc.rows.set(Number(a[0]), words);
    return ["ok"];
  }

  private run(cmd: string): string[] {
    const [name, ...a] = cmd.split(/\s+/);
    switch (name) {
      case "": case "pause": case "resume": case "power": case "time": case "refresh": case "touch": case "release": return [];
      case "info": return ["Board: NanoVNA-H", "Version: 1.2.52 [p:101, IF:12k, ADC:192k, Lcd:320x240]", `NanoVNApe V${this.build} (simulated)`];
      case "version": return ["1.2.52"];
      case "vbat": return ["4012 mV"];
      case "bandwidth":
        if (a.length === 1) this.bw = Number(a[0]);
        return [`bandwidth ${this.bw} (${Math.floor(4000 / (this.bw + 1))}Hz)`];
      case "scan": {
        const start = Number(a[0]), stop = Number(a[1]), points = Number(a[2] ?? MAX_POINTS), mask = Number(a[3] ?? 0);
        if (!start || !stop || start > stop) return ["frequency range is invalid"];
        if (!points || points > MAX_POINTS) return [`sweep points exceeds range ${MAX_POINTS}`];
        const n = points - (this.dropLines > 0 ? (this.dropLines--, 1) : 0);
        return mask & 7 ? Array.from({ length: n }, (_, i) => {
          const f = start + Math.floor((i * (stop - start) + Math.floor((points - 1) / 2)) / (points - 1));
          // No device calibration is stored, so corrected and uncorrected replies are the same here.
          const { s11, s21 } = this.raw(f);
          return [mask & 1 ? String(f) : "", mask & 2 ? s11.map((v) => v.toFixed(9)).join(" ") : "", mask & 4 ? s21.map((v) => v.toFixed(9)).join(" ") : ""]
            .filter(Boolean).join(" ") + " ";
        }) : [];
      }
      case "xcal": return this.noXcal ? ["xcal?"] : this.xcal(a);
      default: return [`${name}?`];
    }
  }

  /** A stand-in for the H's display: a grid with a column that moves while the live screen is on. */
  private frame(): Uint8Array {
    const out = new Uint8Array(320 * 240 * 2);
    for (let i = 0; i < 320 * 240; i++) {
      const c = i % 320 % 40 === 0 || Math.floor(i / 320) % 40 === 0 ? 0x4208 : 0;
      out[i * 2] = c >> 8; out[i * 2 + 1] = c & 255;
    }
    return out;
  }
  private draw(kind: "bulk" | "fill", x: number, y: number, w: number, h: number, colour: number) {
    const n = kind === "bulk" ? w * h : 1;
    const out = new Uint8Array(14 + n * 2 + 6), v = new DataView(out.buffer), enc = new TextEncoder();
    out.set(enc.encode(kind + "\r\n"));
    [x, y, w, h].forEach((q, i) => v.setInt16(6 + i * 2, q, true));
    for (let i = 0; i < n; i++) v.setUint16(14 + i * 2, colour);
    out.set(enc.encode("ch> \r\n"), 14 + n * 2);
    this.push(out);
  }
  private setRefresh(on: boolean) {
    clearInterval(this.refresh);
    this.refresh = on ? setInterval(() => {
      this.draw("fill", this.sweepX, 120, 8, 4, 0);
      this.sweepX = (this.sweepX + 8) % 320;
      this.draw("bulk", this.sweepX, 120, 8, 4, 0xffe0);
    }, 50) : undefined;
  }

  protected async write(bytes: Uint8Array): Promise<void> {
    if (this.closed) throw new Error("Simulator closed.");
    if (this.stallAfterScans < 0) return new Promise(() => undefined);
    for (const b of bytes) {
      if (b !== 13) { if (b >= 32) this.line += String.fromCharCode(b); continue; }
      const cmd = this.line.trim();
      this.line = "";
      this.sent.push(cmd);
      if (this.stallOn?.test(cmd)) { this.stallAfterScans = -1; this.push(new TextEncoder().encode(cmd + "\r\n")); return; }
      if (cmd.startsWith("scan") && --this.stallAfterScans < 0) return;
      const [name, x, y] = cmd.split(/\s+/);
      if (name === "capture") {
        setTimeout(() => { this.push(new TextEncoder().encode("capture\r\n")); this.push(this.frame()); this.push(new TextEncoder().encode("ch> ")); }, 1);
        continue;
      }
      if (cmd === "reset dfu") { setTimeout(() => this.markClosed(), 20); return; }
      if (name === "refresh") this.setRefresh(x === "on");
      if (name === "touch" && this.refresh) this.draw("bulk", Math.min(312, Number(x)), Math.min(232, Number(y)), 8, 8, 0xf800);
      const reply = cmd + "\r\n" + this.run(cmd).map((l) => l + "\r\n").join("") + "ch> ";
      setTimeout(() => this.push(new TextEncoder().encode(reply)), cmd.startsWith("scan") ? 20 : 1);
    }
  }

  async close(): Promise<void> { this.setRefresh(false); this.markClosed(); }
}
