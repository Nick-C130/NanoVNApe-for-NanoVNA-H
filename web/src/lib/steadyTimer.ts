// A wait that keeps its length in a background tab. Browsers slow down the timers of a page that is not in front,
// to once a second and later once a minute, but not those of its workers.

let worker: Worker | null | undefined;
let nextId = 0;
const waiting = new Map<number, () => void>();

function start(): Worker | null {
  if (typeof Worker === "undefined" || typeof URL.createObjectURL !== "function") return null;
  try {
    const url = URL.createObjectURL(new Blob(["onmessage = (e) => setTimeout(() => postMessage(e.data.id), e.data.ms);"], { type: "text/javascript" }));
    const w = new Worker(url);
    w.onmessage = (e: MessageEvent<number>) => { const done = waiting.get(e.data); waiting.delete(e.data); done?.(); };
    w.onerror = () => {
      // Not allowed here: fall back to the page's timers, and let nobody wait for good.
      worker = null;
      for (const done of waiting.values()) done();
      waiting.clear();
    };
    return w;
  } catch { return null; }
}

export function steadySleep(ms: number): Promise<void> {
  worker ??= worker === null ? null : start();
  const w = worker;
  if (!w) return new Promise((r) => setTimeout(r, ms));
  return new Promise((r) => { const id = nextId++; waiting.set(id, r); w.postMessage({ id, ms }); });
}
