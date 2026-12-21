// Turns raw dataset records into our table rows. Dataset field names vary
// (is_veg vs veg vs type, prep_time vs prep_time_min ...), so each field is read
// from a list of likely names. Anything we can't read is reported by the seeder
// instead of being silently guessed.
import type { Dish, FoodType, Restaurant } from "../domain/types.js";
import { normalizeAllergens } from "../domain/guardrails.js";

type Raw = Record<string, unknown>;

function pick(raw: Raw, ...keys: string[]): unknown {
  for (const key of keys) {
    if (key.includes(".")) {
      const [head, tail] = key.split(".", 2);
      const inner = raw[head];
      if (inner && typeof inner === "object" && tail in (inner as Raw)) {
        const value = (inner as Raw)[tail];
        if (value !== undefined && value !== null && value !== "") return value;
      }
    } else if (raw[key] !== undefined && raw[key] !== null && raw[key] !== "") {
      return raw[key];
    }
  }
  return undefined;
}

function text(value: unknown, fallback = ""): string {
  return value === undefined || value === null ? fallback : String(value).trim();
}

function number(value: unknown): number | null {
  if (value === undefined || value === null || value === "") return null;
  const n = typeof value === "number" ? value : Number(String(value).replace(/[^\d.-]/g, ""));
  return Number.isFinite(n) ? n : null;
}

function bool(value: unknown, fallback: boolean): boolean {
  if (typeof value === "boolean") return value;
  if (typeof value === "number") return value !== 0;
  const s = text(value).toLowerCase();
  if (["true", "yes", "y", "1", "open"].includes(s)) return true;
  if (["false", "no", "n", "0", "closed"].includes(s)) return false;
  return fallback;
}

function list(value: unknown): string[] {
  if (Array.isArray(value)) return value.map((v) => text(v)).filter(Boolean);
  const s = text(value);
  if (!s || ["none", "nil", "-", "[]", "n/a"].includes(s.toLowerCase())) return [];
  // CSV columns sometimes hold JSON arrays: '["peanut","dairy"]'
  if (s.startsWith("[")) {
    try {
      return list(JSON.parse(s));
    } catch {
      /* fall through to splitting */
    }
  }
  return s.split(/[,;|/]/).map((v) => v.trim()).filter(Boolean);
}

function foodType(raw: Raw): FoodType {
  const direct = pick(raw, "food_type", "type", "veg_nonveg", "diet", "veg_type", "category_type");
  if (direct !== undefined) {
    const s = text(direct).toLowerCase().replace(/[\s_-]/g, "");
    if (["egg", "eggetarian", "containsegg"].includes(s)) return "egg";
    if (["nonveg", "nonvegetarian", "meat"].includes(s)) return "nonveg";
    if (["veg", "vegetarian", "vegan", "jain", "pureveg"].includes(s)) return "veg";
  }
  const isVeg = pick(raw, "is_veg", "veg", "vegetarian", "isVeg");
  if (isVeg !== undefined) {
    const s = text(isVeg).toLowerCase();
    if (s === "egg") return "egg";
    return bool(isVeg, false) ? "veg" : "nonveg";
  }
  // Unknown: treat as non-veg so a vegetarian is never served it by mistake.
  return "nonveg";
}

function spice(value: unknown): number {
  const n = number(value);
  if (n !== null) return Math.max(0, Math.min(5, Math.round(n)));
  const s = text(value).toLowerCase();
  const words: Record<string, number> = { none: 0, "no spice": 0, mild: 1, low: 1, medium: 2, moderate: 2, hot: 3, spicy: 3, "very hot": 4, "very spicy": 4, "extra hot": 5, fiery: 5 };
  return words[s] ?? 0;
}

function hours(raw: Raw): { opens_at: string | null; closes_at: string | null } {
  const opens = pick(raw, "opens_at", "open_time", "opening_time", "hours.open", "timings.open");
  const closes = pick(raw, "closes_at", "close_time", "closing_time", "hours.close", "timings.close");
  if (opens && closes) return { opens_at: text(opens), closes_at: text(closes) };
  const range = text(pick(raw, "opening_hours", "hours", "timings", "open_hours"));
  const match = /(\d{1,2}:\d{2})\s*(?:-|–|to)\s*(\d{1,2}:\d{2})/.exec(range);
  return match ? { opens_at: match[1], closes_at: match[2] } : { opens_at: null, closes_at: null };
}

export type RestaurantRow = Omit<Restaurant, never> & { raw: Raw };
export type DishRow = Dish & { raw: Raw };

export function normalizeRestaurant(raw: Raw): RestaurantRow {
  const id = text(pick(raw, "id", "restaurant_id", "rid", "_id"));
  if (!id) throw new Error(`restaurant without an id: ${JSON.stringify(raw).slice(0, 120)}`);
  const { opens_at, closes_at } = hours(raw);
  const cuisines = list(pick(raw, "cuisines", "cuisine", "cuisine_types"));
  return {
    id,
    name: text(pick(raw, "name", "restaurant_name", "title"), id),
    city: text(pick(raw, "city", "location.city", "address.city")),
    area: text(pick(raw, "area", "locality", "neighbourhood", "neighborhood", "location.area", "location.locality")),
    cuisines,
    lat: number(pick(raw, "lat", "latitude", "location.lat", "location.latitude", "coordinates.lat")),
    lng: number(pick(raw, "lng", "lon", "long", "longitude", "location.lng", "location.lon", "location.longitude", "coordinates.lng")),
    rating: number(pick(raw, "rating", "avg_rating", "stars")),
    pure_veg: bool(pick(raw, "pure_veg", "is_pure_veg", "veg_only"), false),
    opens_at,
    closes_at,
    is_open: bool(pick(raw, "is_open", "open", "status", "isOpen"), true),
    description: text(pick(raw, "description", "about", "tagline", "bio")),
    raw,
  };
}

export function normalizeDish(raw: Raw, restaurantId?: string): DishRow {
  const id = text(pick(raw, "id", "dish_id", "item_id", "_id"));
  const rid = text(pick(raw, "restaurant_id", "rid", "restaurant")) || restaurantId || "";
  if (!id) throw new Error(`dish without an id: ${JSON.stringify(raw).slice(0, 120)}`);
  if (!rid) throw new Error(`dish ${id} has no restaurant_id`);
  const price = number(pick(raw, "price", "price_inr", "cost", "mrp"));
  if (price === null) throw new Error(`dish ${id} has no price`);
  return {
    id,
    restaurant_id: rid,
    name: text(pick(raw, "name", "dish_name", "title"), id),
    description: text(pick(raw, "description", "desc", "details")),
    cuisine: text(pick(raw, "cuisine")),
    category: text(pick(raw, "category", "course", "section")),
    food_type: foodType(raw),
    jain_friendly: bool(pick(raw, "jain_friendly", "is_jain", "jain", "jain_option"), false),
    spice_level: spice(pick(raw, "spice_level", "spice", "spiciness", "heat")),
    allergens: normalizeAllergens(list(pick(raw, "allergens", "allergen", "contains"))),
    price: Math.round(price),
    prep_minutes: Math.max(0, Math.round(number(pick(raw, "prep_time", "prep_time_min", "prep_time_mins", "prep_minutes", "preparation_time")) ?? 15)),
    rating: number(pick(raw, "rating", "avg_rating")),
    is_available: bool(pick(raw, "is_available", "available", "in_stock"), true),
    raw,
  };
}
