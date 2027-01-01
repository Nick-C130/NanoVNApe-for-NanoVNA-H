// nanoVNA-H / nanoVNA-H4 driver. These speak the v1 text protocol ("ch> " prompt):
// commands are ASCII lines ending in CR, and measurement data comes back as text.
//
// Sweep methods follow NanoVNA-Saver / NanoVNA-WebSaver:
//   >= 0.7.1  "scan_mask": `scan <start> <stop> <points> 0b001` (freqs) and
//                          `scan <start> <stop> <points> 0b110` (S11+S21 in one reply).
//   >= 0.2.0  "scan":       `scan <start> <stop> <points>` then `frequencies` / `data 0` / `data 1`.
//   else      "sweep":      `sweep <start> <stop> <points>` then `frequencies` / `data 0` / `data 1`.
//
// The old `sweep` command puts the device into a hold state that does not re-arm on a
// second identical command, which is why continuous sweeps need the newer `scan` path.
import type { Complex } from "./complex";
import { MIN_HZ, DATA_MODE, type DeviceInfo } from "./protocol";
import { DeviceStalledError, type LinkBase } from "./links";
import type { SweepOptions, SweepPoint } from "./litevna";
import type { CalData } from "./calibration";
import { encodeCal, parsePlaces, refusal, type HPlaces } from "./hcal";
import { decodeFrame, ScreenStream } from "./hscreen";

/** Model identification from the `info` banner. */
export function isH4(banner: string): boolean {
  return /NanoVNA-?H\s*4/i.test(banner);
}

/** True when the firmware identifies itself as a DipStick build (a portrait-screen variant
 * that keeps the H4 board but only sweeps fewer points). */
export function isDipStick(text: string): boolean {
  const lower = text.toLowerCase();
  return lower.includes("dipstick") || lower.includes("dude tested edition");
}

/** Maximum sweep points the firmware reports in its info banner, e.g. `[p:401, ...]`. The
 * first `p:` word match wins and an out-of-range value falls back to the board rating. */
export function reportedMaxPoints(text: string, fallback: number): number {
  const m = /(?:^|[^A-Za-z0-9_])p:(\d+)(?![A-Za-z0-9_])/.exec(text);
  if (!m) return fallback;
  const v = Number(m[1]);
  return v >= 2 && v <= 65535 ? v : fallback;
}

// IF bandwidth menu of the firmware GUI: fixed divisors of the ADC rate
// (AUDIO_ADC_FREQ / AUDIO_SAMPLES_COUNT), see nanovna.h and menu_bandwidth in ui.c.
// The shell command takes the divisor minus one, not Hz.
const IFBW_GROUPS: { max: number; divisors: number[] }[] = [
  { max: 16000, divisors: [1, 2, 8, 24, 80, 256] },
  { max: 8000, divisors: [1, 2, 8, 24, 80, 256] },
  { max: 4000, divisors: [1, 2, 4, 12, 40, 132] },
  { max: 2000, divisors: [1, 2, 6, 20, 66, 200] },
  { max: 1000, divisors: [1, 3, 10, 33, 100] },
];

/** IF bandwidth choices the firmware GUI offers for a device with max bandwidth `maxBandwidth` Hz. */
export function ifbwChoices(maxBandwidth: number): { hz: number; index: number }[] {
  if (!(maxBandwidth > 0)) return [];
  const group = IFBW_GROUPS.reduce(
    (best, g) => (Math.abs(g.max - maxBandwidth) < Math.abs(best.max - maxBandwidth) ? g : best),
    IFBW_GROUPS[IFBW_GROUPS.length - 1],
  );
  return group.divisors.map((d) => ({ hz: Math.floor(group.max / d), index: d - 1 }));
}

const WRITE_TIMEOUT_MS = 3000;

export class NanoVNA {
  readonly link: LinkBase;
  info: DeviceInfo | null = null;
  /** Highest IF bandwidth the firmware reported, in Hz (0 = unknown / unsupported). */
  maxBandwidth = 0;
  /** IF bandwidth the device is currently set to, in Hz (0 = unknown). */
  ifbw = 0;
  stats = { records: 0, badChecksum: 0, zeroChecksum: 0, sweeps: 0, lastSweepMs: 0 };
  private method: "sweep" | "scan" | "scan_mask" = "sweep";
  private deviceCal = false;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(link: LinkBase) { this.link = link; }

  /** Serialise device access: every public operation runs exclusively. */
  exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.queue.then(fn, fn);
    this.queue = run.catch(() => undefined);
    return run;
  }

  /** Read bytes until the given ASCII delimiter is seen; return the preceding bytes. */
  private async readUntil(delimiter: string, timeout = 4000): Promise<Uint8Array> {
    const out: number[] = [];
    const t0 = Date.now();
    for (;;) {
      const left = timeout - (Date.now() - t0);
      if (left <= 0) throw new Error("Timed out waiting for the device.");
      out.push((await this.link.read(1, left))[0]);
      if (out.length >= delimiter.length) {
        const tail = out.slice(-delimiter.length);
        if (tail.every((v, i) => v === delimiter.charCodeAt(i))) break;
      }
    }
    return new Uint8Array(out.slice(0, -delimiter.length));
  }

  /** A locked-up device also stops accepting data, and then the write itself would wait forever. */
  private async sendLine(command: string) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const write = this.link.send(new TextEncoder().encode(command + "\r"));
    try {
      await Promise.race([write, new Promise((_, reject) => { timer = setTimeout(() => reject(new DeviceStalledError()), WRITE_TIMEOUT_MS); })]);
    } catch (e) {
      write.catch(() => undefined);
      throw e;
    } finally { clearTimeout(timer); }
  }

  /** The reply to a scan starts only when the sweep is done, so allow for the bandwidth. */
  private scanTimeout(points: number): number {
    if (!this.ifbw) return 60000;
    return Math.max(20000, 5000 + 3 * points * 2 * (1000 / this.ifbw + 2));
  }

  /** Send one command and return the lines it printed (echo and blanks removed). */
  private async cmd(command: string, timeout = 4000): Promise<string[]> {
    this.link.flush();
    const t0 = Date.now(), before = this.link.received;
    // Without the data of a calibration row
    const stalled = (what = "") => new DeviceStalledError(`${command.replace(/ [0-9a-f]{16,}$/, "")}: ${what}no reply for ${((Date.now() - t0) / 1000).toFixed(1)} s`);
    try { await this.sendLine(command); }
    catch (e) { throw e instanceof DeviceStalledError ? stalled("not accepted, ") : e; }
    let reply: Uint8Array;
    try { reply = await this.readUntil("ch>", timeout); }
    catch (e) {
      if (this.link.closed) throw e;
      // Lost bytes and a locked-up device look the same so far. A live one answers an empty line at once.
      this.link.flush();
      // What did arrive, such as the echoed command, tells a deaf device from a busy one.
      const got = this.link.received - before;
      try { await this.sendLine(""); await this.readUntil("ch>", 2000); } catch { throw this.link.closed ? e : stalled(`${got} bytes, then `); }
      throw new Error("The device's reply was incomplete.", { cause: e });
    }
    const text = new TextDecoder().decode(reply);
    return text.split(/\r?\n/).map((l) => l.trim()).filter((l) => l !== "" && l !== command);
  }

  /** Parse "re im" text lines into complex values. */
  private async readPairs(command: string): Promise<Complex[]> {
    const lines = await this.cmd(command, 15000);
    return lines.map((l) => {
      const p = l.split(/\s+/);
      return [parseFloat(p[0]) || 0, parseFloat(p[1] ?? "0") || 0] as Complex;
    });
  }

  init(): Promise<DeviceInfo> {
    return this.exclusive(async () => {
      let banner = (await this.cmd("info")).join("\n");
      // A page that crashed while showing the live screen leaves the H streaming its display.
      if (/^(bulk|fill)$/m.test(banner) || !/board|nanovna/i.test(banner)) {
        await this.stopRefresh();
        banner = (await this.cmd("info")).join("\n");
      }
      let model = isH4(banner) ? "NanoVNA-H4" : "NanoVNA-H";
      let fwMajor = 0, fwMinor = 0, fwPatch = 0, versionText = "";
      try {
        const lines = await this.cmd("version");
        versionText = lines.join("\n");
        const m = (lines[0] ?? "").match(/(\d+)\.(\d+)(?:\.(\d+))?/);
        if (m) { fwMajor = +m[1]; fwMinor = +m[2]; fwPatch = +(m[3] ?? 0); }
      } catch { /* optional */ }
      const ver = fwMajor * 1_000_000 + fwMinor * 1000 + fwPatch;
      this.method = ver >= 7001 ? "scan_mask" : ver >= 2000 ? "scan" : "sweep";
      await this.queryBandwidth();
      // The firmware reports its real per-pass limit as `[p:NNN, ...]`; DipStick keeps the H4
      // board but sweeps fewer points, so the reported value wins over the board rating.
      const firmwareText = `${banner}\n${versionText}`;
      const fallback = model === "NanoVNA-H4" ? 401 : 101;
      const maxPoints = reportedMaxPoints(firmwareText, fallback);
      if (isDipStick(firmwareText)) model = `${model} (DipStick)`;
      this.info = {
        variant: 0, protocol: 0, hardware: 0, fwMajor, fwMinor, model,
        build: /NanoVNApe V(\S+)/.exec(banner)?.[1],
        // The H4 is rated to 1.5 GHz and usually still sweeps to 2 GHz, so allow hand entry up to 2 GHz
        // but keep the "Full range" preset at the rated 1.5 GHz.
        maxPoints, minHz: MIN_HZ, maxHz: 2e9, sweepMaxHz: 1.5e9,
      };
      return this.info;
    });
  }

  /** IF bandwidth range: the reply is `<divisor-1> (<Hz>Hz)`, so max = Hz × (index + 1). */
  private async queryBandwidth() {
    try {
      const bw = (await this.cmd("bandwidth", 3000)).join(" ").trim();
      const m = bw.match(/bandwidth\s+(\d+)\s*\(\s*(\d+)\s*Hz/i);
      if (m) {
        const index = parseInt(m[1], 10), hz = parseInt(m[2], 10);
        this.maxBandwidth = hz * (index + 1);
        this.ifbw = hz;
      }
    } catch { /* older firmware has no bandwidth command */ }
  }
  /** Re-read the IF bandwidth, which can be changed on the device's own screen. */
  async readBandwidth(): Promise<number> {
    await this.exclusive(() => this.queryBandwidth());
    return this.ifbw;
  }

  /** Calibrations stored on the device, or null when its firmware can't tell. */
  storedCals(): Promise<HPlaces | null> {
    return this.exclusive(async () => parsePlaces(await this.cmd("xcal list", 10000)));
  }

  /** Send one calibration and have the device store it in place `id`, replacing what is there. */
  sendCal(cal: CalData, id: number, power: number, o: { signal?: AbortSignal; onProgress?: (p: number) => void } = {}): Promise<void> {
    const { rows, sum } = encodeCal(cal);
    return this.exclusive(async () => {
      const ask = async (c: string, timeout?: number) => {
        const reply = (await this.cmd(`xcal ${c}`, timeout)).join(" ");
        if (reply !== "ok") throw new Error(refusal(reply));
      };
      await ask(`begin ${cal.freqs[0]} ${cal.freqs[cal.freqs.length - 1]} ${power}`);
      for (const [i, row] of rows.entries()) {
        // Nothing is stored before "end", so stopping here leaves every place as it was.
        o.signal?.throwIfAborted();
        await ask(row);
        o.onProgress?.((i + 1) / rows.length);
      }
      o.signal?.throwIfAborted();
      await ask(`end ${id} ${sum}`, 15000);
    });
  }

  /** Screen size, or null for a build whose screen layout is not known. */
  get screenSize(): { width: number; height: number } | null {
    if (this.info?.model === "NanoVNA-H4") return { width: 480, height: 320 };
    return this.info?.model === "NanoVNA-H" ? { width: 320, height: 240 } : null;
  }

  /** Send "refresh off" and discard whatever the device was still drawing. */
  private async stopRefresh() {
    await this.sendLine("\rrefresh off");
    const end = Date.now() + 2000;
    do { this.link.flush(); await this.link.waitForData(200); } while (this.link.pending && !this.link.closed && Date.now() < end);
    this.link.flush();
  }

  /**
   * Mirror the device's screen until `signal` aborts. The device keeps sweeping by itself meanwhile, and
   * every other command waits. `onUpdate` gets the same pixel buffer each time (canvas RGBA order).
   */
  liveScreen(onUpdate: (px: Uint32Array) => void, signal: AbortSignal): Promise<void> {
    return this.exclusive(async () => {
      const size = this.screenSize;
      if (!size) throw new Error("The live screen is not available on this device.");
      if (signal.aborted) return;
      await this.stopRefresh();
      await this.cmd("resume", 3000);
      this.link.flush();
      await this.sendLine("capture");
      await this.readUntil("\n", 4000); // discard the echoed command line
      const px = decodeFrame(await this.link.read(size.width * size.height * 2, 15000));
      onUpdate(px);
      const stream = new ScreenStream(size.width, size.height, px);
      this.live = true;
      try {
        await this.sendLine("refresh on");
        while (!signal.aborted) {
          await this.link.waitForData(100);
          if (this.link.closed) throw new Error("The device was disconnected.");
          if (this.link.pending && stream.push(this.link.readAvailable())) onUpdate(px);
        }
      } finally {
        this.live = false;
        if (!this.link.closed) await this.stopRefresh();
      }
    });
  }
  private live = false;
  /** Press (or drag) and release on the device's screen. Only while the live screen is on. */
  async touch(x: number, y: number) { if (this.live) await this.sendLine(`touch ${x} ${y}`); }
  async release(x: number, y: number) { if (this.live) await this.sendLine(`release ${x} ${y}`); }

  // ---- The nanoVNA-H family has no equivalent for these LiteVNA registers: no-ops.
  async setAverage(_n: number) {}
  /** IF bandwidth in Hz: map it to the firmware's GUI choice and send its divisor index. */
  async setBandwidth(hz: number) {
    const choices = ifbwChoices(this.maxBandwidth);
    let index: number | null = null;
    if (choices.length) {
      const best = choices.reduce((a, b) => (Math.abs(b.hz - hz) < Math.abs(a.hz - hz) ? b : a));
      index = best.index;
    }
    await this.exclusive(async () => {
      // One argument is the divisor index. Without a known range, the two-argument form makes the
      // firmware convert Hz (`bandwidth <Hz> <anything>`), which older firmware simply ignores.
      await this.cmd(index != null ? `bandwidth ${index}` : `bandwidth ${Math.round(hz)} 1`, 3000);
      this.ifbw = choices.find((c) => c.index === index)?.hz ?? 0;
    });
  }
  /** Set the Si5351A output level: 0–3 fixed, or 255 for auto. */
  async setPower(p: { lf?: number; hf?: number }) {
    const n = p.hf ?? p.lf;
    if (n == null) return;
    await this.exclusive(async () => {
      const v = n === 255 ? 255 : Math.max(0, Math.min(3, Math.round(n)));
      await this.cmd(`power ${v}`, 3000);
    });
  }
  async setChannels(_mode: number) {}
  async setDataMode(mode: number) { this.deviceCal = mode === DATA_MODE.DEVICE_CAL; }
  /** Stop the device's own continuous sweep so the host drives it. */
  async pause() {
    await this.exclusive(async () => { await this.cmd("pause", 3000); });
  }
  /** Resume the device's own continuous sweep (when the host disconnects). */
  async resume() {
    await this.exclusive(async () => { await this.cmd("resume", 3000); });
  }
  async exitUsbMode() { await this.resume(); }
  async readSerial(): Promise<string> { throw new Error("Not supported by this device."); }

  /** Set the RTC via the `time <field> <value>` commands (DiSlord/hugen firmware). */
  async setTime(unixSeconds = Math.floor(Date.now() / 1000)) {
    const d = new Date(unixSeconds * 1000);
    const fields: [string, number][] = [
      ["y", d.getFullYear() % 100],
      ["m", d.getMonth() + 1],
      ["d", d.getDate()],
      ["h", d.getHours()],
      ["min", d.getMinutes()],
      ["sec", d.getSeconds()],
    ];
    await this.exclusive(async () => {
      for (const [k, v] of fields) await this.cmd(`time ${k} ${v}`, 3000);
    });
  }

  /**
   * Restart into update mode (the STM32's DFU bootloader), a different USB device. True once this one is gone;
   * false when it stayed, or when its firmware only restarted.
   */
  enterUpdateMode(): Promise<boolean> {
    return this.exclusive(async () => {
      this.link.flush();
      await this.sendLine("reset dfu");
      const end = Date.now() + 5000;
      while (!this.link.closed && Date.now() < end) await new Promise((r) => setTimeout(r, 50));
      return this.link.closed;
    });
  }

  /** Read the battery voltage in volts. */
  async readVbat(): Promise<number> {
    return this.exclusive(async () => {
      const text = (await this.cmd("vbat", 4000)).join(" ").trim();
      const m = text.match(/([\d.]+)\s*(mV|V)?/i);
      if (!m) throw new Error(`Unexpected vbat reply: "${text}"`);
      let v = parseFloat(m[1]);
      if ((m[2] ?? "").toLowerCase() === "mv" || (!m[2] && v > 100)) v /= 1000;
      return v;
    });
  }

  /** Capture the device screen (RGB565, big-endian) and return RGBA pixels. */
  async screenshot(timeout = 15000): Promise<{ width: number; height: number; rgba: Uint8ClampedArray }> {
    return this.exclusive(async () => {
      const width = this.info?.model === "NanoVNA-H4" ? 480 : 320;
      const height = this.info?.model === "NanoVNA-H4" ? 320 : 240;
      this.link.flush();
      await this.sendLine("capture");
      await this.readUntil("\n", 4000); // discard the echoed command line
      const raw = await this.link.read(width * height * 2, timeout);
      const rgba = new Uint8ClampedArray(width * height * 4);
      for (let i = 0; i < width * height; i++) {
        const v = (raw[i * 2] << 8) | raw[i * 2 + 1]; // RGB565 big-endian
        rgba[i * 4] = (((v >> 11) & 31) * 255) / 31;
        rgba[i * 4 + 1] = (((v >> 5) & 63) * 255) / 63;
        rgba[i * 4 + 2] = ((v & 31) * 255) / 31;
        rgba[i * 4 + 3] = 255;
      }
      return { width, height, rgba };
    });
  }

  /** One linear sweep. */
  private async sweepOnce(startHz: number, stopHz: number, points: number, o: SweepOptions): Promise<SweepPoint[]> {
    const n = Math.max(2, Math.min(this.info?.maxPoints ?? 101, Math.round(points)));
    const start = Math.round(startHz), stop = Math.round(stopHz);
    let freqs: number[], s11: Complex[], s21: Complex[];

    if (this.method === "scan_mask") {
      freqs = (await this.cmd(`scan ${start} ${stop} ${n} 0b001`, this.scanTimeout(n))).map((l) => parseInt(l, 10));
      // 0b110 = S11+S21; 0b1000 = SCAN_MASK_NO_CALIBRATION (return raw so we apply our own cal).
      const dataMask = this.deviceCal ? 0b110 : 0b1110;
      const lines = await this.cmd(`scan ${start} ${stop} ${n} 0b${dataMask.toString(2)}`, this.scanTimeout(n));
      s11 = []; s21 = [];
      for (const l of lines) {
        const p = l.split(/\s+/);
        s11.push([parseFloat(p[0]) || 0, parseFloat(p[1]) || 0]);
        s21.push([parseFloat(p[2]) || 0, parseFloat(p[3]) || 0]);
      }
    } else {
      await this.cmd(`${this.method} ${start} ${stop} ${n}`, 60000); // "sweep" or "scan"
      freqs = (await this.cmd("frequencies", 15000)).map((l) => Math.round(parseFloat(l.split(/\s+/)[0])));
      s11 = await this.readPairs("data 0");
      s21 = await this.readPairs("data 1");
    }

    const m = Math.min(freqs.length, s11.length, s21.length);
    const out: SweepPoint[] = [];
    for (let i = 0; i < m; i++) {
      const f = freqs[i] ?? Math.round(start + (i * (stop - start)) / Math.max(1, m - 1));
      out.push({ f, s11: s11[i] ?? [0, 0], s21: s21[i] ?? [0, 0] });
    }
    // The text protocol has no 32-byte FIFO records; count the points it handed us instead.
    this.stats.records += out.length;
    o.onProgress?.(1);
    return out;
  }

  /**
   * One uncorrected sweep for calibration: no device calibration, electrical delay or S21 offset.
   * Reflection standards only need S11, which halves the time.
   */
  scanRaw(startHz: number, stopHz: number, points: number, withS21: boolean): Promise<SweepPoint[]> {
    return this.exclusive(async () => {
      if (this.method !== "scan_mask") throw new Error("This firmware cannot return uncorrected readings.");
      const mask = 0b111000 | 0b011 | (withS21 ? 0b100 : 0);
      const lines = await this.cmd(`scan ${startHz} ${stopHz} ${points} 0b${mask.toString(2)}`, this.scanTimeout(points));
      return lines.map((l) => {
        const v = l.split(/\s+/).map(Number);
        if (v.length !== (withS21 ? 5 : 3)) throw new Error(`Unexpected scan reply: "${l}"`);
        return { f: v[0], s11: [v[1], v[2]], s21: withS21 ? [v[3], v[4]] : [0, 0] };
      });
    });
  }

  sweepSegments(segments: { start: number; stop: number; points: number }[], o: SweepOptions = {}, _maxPerSegment = 1024): Promise<SweepPoint[]> {
    return this.exclusive(async () => {
      const t0 = performance.now();
      const out: SweepPoint[] = [];
      let done = 0;
      const total = segments.reduce((a, s) => a + s.points, 0);
      for (const s of segments) {
        const seg = await this.sweepOnce(s.start, s.stop, s.points, { ...o, onProgress: (p) => o.onProgress?.((done + p * s.points) / total) });
        out.push(...seg);
        done += s.points;
      }
      this.stats.sweeps++;
      this.stats.lastSweepMs = performance.now() - t0;
      return out;
    });
  }

  sweep(startHz: number, stopHz: number, points: number, o: SweepOptions = {}): Promise<SweepPoint[]> {
    return this.sweepSegments([{ start: startHz, stop: stopHz, points }], o);
  }
}
