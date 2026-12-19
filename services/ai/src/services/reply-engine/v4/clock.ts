import { evaluateBusinessHours, type BusinessHoursConfig, type DayKey } from "@chatcenter/shared/src/lib/business-hours";

/**
 * The turn's clock: `now` and the business's hours read in Israel time (spec item 1; the week review found hours
 * computed in UTC: "outside hours, back today 09:30" sent at 10:57 IL). A saved zone other than UTC is kept; UTC or
 * none means Asia/Jerusalem, the platform's market.
 */
export const IL_ZONE = "Asia/Jerusalem" as const;

export interface TurnClock {
  /** ISO with the zone's offset, e.g. 2026-12-19T10:57:00+02:00. */
  nowIso: string;
  /** "Saturday 19.12.2026 10:57" for the prompt. */
  nowText: string;
  zone: string;
  todayHours: string | null;
  openNow: boolean | null;
  nextOpeningIso: string | null;
  /** The week's hours for the prompt, one line a day; null with no hours saved. */
  weekText: string | null;
}

export function zoneOf(cfg: BusinessHoursConfig | null | undefined): string {
  const z = String(cfg?.timezone ?? "").trim();
  return !z || /^(?:utc|gmt|etc\/utc)$/i.test(z) ? IL_ZONE : z;
}

function offsetOf(date: Date, zone: string): string {
  const inZone = new Date(date.toLocaleString("en-US", { timeZone: zone }));
  const inUtc = new Date(date.toLocaleString("en-US", { timeZone: "UTC" }));
  const min = Math.round((inZone.getTime() - inUtc.getTime()) / 60000);
  const sign = min >= 0 ? "+" : "-";
  const a = Math.abs(min);
  return `${sign}${String(Math.floor(a / 60)).padStart(2, "0")}:${String(a % 60).padStart(2, "0")}`;
}

export function isoInZone(date: Date, zone: string): string {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-CA", {
    timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false,
  }).formatToParts(date).map((x) => [x.type, x.value]));
  const hour = String(Number(p.hour) % 24).padStart(2, "0");
  return `${p.year}-${p.month}-${p.day}T${hour}:${p.minute}:${p.second}${offsetOf(date, zone)}`;
}

const DAY_ORDER: DayKey[] = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];

export function turnClock(cfg: BusinessHoursConfig | null | undefined, now: Date = new Date()): TurnClock {
  const zone = zoneOf(cfg);
  const weekday = new Intl.DateTimeFormat("en-US", { timeZone: zone, weekday: "long" }).format(now);
  const date = new Intl.DateTimeFormat("en-GB", { timeZone: zone, day: "2-digit", month: "2-digit", year: "numeric" }).format(now).replace(/\//g, ".");
  const time = new Intl.DateTimeFormat("en-GB", { timeZone: zone, hour: "2-digit", minute: "2-digit", hour12: false }).format(now);
  const base = { nowIso: isoInZone(now, zone), nowText: `${weekday} ${date} ${time}`, zone };
  if (!cfg || !cfg.enabled || !cfg.schedule) return { ...base, todayHours: null, openNow: null, nextOpeningIso: null, weekText: null };
  const state = evaluateBusinessHours({ ...cfg, timezone: zone }, now);
  const todayKey = weekday.toLowerCase() as DayKey;
  const day = (k: DayKey) => { const s = cfg.schedule[k]; return s?.enabled ? `${s.open ?? "00:00"}-${s.close ?? "24:00"}` : "closed"; };
  return {
    ...base,
    todayHours: day(todayKey),
    openNow: state.open,
    nextOpeningIso: state.nextOpening ? isoInZone(state.nextOpening, zone) : null,
    weekText: DAY_ORDER.map((k) => `${k}: ${day(k)}`).join("\n"),
  };
}
