import { useMemo, useState } from "react";
import { useStore } from "../store";
import {
  cancelMultiCal, checkMulti, deleteSavedCal, measureMulti, renameSavedCal, multiCalComplete, saveMultiCal, startMultiCal, stopMultiCal, activateCalSet, activateSavedCal,
} from "../controller";
import { CHECK_LIMIT, customRange, estimateSeconds, PRESET_RANGES, rangeLabel, type CalRange, type MultiStandard } from "../lib/multiCal";
import { readCalSets } from "../profiles";
import { fmtHz } from "../lib/units";
import { useT } from "../i18n";
import { Check, FreqInput, Section } from "./inputs";
import { StoreOnH } from "./StoreOnH";

const HF = new Set(["160m", "80m", "60m", "40m", "30m", "20m", "17m", "15m", "12m", "10m"].map((n) => `band:${n}`));
const label = rangeLabel;

/** NanoVNA-H: calibrate many ranges while fitting each standard once. */
export function MultiCalPanel() {
  const s = useStore();
  const t = useT();
  const run = s.multiCal;
  const connected = s.status === "connected" && !s.bootloader;
  const [saved, setSaved] = useState<string[] | null>(null);
  return (
    <Section title="Calibrate many bands">
      {run ? <Run key={run.ranges.map((r) => r.id).join()} connected={connected} onSaved={setSaved} /> : <>
        {saved && <p className="ok-text" role="status">{t("Saved in this browser: {0}. The sweep is now set to {1}.", saved.join(", "), saved[0])}</p>}
        <Sets />
        <Pick onStart={() => setSaved(null)} />
      </>}
      {!connected && <p className="hint">{t("Connect a NanoVNA-H first.")}</p>}
    </Section>
  );
}

function Pick({ onStart }: { onStart: () => void }) {
  const t = useT();
  const connected = useStore((s) => s.status === "connected");
  const maxHz = useStore((s) => s.info?.maxHz ?? 2e9);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [custom, setCustom] = useState<CalRange[]>([]);
  const [a, setA] = useState(1e6);
  const [b, setB] = useState(60e6);
  const [thru, setThru] = useState(false);
  const all = [...PRESET_RANGES, ...custom];
  const chosen = all.filter((r) => picked.has(r.id));
  const toggle = (id: string) => setPicked((p) => { const n = new Set(p); if (!n.delete(id)) n.add(id); return n; });
  const add = () => {
    const r = customRange(a, b);
    if (!all.some((x) => x.id === r.id)) setCustom([...custom, r]);
    setPicked((p) => new Set(p).add(r.id));
  };
  return (
    <>
      <p className="hint">{t("Pick the ranges, then fit each standard once. Every range is swept before the next standard.")}</p>
      <div className="grid3">
        {all.map((r) => (
          <button key={r.id} className={"small" + (picked.has(r.id) ? " on" : "")} aria-pressed={picked.has(r.id)}
            title={`${fmtHz(r.start)} – ${fmtHz(r.stop)}`} onClick={() => toggle(r.id)}>{label(r)}</button>
        ))}
      </div>
      <div className="row" style={{ marginTop: 6 }}>
        <button className="small" onClick={() => setPicked(new Set([...picked, ...HF]))}>{t("All HF bands")}</button>
        <button className="small" onClick={() => setPicked(new Set(all.map((r) => r.id)))}>{t("Everything")}</button>
        <button className="small" disabled={!picked.size} onClick={() => setPicked(new Set())}>{t("Clear")}</button>
      </div>
      <div className="row" style={{ marginTop: 6 }}>
        <FreqInput value={a} min={50e3} max={maxHz} onChange={setA} ariaLabel="Start frequency" />
        <FreqInput value={b} min={50e3} max={maxHz} onChange={setB} ariaLabel="Stop frequency" />
        <button className="small" disabled={!(b > a)} onClick={add}>{t("Add range")}</button>
      </div>
      <Check checked={thru} onChange={setThru}>{t("Include THRU (needed for insertion loss and cable tests)")}</Check>
      <div className="row" style={{ marginTop: 6 }}>
        <button className="primary" disabled={!connected || !chosen.length} onClick={() => { onStart(); startMultiCal(chosen, thru); }}>{t("Start: {0} ranges", chosen.length)}</button>
        {chosen.length > 0 && <span className="hint">{t("About {0} s per standard", Math.ceil(estimateSeconds(chosen, "open")))}</span>}
      </div>
    </>
  );
}

function Run({ connected, onSaved }: { connected: boolean; onSaved: (names: string[]) => void }) {
  const t = useT();
  const run = useStore((s) => s.multiCal)!;
  const [names, setNames] = useState<Record<string, string>>({});
  const [saveFailed, setSaveFailed] = useState(false);
  const complete = multiCalComplete();
  const steps: MultiStandard[] = run.withThru ? ["open", "short", "load", "thru"] : ["open", "short", "load"];
  const state = (std: MultiStandard, id: string) => run.status[std]?.[id];
  const failed = (std: MultiStandard) => run.ranges.filter((r) => state(std, r.id) !== "ok").map((r) => r.id);
  const next = steps.find((std) => failed(std).length > 0);
  const busy = run.busy;
  const ready = complete.length;
  const bad = run.check ? run.ranges.filter((r) => (run.check!.worst[r.id] ?? 0) > CHECK_LIMIT) : [];
  const failures = steps.flatMap((std) => run.ranges.filter((r) => state(std, r.id) === "failed").map((r) => ({ std, r })));
  return (
    <>
      <table className="multical">
        <thead><tr><th />{steps.map((std) => <th key={std}>{t(std.toUpperCase())}</th>)}</tr></thead>
        <tbody>
          {run.ranges.map((r) => (
            <tr key={r.id}>
              <th title={`${fmtHz(r.start)} – ${fmtHz(r.stop)}`}>{label(r)}</th>
              {steps.map((std) => {
                const st = state(std, r.id);
                return <td key={std} className={st === "ok" ? "ok-text" : st === "failed" ? "err-text" : ""}>{st === "ok" ? "✓" : st === "failed" ? "✕" : "·"}</td>;
              })}
            </tr>
          ))}
        </tbody>
      </table>
      {busy ? (
        <>
          <p className="hint" role="status">{busy.checking
            ? t("Checking {0}: {1} ({2} of {3})", t(busy.std.toUpperCase()), busy.current, Math.min(busy.done + 1, busy.total), busy.total)
            : t("Measuring {0}: {1} ({2} of {3}). Leave the connector on.", t(busy.std.toUpperCase()), busy.current, Math.min(busy.done + 1, busy.total), busy.total)}</p>
          <progress value={busy.done} max={busy.total} style={{ width: "100%" }} />
          <button onClick={() => stopMultiCal()}>{t("Pause")}</button>
        </>
      ) : (
        <>
          {next && <p><b>{next === "thru" ? t("Connect port 1 to port 2") : t("Fit {0} on port 1", t(next.toUpperCase()))}</b></p>}
          {!next && <p className="ok-text">{t("Every range is measured. Check it or save it.")}</p>}
          <div className="row">
            {steps.map((std) => {
              const left = failed(std);
              const partial = left.length > 0 && left.length < run.ranges.length;
              return (
                <button key={std} className={std === next ? "primary" : ""} disabled={!connected} onClick={() => void measureMulti(std, partial ? left : undefined)}>
                  {left.length === 0 ? t("Redo {0}", t(std.toUpperCase())) : partial ? t("Finish {0} ({1} left)", t(std.toUpperCase()), left.length) : t("Measure {0}", t(std.toUpperCase()))}
                </button>
              );
            })}
          </div>
          {failures.map(({ std, r }) => <p key={std + r.id} className="hint err-text">{label(r)} {t(std.toUpperCase())}: {run.errors[r.id]}</p>)}
          {ready > 0 && (
            <>
              <p className="hint" style={{ marginTop: 8 }}>{t("Optional check: refit a standard and measure it again.")}</p>
              <div className="row">
                {(["load", "open", "short"] as const).map((std) => <button key={std} className="small" disabled={!connected} onClick={() => void checkMulti(std)}>{t("Check {0}", t(std.toUpperCase()))}</button>)}
              </div>
              {run.check && (bad.length
                ? <p className="hint err-text">{t("{0} check is off for: {1}. Refit the connector and redo those standards.", t(run.check.std.toUpperCase()), bad.map(label).join(", "))}</p>
                : <p className="hint ok-text">{t("{0} check is good on every range.", t(run.check.std.toUpperCase()))}</p>)}
              <h4>{t("Name and save")}</h4>
              {complete.map((r) => (
                <div className="row" key={r.id}>
                  <label title={`${fmtHz(r.start)} – ${fmtHz(r.stop)}`}>{label(r)}</label>
                  <input type="text" value={names[r.id] ?? label(r)} aria-label={t("Name for {0}", label(r))} style={{ flex: 1, minWidth: 0 }}
                    onChange={(e) => setNames({ ...names, [r.id]: e.target.value })} />
                </div>
              ))}
              <button className={next ? "" : "primary"} style={{ marginTop: 6 }}
                onClick={() => void saveMultiCal(names).then((n) => { if (n) onSaved(n); else setSaveFailed(true); })}>{ready === run.ranges.length ? t("Save") : t("Save {0} complete ranges", ready)}</button>
              {saveFailed && <p className="hint err-text" role="alert">{t("Not saved: this browser's storage is full or blocked. Delete a saved calibration and try again.")}</p>}
            </>
          )}
          <button className="danger" style={{ marginTop: 6 }} onClick={() => cancelMultiCal()}>{t("Discard")}</button>
        </>
      )}
    </>
  );
}

function Sets() {
  const t = useT();
  const active = useStore((s) => s.calSetId);
  const power = useStore((s) => s.power);
  const start = useStore((s) => s.start), stop = useStore((s) => s.stop);
  const [tick, setTick] = useState(0);
  const connected = useStore((s) => s.status === "connected" && !s.bootloader);
  const [storing, setStoring] = useState<string | null>(null);
  const [editing, setEditing] = useState<{ key: string; name: string } | null>(null);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const sets = useMemo(() => readCalSets().reverse(), [active, tick]);
  if (!sets.length) return null;
  return (
    <div className="saved-cals">
      <h4>{t("Saved calibrations")}</h4>
      {sets.map((c) => (
        <div key={c.id} style={{ marginBottom: 8 }}>
          <div className="row">
            <span className="hint" style={{ flex: 1, margin: 0 }}>{c.name}</span>
            {connected && storing !== c.id && <button className="small" onClick={() => setStoring(c.id)}>{t("Store on the H…")}</button>}
            {active === c.id && <button className="small" onClick={() => void activateCalSet(null)}>{t("Stop using")}</button>}
          </div>
          {c.items.map(({ range, cal }) => {
            const key = `${c.id}/${range.id}`;
            const inUse = active === c.id && range.start === start && range.stop === stop;
            const rename = () => {
              if (editing?.key !== key) return;
              setEditing(null);
              if (renameSavedCal(c.id, range.id, editing.name)) setTick((n) => n + 1);
            };
            return (
              <div className="row" key={range.id}>
                {editing?.key === key
                  ? <input type="text" autoFocus value={editing.name} aria-label={t("New name for {0}", cal.name)} style={{ flex: 1, minWidth: 0 }}
                      onChange={(e) => setEditing({ key, name: e.target.value })} onBlur={rename}
                      onKeyDown={(e) => { if (e.key === "Enter") rename(); else if (e.key === "Escape") setEditing(null); }} />
                  : <span style={{ flex: 1, minWidth: 0 }} title={`${fmtHz(range.start)} – ${fmtHz(range.stop)}`}>{cal.name}</span>}
                <button className={"small" + (inUse ? " on" : "")} aria-label={inUse ? undefined : t("Use {0}", cal.name)} disabled={inUse}
                  onClick={() => void activateSavedCal(c.id, range.id)}>{inUse ? t("In use") : t("Use")}</button>
                <button className="small" aria-label={t("Rename {0}", cal.name)} onClick={() => setEditing({ key, name: cal.name })}>✎</button>
                <button className="small danger" aria-label={t("Delete {0}", cal.name)} onClick={() => { deleteSavedCal(c.id, range.id); setTick((n) => n + 1); }}>✕</button>
              </div>
            );
          })}
          {connected && storing === c.id && <StoreOnH key={c.items.map((i) => i.range.id + i.cal.name).join()} calSet={c} onClose={() => setStoring(null)} />}
          {active === c.id && c.power !== power && <p className="hint warn-text">{t("Output power has changed since this set was measured. Calibrate again for accurate readings.")}</p>}
        </div>
      ))}
    </div>
  );
}
