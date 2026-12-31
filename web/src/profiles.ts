import type { CalRange } from "./lib/multiCal";
import { parseCal, serializeCal, type CalData } from "./lib/calibration";

export type DeviceFamily = "litevna" | "nanovna" | "librevna";
export type CalibrationProfiles = Record<string, string>;

export const familyForModel = (model: string | undefined | null): DeviceFamily | null => {
  if (!model) return null;
  const value = model.toLowerCase();
  if (value.includes("librevna")) return "librevna";
  if (value.includes("litevna")) return "litevna";
  if (value.includes("nanovna") || value.includes("nano vna")) return "nanovna";
  return null;
};

export const profileStorageKey = (family: DeviceFamily) => `webvna.calprofiles.v1.${family}`;
export const activeProfileStorageKey = (family: DeviceFamily) => `webvna.activecal.v2.${family}`;

export function readProfiles(family: DeviceFamily): CalibrationProfiles {
  try {
    const value = localStorage.getItem(profileStorageKey(family));
    if (!value) return {};
    const parsed: unknown = JSON.parse(value);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    return Object.fromEntries(Object.entries(parsed).filter((entry): entry is [string, string] => typeof entry[1] === "string"));
  } catch { return {}; }
}

export function writeProfiles(family: DeviceFamily, profiles: CalibrationProfiles): boolean {
  try { localStorage.setItem(profileStorageKey(family), JSON.stringify(profiles)); return true; }
  catch { return false; /* storage unavailable or full */ }
}

export function readActiveProfile(family: DeviceFamily): CalData | null {
  try {
    const value = localStorage.getItem(activeProfileStorageKey(family));
    return value ? parseCal(value) : null;
  } catch { return null; }
}

/** Returns false when the browser refused the write (quota, private mode) so callers can say so. */
export function writeActiveProfile(family: DeviceFamily, cal: CalData | null): boolean {
  try {
    if (cal) localStorage.setItem(activeProfileStorageKey(family), serializeCal(cal));
    else localStorage.removeItem(activeProfileStorageKey(family));
    return true;
  } catch { return false; }
}

/** Calibrations made together in one many-band pass, newest last. */
export interface CalSet {
  id: string;
  name: string;
  created: string;
  /** Device settings the readings were taken with. */
  power: number;
  items: { range: CalRange; cal: CalData }[];
}
const calSetsKey = "webvna.calsets.v1.nanovna";
const activeCalSetKey = "webvna.activecalset.v1.nanovna";

export function readCalSets(): CalSet[] {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(calSetsKey) ?? "[]");
    if (!Array.isArray(parsed)) return [];
    // One damaged set must not hide the others.
    return parsed.flatMap((o) => {
      try {
        const items = (o.items as { range: CalRange; cal: string }[]).map((i) => {
          if (![i.range.start, i.range.stop, i.range.points].every(Number.isFinite)) throw new Error("bad range");
          return { range: i.range, cal: parseCal(i.cal) };
        });
        return items.length && typeof o.id === "string"
          ? [{ id: o.id, name: String(o.name), created: String(o.created), power: Number(o.power), items }] : [];
      } catch { return []; }
    });
  } catch { return []; }
}

export function writeCalSets(sets: CalSet[]): boolean {
  try {
    localStorage.setItem(calSetsKey, JSON.stringify(sets.map((s) => ({ ...s, items: s.items.map((i) => ({ range: i.range, cal: serializeCal(i.cal) })) }))));
    return true;
  } catch { return false; }
}

/** A many-band calibration in progress, kept so that reloading the page does not lose the readings. */
const calDraftKey = "webvna.caldraft.v1.nanovna";
export const readCalDraft = (): string | null => { try { return localStorage.getItem(calDraftKey); } catch { return null; } };
export function writeCalDraft(text: string | null): boolean {
  try { if (text) localStorage.setItem(calDraftKey, text); else localStorage.removeItem(calDraftKey); return true; } catch { return false; }
}

export const readActiveCalSet = (): string | null => { try { return localStorage.getItem(activeCalSetKey); } catch { return null; } };
export function writeActiveCalSet(id: string | null) {
  try { if (id) localStorage.setItem(activeCalSetKey, id); else localStorage.removeItem(activeCalSetKey); } catch { /* storage unavailable */ }
}
