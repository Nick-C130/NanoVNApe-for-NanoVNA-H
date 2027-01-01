import { useEffect, useRef, useState } from "react";
import { useStore, log, set } from "../store";
import { connectSerial, download, enterUpdateMode, findUpdateDevice, hasWebUsb, isSimulatedUpdate, isSimulator, pickUpdateDevice, reconnectKnown, restartSimulatedH } from "../controller";
import { disconnectDfu, openDfu, updateH, UpdateError, type UpdateStage } from "../lib/dfu";
import { FALLBACK, fetchBuild, identifyFlash, loadBuilds, parseBuildList, type Build, type BuildList } from "../lib/hfirmware";
import { useT } from "../i18n";

const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e));
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
/** Windows needs a moment to set up the H's other USB device. */
const FIND_MS = 12000;

type Step =
  | { at: "choose" }
  | { at: "wait"; text: string }
  | { at: "pick"; why: "not connected" | "stayed" | "restarted" }
  | { at: "work"; stage: UpdateStage; p: number }
  | { at: "done"; savedKept: boolean; written: number }
  | { at: "failed"; message: string; wrote: boolean; jogWorks: boolean };

/** Update a NanoVNA-H to a build from the fork: back up, enter update mode, write, check. */
export function UpdateDialog() {
  const open = useStore((s) => s.updateOpen);
  return open ? <Dialog /> : null;
}

function Dialog() {
  const t = useT();
  const info = useStore((s) => s.info);
  const status = useStore((s) => s.status);
  /** A many-band calibration, a transfer to the H or the live screen: must end first. */
  const inUse = useStore((s) => s.running && !s.continuous);
  const [list, setList] = useState<BuildList | null>(null);
  const [listError, setListError] = useState("");
  const [chosen, setChosen] = useState<Build | null>(null);
  const [step, setStep] = useState<Step>({ at: "choose" });
  const [error, setError] = useState("");
  const [backup, setBackup] = useState<{ name: string; data: Uint8Array } | null>(null);
  const firmware = useRef<Uint8Array | null>(null);
  const saved = useRef(false);
  const alive = useRef(true);

  useEffect(() => {
    alive.current = true;
    if (hasWebUsb() || isSimulator()) loadBuilds().then((l) => alive.current && setList(l), (e: unknown) => {
      if (!alive.current) return;
      setListError(errMsg(e));
      setList(parseBuildList({ builds: [] }));
    });
    return () => { alive.current = false; };
  }, []);

  const busy = step.at === "work" || step.at === "wait";
  useEffect(() => {
    if (!busy) return;
    const warn = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [busy]);

  // After the power cycle the H is a serial device again: connect as soon as it shows up.
  useEffect(() => {
    if (step.at !== "done" || !("serial" in navigator)) return;
    const back = () => { void sleep(1500).then(() => { if (useStore.getState().status === "disconnected") void reconnectKnown(); }); };
    navigator.serial.addEventListener("connect", back);
    return () => navigator.serial.removeEventListener("connect", back);
  }, [step.at]);

  const save = (b: { name: string; data: Uint8Array }) => download(b.name, new Blob([b.data as BlobPart], { type: "application/octet-stream" }));

  const flash = async (device: USBDevice, build: Build) => {
    setStep({ at: "work", stage: "backup", p: 0 });
    let session;
    try {
      session = await openDfu(device);
      const r = await updateH(session, firmware.current!, {
        onBackup: async (data) => {
          // Only the first reading is what the H had before this update.
          if (saved.current) return;
          const was = await identifyFlash(data, list ?? parseBuildList({ builds: [] }));
          const stamp = new Date(Date.now() - new Date().getTimezoneOffset() * 60000).toISOString().slice(0, 16).replace(/[T:]/g, "-");
          const b = { name: `NanoVNA-H-backup-${was ? `V${was}` : "unknown"}-${stamp}.bin`, data };
          setBackup(b);
          save(b);
          saved.current = true;
        },
        onProgress: (stage, p) => setStep({ at: "work", stage, p }),
      });
      setStep({ at: "done", savedKept: r.savedKept, written: r.written });
      log(t("NanoVNApe {0} was written to the H and checked.", build.version));
    } catch (e) {
      const u = e instanceof UpdateError ? e : null;
      setStep({ at: "failed", message: errMsg(e), wrote: u?.wrote ?? false, jogWorks: u?.jogWorks ?? true });
      log(t("Update failed: {0}", errMsg(e)), "error");
    } finally {
      if (session) await disconnectDfu(session);
    }
  };

  const start = async (build: Build) => {
    setChosen(build);
    setError("");
    setStep({ at: "wait", text: t("Getting NanoVNApe {0} and checking it…", build.version) });
    try { firmware.current = await fetchBuild(build); }
    catch (e) {
      // Nothing has been sent to the H yet.
      setError(t("Could not get NanoVNApe {0}: {1} Nothing on the H has changed.", build.version, errMsg(e)));
      setStep({ at: "choose" });
      return;
    }
    let device = await findUpdateDevice();
    let why: "not connected" | "stayed" | "restarted" = "not connected";
    if (!device && useStore.getState().status === "connected") {
      setStep({ at: "wait", text: t("Restarting the H in update mode…") });
      why = (await enterUpdateMode()) ? "restarted" : "stayed";
      const end = Date.now() + (why === "restarted" ? FIND_MS : 2000);
      while (!(device = await findUpdateDevice()) && Date.now() < end) await sleep(400);
    }
    if (device) await flash(device, build);
    else {
      log(why === "restarted" ? t("The H left normal mode after \"reset dfu\". This browser can't see it in update mode yet.")
        : why === "stayed" ? t("The H did not restart after \"reset dfu\".")
        : t("The H was not connected, so it was not asked to restart in update mode."), "error");
      setStep({ at: "pick", why });
    }
  };

  const pick = async () => {
    setError("");
    try {
      const device = (await findUpdateDevice()) ?? (await pickUpdateDevice());
      if (device && chosen) await flash(device, chosen);
    } catch (e) { setError(errMsg(e)); }
  };

  const close = () => set({ updateOpen: false });
  const running = info?.build;
  const pulled = running ? list?.withdrawn.find((w) => w.version === running) : undefined;
  const h4 = status === "connected" && info?.model !== "NanoVNA-H";
  const jog = t("Switch the H off. Hold the jog switch in while you switch it on, then let go. The screen stays dark. Keep it plugged in.");

  let body;
  if (!hasWebUsb() && !isSimulator() && !isSimulatedUpdate() && step.at !== "done") {
    body = <>
      <p><b>{t("This browser can't update the H. Use Chrome or Edge for this step.")}</b></p>
      <p className="hint">{t("Firefox and Safari don't have the kind of USB access that update mode needs. Measuring keeps working here.")}</p>
      <ol className="hint">
        <li>{t("Press Disconnect here, so that the other browser can use the H.")}</li>
        <li>{t("Open this address in Chrome or Edge:")} <code>{location.origin + location.pathname}</code></li>
        <li>{t("Connect the H there, open the Device tab and press Update NanoVNA-H firmware.")}</li>
      </ol>
      <p className="hint">{t("Your saved calibrations stay in this browser. The other one won't list them, but they are not lost: come back here after the update.")}</p>
    </>;
  } else if (step.at === "choose") {
    const pickBuild = chosen ?? list?.builds[0] ?? null;
    body = <>
      <p className="hint">{running ? t("On the H now: NanoVNApe {0}.", running) : t("The H is not connected here. Connect it first, and the app can restart it in update mode by itself. Without that you need the jog switch.")}</p>
      {pulled && <p className="hint err-text">{t("Build {0} was withdrawn: {1}", pulled.version, pulled.reason)}</p>}
      {h4 && <p className="hint err-text">{t("The connected device is not a NanoVNA-H. These builds are only for the NanoVNA-H.")}</p>}
      {listError && <p className="hint err-text">{t("The list of builds could not be loaded ({0}). Only the copy of V0.1.3 that comes with this app is available.", listError)}</p>}
      {!list ? <p className="hint">{t("Loading the list of builds…")}</p> : <div className="build-list">
        {list.builds.map((b) => (
          <label key={b.sha256} className="build">
            <input type="radio" name="build" checked={pickBuild === b} onChange={() => setChosen(b)} />
            <span><b>{b.version}</b> {b.test && <em>{t("test build")}</em>} {b.version === running && <em>{t("on the H now")}</em>} <small>{b.date}</small><br /><small>{b.notes}</small></span>
          </label>
        ))}
      </div>}
      <p className="hint">{t("The H is backed up first, to a file in your downloads. Only the firmware is replaced. Calibrations and settings on the H are left alone. If you measured in another browser, press Disconnect there first.")}</p>
      {inUse && <p className="hint err-text">{t("The H is busy. Finish or stop the calibration, transfer or live screen first.")}</p>}
      <div className="row">
        {status !== "connected" && "serial" in navigator && <button className="primary" disabled={status === "connecting"} onClick={() => void connectSerial()}>{t("Connect the H")}</button>}
        <button className={status === "connected" ? "primary" : ""} disabled={!pickBuild || h4 || inUse || status === "connecting"} onClick={() => pickBuild && void start(pickBuild)}>
          {pickBuild ? (pickBuild.sha256 === FALLBACK.sha256 && running !== FALLBACK.version ? t("Go back to {0}", pickBuild.version) : t("Update to {0}", pickBuild.version)) : t("Update")}
        </button>
        <button onClick={close}>{t("Close")}</button>
      </div>
    </>;
  } else if (step.at === "wait") {
    body = <p className="hint">{step.text}</p>;
  } else if (step.at === "pick") {
    body = <>
      {step.why === "restarted"
        ? <p className="hint">{t("The H is restarting in update mode. The browser asks once which device to use: press the button and pick STM32 BOOTLOADER.")}</p>
        : <><p className="hint">{step.why === "stayed" ? t("The H did not restart in update mode by itself. Do it by hand:") : t("The H isn't connected, so the app can't restart it in update mode. Go back and connect it, or do it by hand:")}</p><p>{jog}</p><p className="hint">{t("Then press the button and pick STM32 BOOTLOADER.")}</p></>}
      <div className="row">
        <button className="primary" onClick={() => void pick()}>{t("Choose the H")}</button>
        <button onClick={() => setStep({ at: "choose" })}>{t("Back")}</button>
      </div>
      {step.why === "restarted" && <p className="hint">{t("Not in the list? {0}", jog)}</p>}
      <p className="hint">{t("Nothing on the H has changed. To use it normally again, switch it off and on.")}</p>
    </>;
  } else if (step.at === "work") {
    const pct = Math.round(step.p * 100);
    body = <>
      <p>{step.stage === "backup" ? t("Backing up the H…") : step.stage === "write" ? t("Writing NanoVNApe {0}…", chosen?.version ?? "") : t("Checking…")}</p>
      <div className="firmware-progress"><div className="firmware-progress-fill" style={{ width: `${pct}%` }} /><span className="firmware-progress-text">{pct}%</span></div>
      <p className="hint err-text">{t("Don't unplug the H, switch it off or close this page.")}</p>
    </>;
  } else if (step.at === "done") {
    const version = chosen?.version ?? "";
    const up = status === "connected" && !!running;
    body = up ? <>
      <p className="ok-text"><b>{running === version ? t("The H is running NanoVNApe {0}.", running) : t("The H is running NanoVNApe {0}, not {1}.", running, version)}</b></p>
      <div className="row"><button className="primary" onClick={close}>{t("Close")}</button></div>
    </> : <>
      <p><b>{t("Now switch the H off and on.")}</b></p>
      <p className="hint">{step.written ? t("NanoVNApe {0} is written and reads back correctly.", version) : t("The H already had exactly NanoVNApe {0}, so nothing was written.", version)}{" "}
        {step.savedKept ? t("The calibrations and settings on the H are unchanged.") : ""}</p>
      {!step.savedKept && <p className="hint err-text">{t("The calibrations or settings on the H read differently than before. Keep the backup file.")}</p>}
      <div className="row">
        {isSimulatedUpdate()
          ? <button className="primary" onClick={() => void restartSimulatedH(version)}>{t("Switch the simulated H off and on")}</button>
          : <button className="primary" disabled={status === "connecting"} onClick={() => void connectSerial()}>{t("Connect and check")}</button>}
        <button onClick={close}>{t("Close")}</button>
      </div>
      {version !== FALLBACK.version && <>
        <p className="hint">{t("If the screen stays black, go back to V{0}. First put the H in update mode by hand:", FALLBACK.version)} {jog}</p>
        <button className="small" onClick={() => void start(FALLBACK)}>{t("Go back to {0}", FALLBACK.version)}</button>
      </>}
    </>;
  } else {
    body = <>
      <p className="hint err-text">{step.message}</p>
      <p><b>{!step.wrote ? t("Nothing on the H has changed.")
        : step.jogWorks ? t("The update is not finished. Leave the H switched on and plugged in, and press Try again.")
        : t("The update stopped at its most delicate point. Do not switch the H off or unplug it. Press Try again.")}</b></p>
      <p className="hint">{!step.wrote || step.jogWorks ? t("If that doesn't help, start update mode again:") + " " + jog
        : t("If the H is switched off now, it may not start or enter update mode by itself again. It would then need opening, to join its BOOT0 contact.")}</p>
      <div className="row">
        <button className="primary" onClick={() => void pick()}>{t("Try again")}</button>
        {!step.wrote && <button onClick={() => { saved.current = false; setStep({ at: "choose" }); }}>{t("Back")}</button>}
        {chosen && chosen.version !== FALLBACK.version && step.wrote && step.jogWorks && <button onClick={() => void start(FALLBACK)}>{t("Go back to {0}", FALLBACK.version)}</button>}
      </div>
    </>;
  }

  const closable = !busy && !(step.at === "failed" && !step.jogWorks);
  return (
    <div className="firmware-overlay" role="dialog" aria-modal="true" aria-label={t("Update NanoVNA-H firmware")}>
      <div className="card firmware-card">
        <h3>{t("Update NanoVNA-H firmware")}</h3>
        {(isSimulator() || isSimulatedUpdate()) && <p className="hint"><b>{t("Simulation: no real device is changed.")}</b></p>}
        {error && <p className="hint err-text">{error}</p>}
        {body}
        {backup && !busy && <p className="hint">{t("Backup: {0}", backup.name)} <button className="small" onClick={() => save(backup)}>{t("Save it again")}</button></p>}
        {closable && (step.at === "failed" || step.at === "pick" || (!hasWebUsb() && !isSimulator() && !isSimulatedUpdate() && step.at !== "done")) && <div className="row"><button onClick={close}>{t("Close")}</button></div>}
      </div>
    </div>
  );
}
