// Screen mirroring of the NanoVNA-H / H4 (the firmware's "remote desktop"). After `refresh on` every drawing step
// is also sent over USB, mixed with the shell's own text:
//   "bulk\r\n" x y w h (int16, little endian) + w*h pixels (RGB565, high byte first) + "ch> \r\n"
//   "fill\r\n" x y w h + one pixel + "ch> \r\n"

const HEADER = 14;
const TRAILER = [99, 104, 62, 32, 13, 10]; // "ch> \r\n"
const BULK = [98, 117, 108, 107, 13, 10];
const FILL = [102, 105, 108, 108, 13, 10];
/** Largest "bulk" the firmware sends is far below this; more means a damaged header. */
const MAX_PIXELS = 8192;

/** RGB565 → canvas RGBA as a little-endian word (0xAABBGGRR). */
export function rgb565(v: number): number {
  const r = v >> 11, g = (v >> 5) & 63, b = v & 31;
  return (0xff000000 | (((b << 3) | (b >> 2)) << 16) | (((g << 2) | (g >> 4)) << 8) | ((r << 3) | (r >> 2))) >>> 0;
}

/** Decode a full `capture` frame. */
export function decodeFrame(raw: Uint8Array): Uint32Array {
  const px = new Uint32Array(raw.length >> 1);
  for (let i = 0; i < px.length; i++) px[i] = rgb565((raw[i * 2] << 8) | raw[i * 2 + 1]);
  return px;
}

export class ScreenStream {
  private readonly width: number;
  private readonly height: number;
  private readonly px: Uint32Array;
  private buf = new Uint8Array(0);

  constructor(width: number, height: number, px: Uint32Array) { this.width = width; this.height = height; this.px = px; }

  /** Take received bytes and draw every complete packet. Returns true when something was drawn. */
  push(chunk: Uint8Array): boolean {
    const b = new Uint8Array(this.buf.length + chunk.length);
    b.set(this.buf);
    b.set(chunk, this.buf.length);
    let at = 0, drawn = false;
    // Anything that is not a packet is shell text (echoes, prompts): skip it.
    while (at < b.length) {
      const bulk = starts(b, at, BULK);
      if (!bulk && !starts(b, at, FILL)) { at++; continue; }
      if (b.length - at < HEADER) break;
      const i16 = (o: number) => ((b[at + o] | (b[at + o + 1] << 8)) << 16) >> 16;
      const x = i16(6), y = i16(8), w = i16(10), h = i16(12);
      if (x < 0 || y < 0 || w < 1 || h < 1 || x + w > this.width || y + h > this.height || (bulk && w * h > MAX_PIXELS)) { at += 6; continue; }
      const data = at + HEADER, end = data + (bulk ? w * h * 2 : 2);
      if (b.length < end + TRAILER.length) break;
      for (let r = 0; r < h; r++) {
        const o = (y + r) * this.width + x;
        if (bulk) for (let c = 0, s = data + r * w * 2; c < w; c++, s += 2) this.px[o + c] = rgb565((b[s] << 8) | b[s + 1]);
        else this.px.fill(rgb565((b[data] << 8) | b[data + 1]), o, o + w);
      }
      drawn = true;
      // An echoed command can land inside the pixels. The leftover is then skipped like any other text.
      at = starts(b, end, TRAILER) ? end + TRAILER.length : end;
    }
    this.buf = b.slice(at);
    return drawn;
  }
}

/** True when the bytes at `at` match `seq` as far as they go (the rest may still be on its way). */
function starts(b: Uint8Array, at: number, seq: number[]): boolean {
  for (let i = 0; i < seq.length && at + i < b.length; i++) if (b[at + i] !== seq[i]) return false;
  return true;
}
