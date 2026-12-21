// Closed restaurants can't take orders (M2). Opening hours are in India time (IST).
import { config } from "../config.js";

/** Minutes since midnight in IST for the given moment. */
export function istMinutes(now: Date): number {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Kolkata",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(now);
  const hour = Number(parts.find((p) => p.type === "hour")?.value ?? 0);
  const minute = Number(parts.find((p) => p.type === "minute")?.value ?? 0);
  return hour * 60 + minute;
}

function parseClock(value: string): number | null {
  const match = /^(\d{1,2}):(\d{2})/.exec(value.trim());
  if (!match) return null;
  return Number(match[1]) * 60 + Number(match[2]);
}

export interface OpenState {
  open: boolean;
  reason?: string;
}

/**
 * is_open = false always means closed. Opening hours count only when enforceHours is true
 * (ENFORCE_OPEN_HOURS), because most kitchens close at 23:00 and tests may run at night.
 */
export function openState(
  restaurant: { is_open: boolean; opens_at: string | null; closes_at: string | null },
  now: Date = new Date(),
  enforceHours = config.enforceOpenHours,
): OpenState {
  if (!restaurant.is_open) return { open: false, reason: "The restaurant is closed today and can't take orders." };
  if (!enforceHours || !restaurant.opens_at || !restaurant.closes_at) return { open: true };
  const opens = parseClock(restaurant.opens_at);
  const closes = parseClock(restaurant.closes_at);
  if (opens === null || closes === null) return { open: true };
  const t = istMinutes(now);
  // Handles late-night kitchens such as 18:00 to 02:00 that close after midnight.
  const open = opens <= closes ? t >= opens && t < closes : t >= opens || t < closes;
  return open
    ? { open: true }
    : { open: false, reason: `The restaurant is closed now. It's open ${restaurant.opens_at} to ${restaurant.closes_at} IST.` };
}
