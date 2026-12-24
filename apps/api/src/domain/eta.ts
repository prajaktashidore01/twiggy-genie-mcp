// Delivery ETA = prep time + distance-based travel time (+ a fixed handoff buffer).
import { config } from "../config.js";

export interface Point {
  lat: number | null;
  lng: number | null;
}

/** Great-circle distance in km (haversine). Returns null when either point is unknown. */
export function distanceKm(a: Point, b: Point): number | null {
  if (a.lat == null || a.lng == null || b.lat == null || b.lng == null) return null;
  const R = 6371;
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

export interface Eta {
  distanceKm: number;
  distanceKnown: boolean;
  prepMinutes: number;
  travelMinutes: number;
  totalMinutes: number;
}

export function estimateEta(prepMinutes: number, from: Point, to: Point): Eta {
  const measured = distanceKm(from, to);
  const km = measured ?? config.defaultDistanceKm;
  // Road distance is longer than a straight line (ROAD_FACTOR, 1.2 by default).
  const roadKm = km * config.roadFactor;
  const travelMinutes = Math.ceil((roadKm / config.riderSpeedKmph) * 60) + config.handoffMinutes;
  const prep = Math.max(0, Math.round(prepMinutes));
  return {
    distanceKm: Math.round(km * 10) / 10,
    distanceKnown: measured !== null,
    prepMinutes: prep,
    travelMinutes,
    totalMinutes: prep + travelMinutes,
  };
}

/** A cart is ready when its slowest dish is ready (kitchens cook dishes in parallel). */
export function cartPrepMinutes(prepTimes: number[]): number {
  return prepTimes.length ? Math.max(...prepTimes) : 0;
}

// City centres, used when a user has a city but no exact coordinates.
export const CITY_CENTRES: Record<string, { lat: number; lng: number }> = {
  bengaluru: { lat: 12.9716, lng: 77.5946 },
  bangalore: { lat: 12.9716, lng: 77.5946 },
  mumbai: { lat: 19.076, lng: 72.8777 },
  delhi: { lat: 28.6139, lng: 77.209 },
  "new delhi": { lat: 28.6139, lng: 77.209 },
  hyderabad: { lat: 17.385, lng: 78.4867 },
  chennai: { lat: 13.0827, lng: 80.2707 },
  pune: { lat: 18.5204, lng: 73.8567 },
  kolkata: { lat: 22.5726, lng: 88.3639 },
  gurugram: { lat: 28.4595, lng: 77.0266 },
  ahmedabad: { lat: 23.0225, lng: 72.5714 },
};

// Other names for the dataset's cities, so "Bangalore" finds Bengaluru's restaurants.
const CITY_ALIASES: Record<string, string> = {
  bangalore: "bengaluru", bengalooru: "bengaluru", bombay: "mumbai", "new delhi": "delhi", "delhi ncr": "delhi", madras: "chennai", poona: "pune", calcutta: "kolkata", gurgaon: "gurugram",
};

export function canonicalCity(city: string): string {
  const key = city.trim().toLowerCase().replace(/\s+/g, " ");
  return CITY_ALIASES[key] ?? key;
}

export function userPoint(user: { lat: number | null; lng: number | null; city: string }): Point {
  if (user.lat != null && user.lng != null) return { lat: user.lat, lng: user.lng };
  return CITY_CENTRES[canonicalCity(user.city)] ?? { lat: null, lng: null };
}

/** Set when the restaurant is in another city than the user (they moved, or searched there). */
export function deliveryNote(restaurant: { name: string; city: string }, user: { city: string }, etaMinutes: number): string | undefined {
  if (!user.city.trim() || !restaurant.city || canonicalCity(restaurant.city) === canonicalCity(user.city)) return undefined;
  return `${restaurant.name} is in ${restaurant.city}, another city from yours (${user.city}), so delivery would take about ${Math.round(etaMinutes / 60)} hours.`;
}
