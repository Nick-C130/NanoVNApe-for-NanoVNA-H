// STM32 DFU (DfuSe) firmware flashing over WebUSB, ported from DiSlord's WebUSB DFU Flasher.
// The nanoVNA-H / nanoVNA-H4 enter their STM32 system bootloader, which enumerates as a
// DFU-class USB device (VID 0x0483) — a completely separate device from the CDC serial one.
import { H_CODE_SIZE, H_FLASH_SIZE, H_PAGE, padToPages, samePage, startWhole, updateModeReachable, writeOrder } from "./hfirmware";
import { steadySleep } from "./steadyTimer";

export interface DfuBlock { address: number; data: Uint8Array }
export interface DfuTarget { altSetting: number; name: string; blocks: DfuBlock[] }
export interface FirmwareImage {
  format: "bin" | "dfu";
  fileName: string;
  fileSize: number;
  totalBytes: number;
  vid: number;
  pid: number;
  targets: DfuTarget[];
}

export interface DfuSession {
  device: USBDevice;
  dfuInterface: number;
  dfuAttributes: number;
  dfuTransferSize: number;
  dfuVersion: number;
  segments: { alt: number; regions: Region[] }[];
  /** Longest wait the bootloader asked for, in ms. */
  longestWait: number;
}

const DFU_DNLOAD = 1, DFU_UPLOAD = 2, DFU_GETSTATUS = 3,
  DFU_CLRSTATUS = 4, DFU_ABORT = 6;

const CMD_SET_ADDRESS = 0x21;
const CMD_ERASE_PAGE = 0x41;
const FLASH_ADDR = 0x08000000; // nanoVNA-H / H4 application base

/** True if the device is an STM32 system bootloader (DFU) device, not a CDC serial port. */
export function isDfuDevice(dev: USBDevice): boolean {
  return dev.vendorId === 0x0483 && dev.productId === 0xdf11;
}

// An update must not stall because the user looks at another tab.
const sleep = steadySleep;

const DFU_STATE = { appIdle: 0, dfuIdle: 2, dnloadSync: 3, dnbusy: 4, dnloadIdle: 5, manifestSync: 6, manifest: 7, manifestWaitReset: 8, dfuError: 10 } as const;

/** ST DFU status codes (bStatus in GETSTATUS). */
function statusText(status: number): string {
  const names = ["OK", "target not supported", "file wrong", "cannot write", "cannot erase", "erase check failed", "cannot program", "verify failed", "address out of range", "not done", "firmware corrupt", "vendor error", "unexpected USB reset", "unexpected power-on reset", "unknown error", "unexpected request"];
  return names[status] ?? "unknown error";
}

/* ---------------------------------------------------------------- USB helpers */

/** WebUSB transfers have no timeout of their own: a wedged bootloader would leave the page waiting for good. */
async function answered<T extends { status?: USBTransferStatus }>(transfer: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const r = await Promise.race([transfer, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("The bootloader stopped answering.")), 8000); })]);
    // A refused request (stall) resolves normally; only `status` tells.
    if (r.status !== "ok") throw new Error(`The bootloader refused a request (${r.status}).`);
    return r;
  } catch (e) { transfer.catch(() => undefined); throw e; } finally { clearTimeout(timer); }
}
async function ctrlIn(dev: USBDevice, setup: USBControlTransferParameters, length: number): Promise<Uint8Array> {
  const r = await answered(dev.controlTransferIn(setup, length));
  if (!r.data) return new Uint8Array(0);
  return new Uint8Array(r.data.buffer, r.data.byteOffset, r.data.byteLength);
}
async function ctrlOut(dev: USBDevice, setup: USBControlTransferParameters, data?: Uint8Array) {
  await answered(dev.controlTransferOut(setup, data as BufferSource));
}

function getU16(d: Uint8Array, o: number) { return d[o] | (d[o + 1] << 8); }
function getU32(d: Uint8Array, o: number) { return (d[o] | (d[o + 1] << 8) | (d[o + 2] << 16) | (d[o + 3] << 24)) >>> 0; }

async function dfuGetString(dev: USBDevice, idx: number): Promise<string> {
  if (idx === 0) return "";
  const buf = await ctrlIn(dev, { requestType: "standard", recipient: "device", request: 0x06, value: (0x03 << 8) | idx, index: 0 }, 2048);
  return new TextDecoder("utf-16le").decode(buf.subarray(2, buf[0]));
}

/* ---------------------------------------------------------------- DFU requests */

async function dfuGetStatus(s: DfuSession) {
  const d = await ctrlIn(s.device, { requestType: "class", recipient: "interface", request: DFU_GETSTATUS, value: 0, index: s.dfuInterface }, 6);
  return { bStatus: d[0], bwPollTimeout: d[1] | (d[2] << 8) | (d[3] << 16), bState: d[4], iString: d[5] };
}
async function dfuClearStatus(s: DfuSession) {
  await ctrlOut(s.device, { requestType: "class", recipient: "interface", request: DFU_CLRSTATUS, value: 0, index: s.dfuInterface });
}
async function dfuDownload(s: DfuSession, blockNum: number, data: Uint8Array) {
  await ctrlOut(s.device, { requestType: "class", recipient: "interface", request: DFU_DNLOAD, value: blockNum, index: s.dfuInterface }, data);
}
async function dfuUpload(s: DfuSession, blockNum: number, length: number): Promise<Uint8Array> {
  return ctrlIn(s.device, { requestType: "class", recipient: "interface", request: DFU_UPLOAD, value: blockNum, index: s.dfuInterface }, length);
}
async function dfuAbort(s: DfuSession) {
  await ctrlOut(s.device, { requestType: "class", recipient: "interface", request: DFU_ABORT, value: 0, index: s.dfuInterface });
}

/* ---------------------------------------------------------------- state machine */

/** How long to go on asking, on top of the longest wait the bootloader asked for. */
const PATIENCE_MS = 15000;
/** Never give up on fewer answers than this: a browser can hold a page's timers back for a long time. */
const MIN_ANSWERS = 10;

/** While the bootloader is busy, wait the full time it asks for before asking again, as dfu-util does. A stalled
 * status request is retried a few times, and a limit still stops an endless loop on a wedged device. */
async function waitForState(s: DfuSession, targetStates: number[]) {
  const t0 = Date.now();
  let failures = 0, answers = 0, asked = 0;
  for (;;) {
    let st;
    try {
      st = await dfuGetStatus(s);
      failures = 0;
      answers++;
    } catch {
      // A rebooted or unplugged device never answers again: fail fast instead of polling for ~15 s.
      if (++failures >= 3) throw new Error("The DFU device stopped responding (it probably rebooted).");
      await sleep(20);
      continue;
    }
    if (st.bStatus !== 0) {
      // The operation just asked for failed. Clear the error for the next attempt, but report it.
      if (st.bState === DFU_STATE.dfuError) { try { await dfuClearStatus(s); } catch { /* ignore */ } }
      throw new Error(`Bootloader: ${statusText(st.bStatus)}.`);
    }
    if (targetStates.includes(st.bState)) return st;
    const took = Date.now() - t0;
    if (took > PATIENCE_MS + asked && answers >= MIN_ANSWERS) {
      throw new Error(`The bootloader did not finish (state ${st.bState}, ${answers} answers in ${Math.round(took / 1000)} s, last asked to wait ${st.bwPollTimeout} ms).`);
    }
    const wait = st.bState === DFU_STATE.dnbusy ? Math.min(Math.max(st.bwPollTimeout, 1), 30000) : 2;
    s.longestWait = Math.max(s.longestWait, st.bwPollTimeout);
    asked = Math.max(asked, wait);
    await sleep(wait);
  }
}
const waitForUploadIdle = (s: DfuSession) => waitForState(s, [DFU_STATE.dfuIdle, 9]);
async function waitForBusy(s: DfuSession) {
  return waitForState(s, [DFU_STATE.dfuIdle, DFU_STATE.dnloadIdle, 9]);
}
/** Wait until the bootloader is idle: clear an error and abort leftover states, but never ABORT an
 * erase or write that is still in progress — on the STM32F072 that wedges the bootloader in
 * dfuDNBUSY until a power cycle. Wait for it instead. */
async function resetToIdle(s: DfuSession) {
  const deadline = Date.now() + 10000;
  let failures = 0, aborted = false, answers = 0;
  for (;;) {
    if (Date.now() > deadline && answers >= MIN_ANSWERS) throw new Error("The bootloader does not return to idle (unplug and re-plug it if the update does not finish).");
    let st;
    try { st = await dfuGetStatus(s); failures = 0; answers++; }
    catch (e) {
      if (++failures >= 3) throw e;
      await sleep(20);
      continue;
    }
    if (st.bStatus !== 0) {
      if (st.bState === DFU_STATE.dfuError) { try { await dfuClearStatus(s); } catch { /* ignore */ } continue; }
      throw new Error(`Bootloader: ${statusText(st.bStatus)}.`);
    }
    if (st.bState === DFU_STATE.dfuIdle) {
      if (aborted && st.bwPollTimeout > 0) await sleep(Math.min(st.bwPollTimeout, 1000));
      return;
    }
    if (st.bState === DFU_STATE.dnbusy || st.bState === DFU_STATE.dnloadSync
      || st.bState === DFU_STATE.manifest || st.bState === DFU_STATE.manifestSync || st.bState === DFU_STATE.manifestWaitReset) {
      // An operation from before is still finishing: wait for it instead of aborting.
      await sleep(2);
      continue;
    }
    if (!aborted) { try { await dfuAbort(s); } catch { /* ignore */ } aborted = true; }
    await sleep(2);
  }
}

/* ---------------------------------------------------------------- DfuSe commands */

async function dfuseCommand(s: DfuSession, cmd: number, address: number) {
  const a = new Uint8Array(5);
  a[0] = cmd;
  a[1] = address & 0xff;
  a[2] = (address >> 8) & 0xff;
  a[3] = (address >> 16) & 0xff;
  a[4] = (address >> 24) & 0xff;
  await dfuDownload(s, 0, a);
  await waitForBusy(s);
}
async function dfuseSetAddress(s: DfuSession, address: number) {
  await dfuseCommand(s, CMD_SET_ADDRESS, address);
}
async function dfuseErasePage(s: DfuSession, address: number) {
  await dfuseCommand(s, CMD_ERASE_PAGE, address);
}

/* ---------------------------------------------------------------- memory map */

interface Region { start: number; end: number; sectorSize: number; erasable: boolean; writable: boolean }

function parseMemorySegment(name: string, altSetting: number): { alt: number; regions: Region[] } | null {
  if (!name || !name.startsWith("@")) return null;
  const parts = name.split("/").filter((p) => p.trim() !== "");
  if (parts.length < 3) return null;
  const regions: Region[] = [];
  for (let i = 1; i < parts.length - 1; i += 2) {
    let address = parseInt(parts[i], 16);
    if (isNaN(address)) continue;
    for (const sec of parts[i + 1].split(",").map((x) => x.trim())) {
      const m = sec.match(/^(\d+)\s*\*\s*(\d+)\s*([KM]?)\s*([a-g])$/i);
      if (!m) continue;
      const count = +m[1], type = m[4].toLowerCase();
      let size = +m[2];
      if (m[3].toUpperCase() === "K") size *= 1024;
      else if (m[3].toUpperCase() === "M") size *= 1048576;
      regions.push({ start: address, end: address + count * size - 1, sectorSize: size, writable: "defg".includes(type), erasable: "bcfg".includes(type) });
      address += count * size;
    }
  }
  return { alt: altSetting, regions };
}

/* ---------------------------------------------------------------- connect */

export async function connectDfu(): Promise<DfuSession> {
  if (!("usb" in navigator)) throw new Error("WebUSB isn't available in this browser.");
  return openDfu(await navigator.usb.requestDevice({ filters: [{ vendorId: 0x0483 }, { vendorId: 0x2e3c }] }));
}

export async function openDfu(device: USBDevice): Promise<DfuSession> {
  try {
    await device.open();
  } catch (e) {
    throw new Error(`Access denied opening the DFU device (${e instanceof Error ? e.message : String(e)}). The STTub30 driver blocks WebUSB — replace it with WinUSB (e.g. Zadig) so Chrome can access it.`);
  }
  if (device.configuration === null) await device.selectConfiguration(1);

  let dfuInterface = -1, dfuAttributes = 0, dfuTransferSize = 2048, dfuVersion = 0;
  const segments: { alt: number; regions: Region[] }[] = [];

  const cfg = await ctrlIn(device, { requestType: "standard", recipient: "device", request: 0x06, value: 0x0200, index: 0 }, 512);
  for (let i = 0; i < cfg.length && cfg[i] > 0; i += cfg[i]) {
    const dt = cfg[i + 1];
    if (dt === 0x04) { // interface descriptor
      const ifaceNum = cfg[i + 2], altSetting = cfg[i + 3], ifaceClass = cfg[i + 5], sub = cfg[i + 6], proto = cfg[i + 7];
      if (ifaceClass === 0xfe && sub === 0x01 && proto === 0x02) {
        if (dfuInterface === -1) dfuInterface = ifaceNum;
        if (ifaceNum === dfuInterface) {
          const seg = parseMemorySegment(await dfuGetString(device, cfg[i + 8]), altSetting);
          if (seg) segments.push(seg);
        }
      }
    } else if (dt === 0x21) { // DFU functional descriptor
      dfuAttributes = cfg[i + 2];
      dfuTransferSize = cfg[i + 5] | (cfg[i + 6] << 8);
      dfuVersion = cfg[i + 7] | (cfg[i + 8] << 8);
    }
  }
  if (dfuInterface === -1) throw new Error("DFU interface not found on this device.");
  try {
    await device.claimInterface(dfuInterface);
  } catch {
    throw new Error("WebUSB couldn't claim the DFU interface. This device is using the STTub30 driver — replace it with WinUSB (e.g. Zadig) so Chrome can access it.");
  }
  const session: DfuSession = { device, dfuInterface, dfuAttributes, dfuTransferSize, dfuVersion, segments, longestWait: 0 };
  await resetToIdle(session);
  return session;
}

export async function disconnectDfu(s: DfuSession) {
  try { await s.device.close(); } catch { /* ignore */ }
}

/* ---------------------------------------------------------------- firmware files */

function crc32(data: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of data) {
    crc ^= byte;
    for (let b = 0; b < 8; b++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
  }
  return crc >>> 0;
}

export async function parseFirmware(file: File): Promise<FirmwareImage> {
  const ext = file.name.toLowerCase().split(".").pop() ?? "";
  if (ext !== "bin" && ext !== "dfu") throw new Error(`Unsupported file type ".${ext}" (use .bin or .dfu).`);
  const data = new Uint8Array(await file.arrayBuffer());
  const image: FirmwareImage = { format: ext as "bin" | "dfu", fileName: file.name, fileSize: data.byteLength, totalBytes: 0, vid: 0, pid: 0, targets: [] };

  if (ext === "bin") {
    image.targets.push({ altSetting: 0, name: "Binary", blocks: [{ address: FLASH_ADDR, data }] });
    image.totalBytes = data.byteLength;
    return image;
  }

  // DfuSe .dfu file
  const DFU_PREFIX = 11, TARGET_PREFIX = 274, ELEM_HEADER = 8, SUFFIX = 16;
  if (data.length < DFU_PREFIX + SUFFIX) throw new Error("DFU file too small.");
  if (String.fromCharCode(...data.subarray(0, 5)) !== "DfuSe") throw new Error("Invalid DFU signature.");
  const numTargets = data[10];
  if (getU32(data, 6) !== data.length - SUFFIX) throw new Error("DFU image size mismatch.");

  let off = DFU_PREFIX;
  for (let t = 0; t < numTargets; t++) {
    if (off + TARGET_PREFIX > data.length) throw new Error("DFU: unexpected end of file.");
    if (String.fromCharCode(...data.subarray(off, off + 6)) !== "Target") throw new Error("DFU: invalid target signature.");
    const altSetting = data[off + 6];
    const named = getU32(data, off + 7);
    let name = "";
    if (named) {
      const nb = data.subarray(off + 11, off + 266);
      const z = nb.indexOf(0);
      name = new TextDecoder("ascii").decode(z >= 0 ? nb.subarray(0, z) : nb);
    }
    const numBlocks = getU32(data, off + 270);
    off += TARGET_PREFIX;
    const target: DfuTarget = { altSetting, name, blocks: [] };
    for (let b = 0; b < numBlocks; b++) {
      if (off + ELEM_HEADER > data.length) throw new Error("DFU: unexpected end of block.");
      const addr = getU32(data, off), size = getU32(data, off + 4);
      off += ELEM_HEADER;
      if (off + size > data.length) throw new Error("DFU: block data exceeds buffer.");
      target.blocks.push({ address: addr, data: data.subarray(off, off + size) });
      off += size;
    }
    image.targets.push(target);
    image.totalBytes += target.blocks.reduce((a, b) => a + b.data.length, 0);
  }
  image.pid = getU16(data, off + 2);
  image.vid = getU16(data, off + 4);
  if (String.fromCharCode(...data.subarray(off + 8, off + 11)) !== "UFD") throw new Error("Invalid DFU suffix.");
  if (getU32(data, off + 12) !== crc32(data.subarray(0, data.length - 4))) throw new Error("DFU CRC mismatch.");
  return image;
}

/* ---------------------------------------------------------------- flash */

interface FlashOptions { erase: boolean; verify: boolean; reset: boolean }

export async function flashDfu(
  s: DfuSession,
  image: FirmwareImage,
  opts: FlashOptions,
  onProgress?: (done: number, total: number) => void,
): Promise<void> {
  const sectorInfo = (addr: number): Region => {
    for (const seg of s.segments)
      for (const r of seg.regions)
        if (addr >= r.start && addr <= r.end) return r;
    return { start: 0, end: 0, sectorSize: s.dfuTransferSize, erasable: false, writable: false };
  };

  const eraseDevice = async (target: DfuTarget) => {
    const sectors: number[] = [];
    for (const block of [...target.blocks].sort((a, b) => a.address - b.address)) {
      const end = block.address + block.data.length;
      for (let addr = block.address; addr < end; ) {
        const info = sectorInfo(addr);
        const sectorAddr = Math.floor(addr / info.sectorSize) * info.sectorSize;
        if (info.erasable && !sectors.includes(sectorAddr)) sectors.push(sectorAddr);
        addr = sectorAddr + info.sectorSize;
      }
    }
    for (const a of sectors) await dfuseErasePage(s, a);
  };

  const programDevice = async (target: DfuTarget, done: number, total: number) => {
    for (const block of target.blocks) {
      await dfuseSetAddress(s, block.address);
      const data = block.data;
      for (let offset = 0, blockNo = 0; offset < data.length; blockNo++) {
        const chunkSize = Math.min(s.dfuTransferSize, data.length - offset);
        await dfuDownload(s, blockNo + 2, data.subarray(offset, offset + chunkSize));
        offset += chunkSize;
        await waitForBusy(s);
        onProgress?.(done + offset, total);
      }
      done += data.length;
    }
  };

  const verifyDevice = async (target: DfuTarget, done: number, total: number) => {
    if (!(s.dfuAttributes & 0x02)) return; // upload unsupported
    for (const block of target.blocks) {
      await dfuseSetAddress(s, block.address);
      await resetToIdle(s); // setting the address leaves dfuDNLOAD-IDLE, where UPLOAD is refused
      const data = block.data;
      const read = new Uint8Array(data.length);
      for (let blockNo = 0, offset = 0; offset < data.length; blockNo++) {
        const chunkSize = Math.min(s.dfuTransferSize, data.length - offset);
        await waitForUploadIdle(s);
        const chunk = await dfuUpload(s, blockNo + 2, chunkSize);
        if (chunk.length === 0) break;
        read.set(chunk.subarray(0, Math.min(chunk.length, data.length - offset)), offset);
        offset += chunk.length;
        onProgress?.(done + offset, total);
      }
      for (let i = 0; i < data.length; i++) if (data[i] !== read[i]) throw new Error(`Verify mismatch at 0x${(block.address + i).toString(16)}.`);
      done += data.length;
    }
  };

  const reset = async () => {
    await resetToIdle(s);
    // A zero-length DNLOAD tells the bootloader to leave DFU mode. The manifest phase that
    // follows only runs while the host polls DFU_GETSTATUS, and the device resets somewhere
    // during that poll — so a disconnect is the success case, not a failure.
    await dfuDownload(s, 0, new Uint8Array(0));
    const deadline = Date.now() + 10000;
    for (;;) {
      try {
        const st = await dfuGetStatus(s);
        if (st.bStatus !== 0) await dfuClearStatus(s);
      } catch {
        return; // the device is gone: it rebooted into the application
      }
      if (Date.now() > deadline) return; // still in DFU, but the firmware was written
      await sleep(50);
    }
  };

  const total = image.totalBytes;
  let done = 0;
  for (const target of image.targets) {
    const summ = target.blocks.reduce((a, b) => a + b.data.length, 0);
    if (!summ) continue;
    await s.device.selectAlternateInterface(s.dfuInterface, target.altSetting);
    await resetToIdle(s);
    if (opts.erase) await eraseDevice(target);
    await programDevice(target, done, total);
    if (opts.verify) await verifyDevice(target, done, total);
    done += summ;
  }
  if (opts.reset) await reset();
}

/* ---------------------------------------------------------------- NanoVNA-H update */

/** Why an update stopped, and what that means for the H. */
export class UpdateError extends Error {
  /** Something on the H was changed. */
  readonly wrote: boolean;
  /** Update mode can still be reached with the jog switch after switching off. */
  readonly jogWorks: boolean;
  constructor(message: string, wrote: boolean, jogWorks: boolean) {
    super(message); this.name = "UpdateError"; this.wrote = wrote; this.jogWorks = jogWorks;
  }
}

/** Refuse anything whose flash isn't laid out as on the NanoVNA-H (the H4's bootloader has the same USB id). */
function requireH(s: DfuSession) {
  const flash = s.segments.find((x) => x.alt === 0)?.regions ?? [];
  const r = flash[0];
  if (flash.length !== 1 || r.start !== FLASH_ADDR || r.end !== FLASH_ADDR + H_FLASH_SIZE - 1 || r.sectorSize !== H_PAGE || !r.erasable || !r.writable) {
    throw new Error("This is not a NanoVNA-H: its memory is laid out differently.");
  }
  if (s.dfuTransferSize < H_PAGE || (s.dfuAttributes & 3) !== 3) throw new Error("This bootloader can't be read back, so an update can't be checked.");
}

async function readFlash(s: DfuSession, offset: number, length: number, onProgress?: (p: number) => void): Promise<Uint8Array> {
  const out = new Uint8Array(length);
  await dfuseSetAddress(s, FLASH_ADDR + offset);
  await resetToIdle(s);
  for (let at = 0, block = 2; at < length; block++) {
    const n = Math.min(H_PAGE, length - at);
    const chunk = await dfuUpload(s, block, n);
    if (chunk.length !== n) throw new Error("The bootloader sent less than was asked for.");
    out.set(chunk, at);
    at += n;
    onProgress?.(at / length);
  }
  await resetToIdle(s);
  return out;
}

export type UpdateStage = "backup" | "write" | "check";

/** Close and open the device again. On the real H this freed a bootloader that no longer finished an operation. */
async function reopen(s: DfuSession): Promise<DfuSession> {
  await disconnectDfu(s);
  const next = await openDfu(s.device);
  requireH(next);
  await next.device.selectAlternateInterface(next.dfuInterface, 0);
  await resetToIdle(next);
  next.longestWait = s.longestWait;
  return next;
}

async function writePage(s: DfuSession, page: number, data: Uint8Array) {
  const at = page * H_PAGE;
  if (at + H_PAGE > H_CODE_SIZE) throw new Error("The firmware reaches into the calibrations.");
  await dfuseErasePage(s, FLASH_ADDR + at);
  await dfuseSetAddress(s, FLASH_ADDR + at);
  await dfuDownload(s, 2, data);
  await waitForBusy(s);
}

/** Times to reconnect and carry on by itself before asking the user. */
const RETRIES = 4;

interface Hooks { onRetry?: (attempt: number, reason: string) => void; retryDelayMs?: number }

/**
 * Update a NanoVNA-H: read everything, write only the pages that differ, read them back, and compare the
 * calibrations and settings with the first reading. When a step fails, reconnect, read again and carry on with what
 * is still missing. The bootloader is left idle: the H has to be switched off and on, because on the real one the
 * "leave" request gets stuck in dfuMANIFEST.
 */
export async function updateH(
  s: DfuSession, image: Uint8Array,
  o: Hooks & { onBackup: (flash: Uint8Array) => void | Promise<void>; onProgress?: (stage: UpdateStage, p: number) => void },
): Promise<{ written: number; savedKept: boolean; retries: number; longestWait: number }> {
  let wrote = false, jogWorks = true, retries = 0;
  /** Run `work`; when it fails, reconnect and run it again. */
  const persist = async <T>(work: (again: boolean) => Promise<T>): Promise<T> => {
    for (let again = false; ; again = true) {
      try {
        if (again) s = await reopen(s);
        return await work(again);
      } catch (e) {
        if (retries === RETRIES) throw e;
        retries++;
        o.onRetry?.(retries, e instanceof Error ? e.message : String(e));
        await sleep((o.retryDelayMs ?? 1000) * retries);
      }
    }
  };
  try {
    requireH(s);
    if (!updateModeReachable(image)) throw new Error("This firmware has no way back to update mode, so it is not written.");
    const before = await persist(async () => {
      await s.device.selectAlternateInterface(s.dfuInterface, 0);
      await resetToIdle(s);
      return readFlash(s, 0, H_FLASH_SIZE, (p) => o.onProgress?.("backup", p));
    });
    jogWorks = updateModeReachable(before);
    await o.onBackup(before);

    const next = padToPages(image);
    const written = new Set<number>();
    const total = Math.max(1, writeOrder(before, next).first.length + writeOrder(before, next).last.length);
    /** Write pages in order, read them back, and write any that differ again. */
    const writeChecked = async (pages: number[]) => {
      for (let attempt = 0; pages.length; attempt++) {
        if (attempt === 3) throw new Error("What was written does not read back correctly.");
        for (const p of pages) {
          wrote = true;
          await writePage(s, p, next.subarray(p * H_PAGE, (p + 1) * H_PAGE));
          written.add(p);
          o.onProgress?.("write", Math.min(1, written.size / total));
        }
        await resetToIdle(s);
        const now = await readFlash(s, 0, next.length);
        pages = pages.filter((p) => !samePage(now, next, p));
      }
    };
    return await persist(async (again) => {
      let now = before;
      if (again) {
        now = await readFlash(s, 0, H_FLASH_SIZE);
        jogWorks = startWhole(now, before) || startWhole(now, next);
      }
      const { first, last } = writeOrder(before, next, now);
      await writeChecked(first);
      if (last.length) { jogWorks = false; await writeChecked(last); }

      o.onProgress?.("check", 0);
      await resetToIdle(s);
      const after = await readFlash(s, 0, H_FLASH_SIZE, (p) => o.onProgress?.("check", p));
      for (let p = 0; p * H_PAGE < next.length; p++) if (!samePage(after, next, p)) throw new Error("What was written does not read back correctly.");
      let savedKept = true;
      for (let i = H_CODE_SIZE; i < H_FLASH_SIZE; i++) if (after[i] !== before[i]) { savedKept = false; break; }
      return { written: written.size, savedKept, retries, longestWait: s.longestWait };
    });
  } catch (e) {
    throw new UpdateError(e instanceof Error ? e.message : String(e), wrote, jogWorks);
  }
}

/** The last page before the calibrations. No build reaches it, so it can be written without any risk to the H. */
const SPARE_PAGE = H_CODE_SIZE / H_PAGE - 1;

/**
 * Erase, write and read back the one unused page `cycles` times, about as many writes as an update, and leave it
 * blank again. Tries the real write path without touching the firmware or the calibrations.
 */
export async function testWriting(
  s: DfuSession, cycles: number, o: Hooks & { onProgress?: (p: number) => void } = {},
): Promise<{ retries: number; longestWait: number }> {
  requireH(s);
  await s.device.selectAlternateInterface(s.dfuInterface, 0);
  await resetToIdle(s);
  const blank = new Uint8Array(H_PAGE).fill(0xff);
  const was = await readFlash(s, SPARE_PAGE * H_PAGE, H_PAGE);
  // Left over from a test that was cut off, or blank. Anything else may be in use.
  if (!was.every((b) => b === 0xff || b === 0x5a || b === 0xa5)) throw new Error("The page for the test is not empty, so the test was not run.");
  let retries = 0;
  for (let i = 0; i <= cycles; ) {
    const data = i === cycles ? blank : new Uint8Array(H_PAGE).fill(i & 1 ? 0x5a : 0xa5);
    try {
      await writePage(s, SPARE_PAGE, data);
      await resetToIdle(s);
      if (!samePage(await readFlash(s, SPARE_PAGE * H_PAGE, H_PAGE), data, 0)) throw new Error("What was written does not read back correctly.");
      i++;
      o.onProgress?.(i / (cycles + 1));
    } catch (e) {
      if (retries === RETRIES) throw e;
      retries++;
      o.onRetry?.(retries, e instanceof Error ? e.message : String(e));
      await sleep((o.retryDelayMs ?? 1000) * retries);
      s = await reopen(s);
    }
  }
  return { retries, longestWait: s.longestWait };
}
