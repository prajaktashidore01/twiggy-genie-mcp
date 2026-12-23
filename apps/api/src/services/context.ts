// What's going on around the user right now, for suggestions (bonus): the meal time in India
// and the current weather in their city (Open-Meteo: free, no key). Weather is optional:
// if the service is slow or down, Genie just doesn't mention it.
import { config } from "../config.js";
import { userPoint } from "../domain/eta.js";
import type { User } from "../domain/types.js";

export type MealTime = "breakfast" | "lunch" | "evening snacks" | "dinner" | "late night";

export interface Weather {
  temperature_c: number;
  condition: string;
  is_raining: boolean;
  is_hot: boolean;
  is_cold: boolean;
}

/** Meal time from the hour in India (IST). */
export function mealTime(now = new Date()): { meal_time: MealTime; local_time: string } {
  const local = new Date(now.getTime() + 330 * 60_000); // IST = UTC+5:30
  const hour = local.getUTCHours();
  const meal: MealTime = hour >= 5 && hour < 11 ? "breakfast" : hour < 16 && hour >= 11 ? "lunch" : hour >= 16 && hour < 19 ? "evening snacks" : hour >= 19 && hour < 23 ? "dinner" : "late night";
  return { meal_time: meal, local_time: `${String(hour).padStart(2, "0")}:${String(local.getUTCMinutes()).padStart(2, "0")}` };
}

// WMO weather codes used by Open-Meteo
function describe(code: number): string {
  if (code === 0) return "clear";
  if (code <= 3) return "partly cloudy";
  if (code <= 48) return "foggy";
  if (code <= 57) return "drizzle";
  if (code <= 67) return "rain";
  if (code <= 77) return "snow";
  if (code <= 82) return "rain showers";
  return "thunderstorm";
}

const cache = new Map<string, { at: number; weather: Weather | null }>();
const CACHE_MS = 30 * 60_000;
const FAILED_CACHE_MS = 60_000; // one slow answer shouldn't hide the weather for half an hour

export type FetchLike = (url: string, init?: { signal?: AbortSignal }) => Promise<{ ok: boolean; json(): Promise<unknown> }>;

export async function currentWeather(lat: number, lng: number, fetcher: FetchLike = fetch as FetchLike, now = Date.now()): Promise<Weather | null> {
  const key = `${lat.toFixed(2)},${lng.toFixed(2)}`;
  const hit = cache.get(key);
  if (hit && now - hit.at < (hit.weather ? CACHE_MS : FAILED_CACHE_MS)) return hit.weather;
  let weather: Weather | null = null;
  try {
    const url = `https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lng}&current=temperature_2m,weather_code,precipitation`;
    const res = await fetcher(url, { signal: AbortSignal.timeout(2500) });
    if (res.ok) {
      const data = (await res.json()) as { current?: { temperature_2m?: number; weather_code?: number; precipitation?: number } };
      const c = data.current;
      if (c && typeof c.temperature_2m === "number" && typeof c.weather_code === "number") {
        const condition = describe(c.weather_code);
        weather = {
          temperature_c: Math.round(c.temperature_2m),
          condition,
          is_raining: /rain|drizzle|thunder/.test(condition) || (c.precipitation ?? 0) > 0.2,
          is_hot: c.temperature_2m >= 33,
          is_cold: c.temperature_2m <= 15,
        };
      }
    }
  } catch {
    weather = null; // slow or down: no weather this time
  }
  cache.set(key, { at: now, weather });
  return weather;
}

export async function userContext(user: User, now = new Date(), fetcher?: FetchLike) {
  const point = userPoint(user);
  const weather = config.weatherEnabled && point.lat != null && point.lng != null ? await currentWeather(point.lat, point.lng, fetcher, now.getTime()) : null;
  return { city: user.city, ...mealTime(now), weather };
}

/** For tests. */
export function clearWeatherCache() {
  cache.clear();
}
