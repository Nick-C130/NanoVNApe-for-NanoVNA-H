import { useMemo } from "react";
import { calIsFor, readStoredCals } from "../controller";
import { placeName, storedFor } from "../lib/hcal";
import { rangeLabel, type CalRange } from "../lib/multiCal";
import { fmtHz } from "../lib/units";
import { readCalSets } from "../profiles";
import { useStore } from "../store";
import { useT } from "../i18n";

/** Range buttons that show which ranges have a calibration of exactly their own, in this browser and on the H. */
export function RangeButtons({ ranges, isOn, onPick, toggle }: {
  ranges: readonly CalRange[]; isOn: (r: CalRange) => boolean; onPick: (r: CalRange) => void; toggle?: boolean;
}) {
  const t = useT();
  const rev = useStore((s) => s.calSetsRev);
  const hStored = useStore((s) => s.hStored);
  const cal = useStore((s) => s.cal);
  const connected = useStore((s) => s.status === "connected");
  const idle = useStore((s) => !s.running || s.continuous);
  const saved = useMemo(() => new Set(readCalSets().flatMap((c) => c.items.map((i) => `${i.range.start}-${i.range.stop}`))),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [rev]);
  const list = hStored && hStored !== "unsupported" ? hStored : null;
  return (
    <>
      <div className="grid3">
        {ranges.map((r) => {
          // One measured by hand counts too while it is in use.
          const here = saved.has(`${r.start}-${r.stop}`) || calIsFor(cal, r);
          const onH = list ? storedFor(r, list) : [];
          const state = [here && t("calibrated in this browser"), onH.length > 0 && t("stored on the H in {0}", onH.map((p) => placeName(p.id)).join(", "))].filter(Boolean).join(", ") || t("not calibrated");
          return (
            <button key={r.id} className={"small range" + (isOn(r) ? " on" : "")} aria-pressed={toggle ? isOn(r) : undefined}
              aria-label={`${rangeLabel(r)}, ${state}`} title={`${fmtHz(r.start)} – ${fmtHz(r.stop)}\n${state}`} onClick={() => onPick(r)}>
              {rangeLabel(r)}{here && <span className="mark here" aria-hidden="true">✓</span>}{onH.length > 0 && <span className="mark on-h" aria-hidden="true">H</span>}
            </button>
          );
        })}
      </div>
      <p className="hint range-legend">
        <span className="mark here">✓</span> {t("calibrated in this browser")}
        {list && <> · <span className="mark on-h">H</span> {t("stored on the H")} <button className="small" disabled={!idle} onClick={() => void readStoredCals().catch(() => undefined)}>{t("Check again")}</button></>}
      </p>
      {connected && hStored === "unsupported" && <p className="hint">{t("The firmware on your device can't tell this app which calibrations it has stored. That needs V0.1.3-sd4 or later on the H.")}</p>}
    </>
  );
}
