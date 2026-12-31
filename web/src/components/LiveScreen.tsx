import { useEffect, useRef, type PointerEvent } from "react";
import { download, liveRelease, liveTouch, setLivePainter, stopLiveScreen } from "../controller";
import { useT } from "../i18n";

/** The firmware polls touches between its own steps: a shorter press could go unseen. */
const MIN_PRESS_MS = 90;
const DRAG_MS = 60;

/** The H's own screen. Clicking and dragging on it works like touching the H. */
export function LiveScreen({ width, height }: { width: number; height: number }) {
  const t = useT();
  const canvas = useRef<HTMLCanvasElement>(null);
  const press = useRef<{ at: number; moved: number; x: number; y: number } | null>(null);

  useEffect(() => {
    const ctx = canvas.current!.getContext("2d")!;
    let frame = 0;
    setLivePainter((px) => {
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        ctx.putImageData(new ImageData(new Uint8ClampedArray(px.buffer as ArrayBuffer), width, height), 0, 0);
      });
    });
    return () => { setLivePainter(null); cancelAnimationFrame(frame); };
  }, [width, height]);

  const at = (e: PointerEvent<HTMLCanvasElement>) => {
    // The border is outside the picture, so measure the content box.
    const el = e.currentTarget, r = el.getBoundingClientRect();
    const pos = (v: number, size: number, n: number) => Math.max(0, Math.min(n - 1, Math.floor((v / size) * n)));
    return { x: pos(e.clientX - r.left - el.clientLeft, el.clientWidth, width), y: pos(e.clientY - r.top - el.clientTop, el.clientHeight, height) };
  };
  const down = (e: PointerEvent<HTMLCanvasElement>) => {
    if (e.button > 0 || press.current) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    const p = at(e), now = performance.now();
    press.current = { at: now, moved: now, ...p };
    liveTouch(p.x, p.y);
  };
  const move = (e: PointerEvent<HTMLCanvasElement>) => {
    const d = press.current, now = performance.now();
    if (!d || now - d.moved < DRAG_MS) return;
    const p = at(e);
    if (p.x === d.x && p.y === d.y) return;
    Object.assign(d, p, { moved: now });
    liveTouch(p.x, p.y);
  };
  const up = () => {
    const d = press.current;
    if (!d) return;
    press.current = null;
    setTimeout(() => liveRelease(d.x, d.y), Math.max(0, MIN_PRESS_MS - (performance.now() - d.at)));
  };
  const savePng = () => canvas.current!.toBlob((b) => { if (b) download(`nanovna-screen-${Date.now()}.png`, b); }, "image/png");

  return (
    <div className="live">
      <canvas ref={canvas} width={width} height={height} aria-label={t("Live device screen")}
        style={{ width: `min(100%, calc((100vh - 190px) * ${width / height}))` }}
        onPointerDown={down} onPointerMove={move} onPointerUp={up} onPointerCancel={up} onContextMenu={(e) => e.preventDefault()} />
      <div className="row">
        <button onClick={savePng}>{t("Save PNG")}</button>
        <button className="primary" onClick={stopLiveScreen}>{t("Close live screen")}</button>
      </div>
      <p className="hint">{t("Click or drag to use the device's touch screen. The app's own sweeps are paused, and its power setting is sent again when you close this.")}</p>
    </div>
  );
}
