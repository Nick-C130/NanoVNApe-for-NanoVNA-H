// A stand-in for the STM32F072's DFU bootloader, as a WebUSB device. It follows ST's AN3156 and what was seen on
// a real NanoVNA-H, including getting stuck when an operation is aborted. It is not a copy of the real thing.
import { H_FLASH_SIZE, H_PAGE } from "./hfirmware";

const BASE = 0x08000000;
const IDLE = 2, SYNC = 3, BUSY = 4, DNIDLE = 5, UPIDLE = 9, ERROR = 10;

export class SimBootloader {
  readonly vendorId = 0x0483;
  readonly productId = 0xdf11;
  readonly flash: Uint8Array;
  memory = "@Internal Flash  /0x08000000/064*0002Kg";
  /** Pages erased, oldest first. */
  erased: number[] = [];
  /** Stop answering after this many more erase or write operations, as if unplugged (for tests). */
  unplugAfter = Infinity;
  /** Write one wrong byte in this page, this many times (for tests). */
  corrupt: { page: number; times: number } | null = null;
  /** Report a write error for the next write to this page (for tests). */
  failPage: number | null = null;
  /** Never finish the erase or write after this many more, until closed and opened again, as happened on the real one (for tests). */
  stickAfter = Infinity;
  private stuck = false;
  /** Time each erase or write takes. */
  busyMs = 0;
  configuration: unknown = {};
  opened = false;
  private state = IDLE;
  private status = 0;
  private pointer = BASE;
  private job: (() => void) | null = null;

  constructor(flash: Uint8Array) { this.flash = flash; }

  async open() { this.opened = true; if (this.stuck) { this.stuck = false; this.stickAfter = Infinity; this.job = null; this.state = IDLE; } }
  async close() { this.opened = false; }
  async selectConfiguration() { /* only one */ }
  async claimInterface() { /* always free */ }
  async selectAlternateInterface(_i: number, alt: number) { if (alt !== 0) throw new Error("Only the flash is simulated."); }

  private gone() { if (this.unplugAfter < 0) throw new Error("The device was disconnected."); }
  private stall(): USBInTransferResult { return { status: "stall", data: undefined } as unknown as USBInTransferResult; }
  private refuse() { this.state = ERROR; this.status = 0x0f; return this.stall(); }

  async controlTransferIn(setup: USBControlTransferParameters, length: number): Promise<USBInTransferResult> {
    this.gone();
    const ok = (b: Uint8Array) => ({ status: "ok", data: new DataView(b.slice(0, length).buffer) }) as USBInTransferResult;
    if (setup.requestType === "standard") {
      if (setup.value >> 8 === 3) {
        const text = this.memory;
        const b = new Uint8Array(2 + text.length * 2);
        b[0] = b.length; b[1] = 3;
        for (let i = 0; i < text.length; i++) b[2 + i * 2] = text.charCodeAt(i);
        return ok(b);
      }
      return ok(new Uint8Array([9, 2, 27, 0, 1, 1, 0, 0xc0, 50, 9, 4, 0, 0, 0, 0xfe, 1, 2, 4, 9, 0x21, 0x0b, 0xff, 0, 0, 8, 0x1a, 1]));
    }
    if (setup.request === 3) {
      let wait = 0;
      if (this.state === SYNC) { this.state = BUSY; wait = this.busyMs; }
      else if (this.state === BUSY && this.job && this.stickAfter <= 0) { this.stuck = true; wait = 100; }
      else if (this.state === BUSY && this.job) {
        this.stickAfter--;
        const job = this.job;
        this.job = null;
        this.state = DNIDLE;
        job();
        this.gone();
      }
      return ok(new Uint8Array([this.status, wait & 255, wait >> 8, 0, this.state, 0]));
    }
    if (setup.request === 2) {
      if (this.state !== IDLE && this.state !== UPIDLE) return this.refuse();
      this.state = UPIDLE;
      const at = this.pointer - BASE + (setup.value - 2) * H_PAGE;
      return ok(this.flash.slice(at, at + length));
    }
    return this.refuse();
  }

  async controlTransferOut(setup: USBControlTransferParameters, data?: BufferSource): Promise<USBOutTransferResult> {
    this.gone();
    const ok = { status: "ok", bytesWritten: 0 } as USBOutTransferResult, stalled = () => this.refuse() as unknown as USBOutTransferResult;
    if (setup.request === 4) { this.state = IDLE; this.status = 0; return ok; }
    if (setup.request === 6) {
      if (this.state === BUSY || this.state === SYNC) { this.job = null; this.state = BUSY; } // stuck, as on the real one
      else this.state = IDLE;
      return ok;
    }
    if (setup.request !== 1 || (this.state !== IDLE && this.state !== DNIDLE)) return stalled();
    const d = ArrayBuffer.isView(data) ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength).slice() : new Uint8Array(0);
    this.state = SYNC;
    if (setup.value === 0) {
      const at = new DataView(d.buffer).getUint32(1, true);
      if (d[0] === 0x21) this.job = () => { this.pointer = at; };
      else if (d[0] === 0x41 && at >= BASE && at < BASE + H_FLASH_SIZE) {
        this.job = () => {
          if (--this.unplugAfter < 0) return;
          const page = (at - BASE) >> 11;
          this.erased.push(page);
          this.flash.fill(0xff, page * H_PAGE, (page + 1) * H_PAGE);
        };
      } else return stalled();
      return ok;
    }
    const at = this.pointer - BASE + (setup.value - 2) * H_PAGE;
    this.job = () => {
      if (--this.unplugAfter < 0) return;
      if (this.failPage === at >> 11) { this.failPage = null; this.state = ERROR; this.status = 3; return; }
      for (let i = 0; i < d.length; i++) this.flash[at + i] &= d[i]; // flash can only clear bits
      if (this.corrupt?.page === at >> 11 && this.corrupt.times-- > 0) this.flash[at + 5] ^= 0x10;
    };
    return ok;
  }
}
