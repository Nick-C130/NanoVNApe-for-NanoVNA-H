import { useMemo, useState } from "react";
import { useStore } from "../store";
import {
  cancelMultiCal, checkMulti, deleteCalSet, measureMulti, multiCalReady, saveMultiCal, startMultiCal, stopMultiCal, activateCalSet,
} from "../controller";
import { CHECK_LIMIT, customRange, estimateSeconds, PRESET_RANGES, type CalRange, type MultiStandard } from "../lib/multiCal";
import { readCalSets } from "../profiles";
import { fmtHz } from "../lib/units";
import { useT } from "../i18n";
import { Check, FreqInput, Section } from "./inputs";

const HF = new Set(["160m", "80m", "60m", "40m", "30m", "20m", "17m", "15m", "12m", "10m"].map((n) => `band:${n}`));
const label = (r: CalRange) => (r.id.startsWith("custom:") ? `${fmtHz(r.start)}–${fmtHz(r.stop)}` : r.name);

/** NanoVNA-H: calibrate many ranges while fitting each standard once. */
export function MultiCalPanel() {
  const s = useStore();
  const t = useT();
  const run = s.multiCal;
  const connected = s.status === "connected" && !s.bootloader;
  return (
    <Section title="Calibrate many bands">
      {run ? <Run key={run.ranges.map((r) => r.id).join()} connected={connected} /> : <Pick />}
      {!connected && <p className="hint">{t("Connect a NanoVNA-H first.")}</p>}
      {!run && <Sets />}
    </Section>
  );
}

function Pick() {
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
        <button className="primary" disabled={!connected || !chosen.length} onClick={() => startMultiCal(chosen, thru)}>{t("Start: {0} ranges", chosen.length)}</button>
        {chosen.length > 0 && <span className="hint">{t("About {0} s per standard", Math.ceil(estimateSeconds(chosen, "open")))}</span>}
      </div>
    </>
  );
}

function Run({ connected }: { connected: boolean }) {
  const t = useT();
  const run = useStore((s) => s.multiCal)!;
  const [name, setName] = useState("");
  const steps: MultiStandard[] = run.withThru ? ["open", "short", "load", "thru"] : ["open", "short", "load"];
  const state = (std: MultiStandard, id: string) => run.status[std]?.[id];
  const failed = (std: MultiStandard) => run.ranges.filter((r) => state(std, r.id) !== "ok").map((r) => r.id);
  const next = steps.find((std) => failed(std).length > 0);
  const busy = run.busy;
  const ready = multiCalReady();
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
              <div className="row" style={{ marginTop: 6 }}>
                <input type="text" placeholder={t("Name")} aria-label={t("Calibration name")} value={name} onChange={(e) => setName(e.target.value)} style={{ flex: 1 }} />
                <button className={next ? "" : "primary"} onClick={() => void saveMultiCal(name)}>{ready === run.ranges.length ? t("Save") : t("Save {0} complete ranges", ready)}</button>
              </div>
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
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const sets = useMemo(() => readCalSets().reverse(), [active, tick]);
  if (!sets.length) return null;
  return (
    <>
      <h4>{t("Saved sets")}</h4>
      {sets.map((c) => (
        <div key={c.id} style={{ marginBottom: 6 }}>
          <div className="row">
            <span style={{ flex: 1 }}>{c.name} <span className="hint">{new Date(c.created).toLocaleDateString()}</span></span>
            <button className={"small" + (active === c.id ? " on" : "")} onClick={() => void activateCalSet(active === c.id ? null : c.id)}>{active === c.id ? t("In use") : t("Use")}</button>
            <button className="small danger" aria-label={t("Delete {0}", c.name)} onClick={() => { deleteCalSet(c.id); setTick((n) => n + 1); }}>✕</button>
          </div>
          <p className="hint">{c.items.map(({ range }) => (
            <span key={range.id} className={active === c.id && range.start === start && range.stop === stop ? "ok-text" : ""}>{label(range)} </span>
          ))}</p>
          {active === c.id && c.power !== power && <p className="hint warn-text">{t("Output power has changed since this set was measured. Calibrate again for accurate readings.")}</p>}
        </div>
      ))}
    </>
  );
}
