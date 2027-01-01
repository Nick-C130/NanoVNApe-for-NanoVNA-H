// NanoVNApe builds for the NanoVNA-H: the list in the fork, checks on a build, and a safe order to write it in.

export const H_PAGE = 2048;
export const H_FLASH_SIZE = 0x20000;
/** Firmware only. Calibrations and settings follow, up to H_FLASH_SIZE. */
export const H_CODE_SIZE = 0x18000;
const BASE = 0x08000000;

export interface Build { version: string; file: string; size: number; sha256: string; date: string; test: boolean; notes: string }
export interface Withdrawn { version: string; sha256: string; reason: string }
export interface BuildList { builds: Build[]; withdrawn: Withdrawn[] }

const REPO = "https://raw.githubusercontent.com/Nick-C130/NanoVNApe-for-NanoVNA-H/main/";

/** Always offered, and shipped with the app so that it works without the internet. */
export const FALLBACK: Build = {
  version: "0.1.3", file: "V0.1.3/NanoVNApe for NanoVNA H V0.1.3.bin", size: 95120,
  sha256: "ef2f16385f3bd25e010b6e54f579c058143528052b0201587f39dd7536904ac2", date: "2026-12-30", test: false,
  notes: "The last release. Can lock up after many quick scans over USB.",
};
export const FALLBACK_URL = "firmware/NanoVNApe-H-V0.1.3.bin";

/** Known bad, whatever the list says. */
export const WITHDRAWN: Withdrawn[] = [
  { version: "0.1.3-sd1", sha256: "4ab3f6cd1965efd00c252f79fc34cb891299ec9d3fed99f6b9ca2a68e13132e5", reason: "Does not start on a real H (black screen)." },
  { version: "0.1.3-sd2", sha256: "a20e8295f1708e60018dfdfb26272b80532dbab62c2428a45b8648010316bcf4", reason: "Has the same start-up fault as sd1." },
];

export async function sha256(data: Uint8Array): Promise<string> {
  const d = new Uint8Array(await crypto.subtle.digest("SHA-256", data as BufferSource));
  return Array.from(d, (b) => b.toString(16).padStart(2, "0")).join("");
}

/** Read the list, dropping entries that are incomplete, too large or withdrawn. V0.1.3 is always in it. */
export function parseBuildList(json: unknown): BuildList {
  const o = (json ?? {}) as { builds?: unknown; withdrawn?: unknown };
  if (!Array.isArray(o.builds)) throw new Error("The list of builds can't be read.");
  const str = (v: unknown) => (typeof v === "string" ? v : "");
  const listed = (Array.isArray(o.withdrawn) ? o.withdrawn : []).map((w) => ({ version: str(w?.version), sha256: str(w?.sha256).toLowerCase(), reason: str(w?.reason) }));
  const withdrawn = [...WITHDRAWN, ...listed.filter((w) => !WITHDRAWN.some((x) => x.sha256 === w.sha256))];
  const builds = o.builds.map((b): Build => ({
    version: str(b?.version), file: str(b?.file), size: Number(b?.size), sha256: str(b?.sha256).toLowerCase(),
    date: str(b?.date), test: b?.test !== false, notes: str(b?.notes),
  })).filter((b) => b.version && b.file.endsWith(".bin") && !b.file.includes("..") && !b.file.includes(":") && !b.file.startsWith("/")
    && b.size > 0 && b.size <= H_CODE_SIZE && /^[0-9a-f]{64}$/.test(b.sha256) && b.sha256 !== FALLBACK.sha256
    && !withdrawn.some((w) => w.sha256 === b.sha256 || w.version === b.version));
  return { builds: [...builds, FALLBACK], withdrawn };
}

/** The builds in the fork; without the internet, only V0.1.3. */
export async function loadBuilds(): Promise<BuildList> {
  const r = await fetch(`${REPO}firmware-builds.json`, { cache: "no-store" });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return parseBuildList(await r.json());
}

/** Get a build's file, and make sure it is exactly the listed one and is NanoVNApe for the NanoVNA-H. */
export async function fetchBuild(b: Build): Promise<Uint8Array> {
  const own = b.sha256 === FALLBACK.sha256;
  const r = await fetch(own ? FALLBACK_URL : REPO + b.file.split("/").map(encodeURIComponent).join("/"));
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  const data = new Uint8Array(await r.arrayBuffer());
  await checkBuild(b, data);
  return data;
}

export async function checkBuild(b: Build, data: Uint8Array): Promise<void> {
  if (data.length !== b.size || (await sha256(data)) !== b.sha256) throw new Error("The file doesn't match its checksum.");
  const text = new TextDecoder("latin1").decode(data);
  if (!text.includes(`NanoVNApe V${b.version} `) || !text.includes("Lcd:320x240")) throw new Error("The file isn't this build for the NanoVNA-H.");
  if (!updateModeReachable(data)) throw new Error("This firmware has no way back to update mode.");
}

/** Which listed or withdrawn build a full reading of the H's memory contains. */
export async function identifyFlash(flash: Uint8Array, list: BuildList): Promise<string | null> {
  for (const b of list.builds) if ((await sha256(flash.subarray(0, b.size))) === b.sha256) return b.version;
  const m = /NanoVNApe V(\S+) by/.exec(new TextDecoder("latin1").decode(flash.subarray(0, H_CODE_SIZE)));
  return m ? m[1] : null;
}

/* ---------------------------------------------------------------- write order */

const u16 = (d: Uint8Array, o: number) => d[o] | (d[o + 1] << 8);
const u32 = (d: Uint8Array, o: number) => (u16(d, o) | (u16(d, o + 2) << 16)) >>> 0;

/** Offsets of the first two functions the start-up code calls: __core_init and __early_init, which checks the jog switch. */
function startCalls(d: Uint8Array): number[] {
  if (d.length < 8) return [];
  const reset = (u32(d, 4) & ~1) - BASE;
  const calls: number[] = [];
  if (reset < 0 || reset + 64 > Math.min(d.length, H_CODE_SIZE)) return calls;
  for (let o = reset; o < reset + 64 && calls.length < 2; o += 2) {
    const a = u16(d, o), b = u16(d, o + 2);
    if ((a & 0xf800) !== 0xf000 || (b & 0xd000) !== 0xd000) continue; // Thumb BL
    const s = (a >> 10) & 1, i1 = 1 - (((b >> 13) & 1) ^ s), i2 = 1 - (((b >> 11) & 1) ^ s);
    let off = (s << 24) | (i1 << 23) | (i2 << 22) | ((a & 0x3ff) << 12) | ((b & 0x7ff) << 1);
    if (s) off -= 1 << 25;
    calls.push(o + 4 + off);
    o += 2;
  }
  return calls;
}

const EARLY_INIT_BYTES = 256;

/** True when the start-up code checks for update mode (its marker 0xDEADBEEF at 0x20003FF0) before anything else. */
export function updateModeReachable(d: Uint8Array): boolean {
  const at = startCalls(d)[1];
  if (at === undefined || at < 0 || at + EARLY_INIT_BYTES > Math.min(d.length, H_CODE_SIZE)) return false;
  const words = new Set<number>();
  for (let o = (at + 3) & ~3; o < at + EARLY_INIT_BYTES; o += 4) words.add(u32(d, o));
  return words.has(0xdeadbeef) && words.has(0x20003ff0);
}

/** Pages, other than page 0, that starting up into update mode runs through. */
function startPages(d: Uint8Array): Set<number> {
  const out = new Set<number>();
  if (!updateModeReachable(d)) return out;
  const [core, early] = startCalls(d);
  for (const [at, n] of [[(u32(d, 4) & ~1) - BASE, 64], [core, 32], [early, EARLY_INIT_BYTES]]) for (let p = at >> 11; p <= (at + n - 1) >> 11; p++) out.add(p);
  out.delete(0);
  return out;
}

export function padToPages(image: Uint8Array): Uint8Array {
  const out = new Uint8Array(Math.ceil(image.length / H_PAGE) * H_PAGE).fill(0xff);
  out.set(image);
  return out;
}

export function samePage(a: Uint8Array, b: Uint8Array, page: number): boolean {
  for (let i = page * H_PAGE; i < (page + 1) * H_PAGE; i++) if (a[i] !== b[i]) return false;
  return true;
}

/**
 * The pages to write, so that a cut-off update can still be repeated. Update mode is entered by the firmware's own
 * start-up code, so a half-written H could otherwise not get back into it. `first` leaves the old start-up code
 * whole, unless `now`, the present contents of a partly updated H, already has the rest; `last` begins with what old and new share, then page 0, which switches to the new start-up code.
 */
export function writeOrder(old: Uint8Array, next: Uint8Array, now = old): { first: number[]; last: number[] } {
  const was = startPages(old), will = startPages(next);
  const changed = Array.from({ length: next.length / H_PAGE }, (_, p) => p).filter((p) => !samePage(now, next, p));
  const kept = changed.filter((p) => p && was.has(p));
  return {
    first: changed.filter((p) => p && !was.has(p)),
    last: [...kept.filter((p) => will.has(p)), ...changed.filter((p) => p === 0), ...kept.filter((p) => !will.has(p))],
  };
}

/** True when everything `image` needs to start into update mode is present in `now`. */
export function startWhole(now: Uint8Array, image: Uint8Array): boolean {
  return updateModeReachable(image) && samePage(now, image, 0) && [...startPages(image)].every((p) => samePage(now, image, p));
}
