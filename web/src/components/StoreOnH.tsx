import { useEffect, useRef, useState } from "react";
import { readStoredCals, storeOnH } from "../controller";
import { placeContent, placeName, placesFor, suggestPlaces, type HPlaces } from "../lib/hcal";
import { rangeLabel } from "../lib/multiCal";
import type { CalSet } from "../profiles";
import { useT } from "../i18n";
import { Check, Select } from "./inputs";

const SKIP = -1;

/** Choose where on the H each calibration of a set goes, seeing what is there now. */
export function StoreOnH({ calSet, onClose }: { calSet: CalSet; onClose: () => void }) {
  const t = useT();
  const [list, setList] = useState<HPlaces | "unsupported" | null>(null);
  const [choice, setChoice] = useState<Record<string, number>>({});
  const [replace, setReplace] = useState(false);
  const [busy, setBusy] = useState<{ name: string; p: number } | null>(null);
  const [done, setDone] = useState<Record<string, number>>({});
  const [error, setError] = useState("");
  const abort = useRef<AbortController | null>(null);
  const mounted = useRef(false);

  const adopt = (l: HPlaces | "unsupported" | null, stored: Record<string, number> = {}) => {
    setList(l);
    setReplace(false);
    if (!l) setError(t("The H is busy or not connected. Try again."));
    else if (l !== "unsupported") {
      const left = calSet.items.map((i) => i.range).filter((r) => !(r.id in stored));
      const free = suggestPlaces(left, l);
      setChoice(Object.fromEntries(left.map((r) => [r.id, free[r.id] ?? SKIP])));
    }
  };
  const load = async (stored = done) => {
    setError("");
    try { adopt(await readStoredCals(), stored); } catch (e) { setError(e instanceof Error ? e.message : String(e)); }
  };
  useEffect(() => {
    if (!mounted.current) { mounted.current = true; void load(); }
    return () => abort.current?.abort();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  if (list === "unsupported") return (
    <div className="card">
      <p className="hint">{t("The firmware on your H can't receive calibrations. That needs a newer NanoVNApe for the NanoVNA-H than V0.1.3.")}</p>
      <button className="small" onClick={onClose}>{t("Close")}</button>
    </div>
  );
  const left = calSet.items.filter((i) => !(i.range.id in done));
  const chosen = left.filter((i) => (choice[i.range.id] ?? SKIP) !== SKIP);
  const place = (id: number) => list?.places.find((p) => p.id === id);
  const replaced = chosen.map((i) => place(choice[i.range.id])).filter((p) => p?.used);
  const twice = new Set(chosen.map((i) => choice[i.range.id])).size !== chosen.length;

  const send = async () => {
    if (!list) return;
    const ctl = new AbortController();
    abort.current = ctl;
    setError("");
    const stored = { ...done };
    try {
      const now = await storeOnH(calSet.id, chosen.map((i) => ({ rangeId: i.range.id, place: choice[i.range.id] })), list, {
        signal: ctl.signal,
        onProgress: (id, p) => setBusy({ name: calSet.items.find((i) => i.range.id === id)!.cal.name, p }),
        onStored: (id) => { stored[id] = choice[id]; setDone({ ...stored }); },
      });
      adopt(now, stored);
    } catch (e) {
      const stopped = ctl.signal.aborted;
      await load(stored);
      setError(stopped ? t("Stopped. Calibrations not marked as stored were not saved, and nothing was replaced by them. The H measures uncorrected until you pick a band on it.") : e instanceof Error ? e.message : String(e));
    } finally { setBusy(null); }
  };

  return (
    <div className="card store-on-h">
      <h4>{t("Store on the H")}</h4>
      {!list && !error && <p className="hint">{t("Reading what the H has stored…")}</p>}
      {list && list.sd !== "ok" && <p className="hint warn-text">{list.sd === "none" ? t("No SD card found in the H. Only the five slots can be used.") : list.sd === "layout" ? t("The SD card isn't formatted in a way the H can use. Only the five slots can be used.") : t("The SD card can't be read. Only the five slots can be used.")}</p>}
      {calSet.items.filter((i) => i.range.id in done).map((i) => <p key={i.range.id} className="ok-text">✓ {i.cal.name}: {placeName(done[i.range.id])}</p>)}
      {list && left.map(({ range, cal }) => {
        const p = place(choice[range.id]);
        return (
          <div key={range.id}>
            <div className="row">
              <label title={rangeLabel(range)}>{cal.name}</label>
              <Select value={choice[range.id] ?? SKIP} ariaLabel={`Place for ${cal.name}`} onChange={(v) => { setChoice({ ...choice, [range.id]: v }); setReplace(false); }}
                options={[[SKIP, t("Don't store")], ...placesFor(range, list).map((q) => [q.id, `${placeName(q.id)}: ${placeContent(q) || t("empty")}`] as [number, string])]} />
            </div>
            {p?.used && <p className="hint warn-text">{t("Replaces {0} in {1}.", placeContent(p), placeName(p.id))}</p>}
          </div>
        );
      })}
      {twice && <p className="hint err-text">{t("Two calibrations go to the same place.")}</p>}
      {replaced.length > 0 && !busy && <Check checked={replace} onChange={setReplace}>{t("Replace what is stored there now. This can't be undone.")}</Check>}
      {error && <p className="hint err-text" role="alert">{error}</p>}
      {busy && <><p className="hint" role="status">{t("Sending {0}…", busy.name)}</p><progress value={busy.p} max={1} style={{ width: "100%" }} /></>}
      <div className="row" style={{ marginTop: 6 }}>
        {busy ? <button onClick={() => abort.current?.abort()}>{t("Stop")}</button> : <>
          {left.length > 0 && list && <button className="primary" disabled={!chosen.length || twice || (replaced.length > 0 && !replace)} onClick={() => void send()}>{t("Store {0} on the H", chosen.length)}</button>}
          {!list && error && <button onClick={() => void load()}>{t("Try again")}</button>}
          <button onClick={onClose}>{t("Close")}</button>
        </>}
      </div>
    </div>
  );
}
