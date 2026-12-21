// Loads restaurants and dishes into the database.
//   npm run seed                      -> reads data/ at the repo root (the unzipped dataset)
//   npm run seed -- --sample          -> reads the small sample in src/seed/sample
//   npm run seed -- --dir path/to/dir -> reads another folder
// Accepts JSON (array, or { restaurants: [...] }) or CSV. Dishes may be a separate file
// or nested inside each restaurant as "menu" / "dishes".
import { readdir, readFile, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { Db } from "../db/client.js";
import { normalizeDish, normalizeRestaurant, type DishRow, type RestaurantRow } from "./normalize.js";

type Raw = Record<string, unknown>;

/** Minimal CSV parser: handles quoted fields, commas and newlines inside quotes. */
export function parseCsv(content: string): Raw[] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  for (let i = 0; i < content.length; i++) {
    const ch = content[i];
    if (quoted) {
      if (ch === '"' && content[i + 1] === '"') {
        field += '"';
        i++;
      } else if (ch === '"') quoted = false;
      else field += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ",") {
      row.push(field);
      field = "";
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && content[i + 1] === "\n") i++;
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
    } else field += ch;
  }
  if (field || row.length) {
    row.push(field);
    rows.push(row);
  }
  const [header, ...body] = rows.filter((r) => r.some((cell) => cell.trim() !== ""));
  if (!header) return [];
  const keys = header.map((h) => h.trim().replace(/^\uFEFF/, ""));
  return body.map((cells) => Object.fromEntries(keys.map((k, i) => [k, cells[i] ?? ""])));
}

async function readRecords(file: string): Promise<Raw[]> {
  const content = await readFile(file, "utf8");
  if (file.endsWith(".csv")) return parseCsv(content);
  const parsed = JSON.parse(content);
  if (Array.isArray(parsed)) return parsed;
  // { "restaurants": [...] } or { "data": [...] }
  const firstArray = Object.values(parsed).find(Array.isArray);
  return (firstArray as Raw[]) ?? [];
}

async function findFiles(dir: string): Promise<string[]> {
  const out: string[] = [];
  for (const entry of await readdir(dir)) {
    const path = join(dir, entry);
    if ((await stat(path)).isDirectory()) out.push(...(await findFiles(path)));
    else if (/\.(json|csv)$/i.test(entry)) out.push(path);
  }
  return out;
}

export interface Dataset {
  restaurants: RestaurantRow[];
  dishes: DishRow[];
}

/** Reads a dataset folder. Prefers JSON over CSV when both exist. */
export async function loadDataset(dir: string): Promise<Dataset> {
  const files = await findFiles(dir);
  const choose = (pattern: RegExp) =>
    files.find((f) => pattern.test(f) && f.endsWith(".json")) ?? files.find((f) => pattern.test(f) && f.endsWith(".csv"));
  const restaurantFile = choose(/restaurant/i);
  const dishFile = choose(/dish|menu|item/i);
  if (!restaurantFile) throw new Error(`No restaurants file (json/csv) found in ${dir}`);

  const rawRestaurants = await readRecords(restaurantFile);
  const restaurants = rawRestaurants.map(normalizeRestaurant);
  const dishes: DishRow[] = [];

  // Dishes nested inside restaurants
  rawRestaurants.forEach((raw, i) => {
    const nested = raw.menu ?? raw.dishes ?? raw.items;
    if (Array.isArray(nested)) nested.forEach((d) => dishes.push(normalizeDish(d as Raw, restaurants[i].id)));
  });
  if (dishFile && dishFile !== restaurantFile) {
    for (const raw of await readRecords(dishFile)) dishes.push(normalizeDish(raw));
  }
  return { restaurants, dishes };
}

/** Loads restaurants and dishes (insert or update). Carts are emptied, past orders are kept. */
export async function seedDatabase(db: Db, data: Dataset): Promise<{ restaurants: number; dishes: number; skipped: string[] }> {
  const known = new Set(data.restaurants.map((r) => r.id));
  const skipped: string[] = [];
  const dishes = data.dishes.filter((d) => {
    if (known.has(d.restaurant_id)) return true;
    skipped.push(`${d.id} (unknown restaurant ${d.restaurant_id})`);
    return false;
  });

  await db.tx(async (q) => {
    await q.query("DELETE FROM cart_items");
    await q.query("UPDATE carts SET restaurant_id = NULL, version = version + 1");
    // Orders keep their own copy of items, so dishes can be replaced safely.
    await q.query("DELETE FROM dishes WHERE NOT (id = ANY($1::text[]))", [dishes.map((d) => d.id)]);
    for (const r of data.restaurants) {
      await q.query(
        `INSERT INTO restaurants (id, name, city, area, cuisines, lat, lng, rating, pure_veg, opens_at, closes_at, is_open, description, raw)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
         ON CONFLICT (id) DO UPDATE SET name=$2, city=$3, area=$4, cuisines=$5, lat=$6, lng=$7, rating=$8, pure_veg=$9,
           opens_at=$10, closes_at=$11, is_open=$12, description=$13, raw=$14`,
        [r.id, r.name, r.city, r.area, r.cuisines, r.lat, r.lng, r.rating, r.pure_veg, r.opens_at, r.closes_at, r.is_open, r.description, JSON.stringify(r.raw)],
      );
    }
    for (const d of dishes) {
      await q.query(
        `INSERT INTO dishes (id, restaurant_id, name, description, cuisine, category, food_type, jain_friendly, spice_level, allergens, price, prep_minutes, rating, is_available, raw)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)
         ON CONFLICT (id) DO UPDATE SET restaurant_id=$2, name=$3, description=$4, cuisine=$5, category=$6, food_type=$7,
           jain_friendly=$8, spice_level=$9, allergens=$10, price=$11, prep_minutes=$12, rating=$13, is_available=$14, raw=$15`,
        [d.id, d.restaurant_id, d.name, d.description, d.cuisine, d.category, d.food_type, d.jain_friendly, d.spice_level, d.allergens, d.price, d.prep_minutes, d.rating, d.is_available, JSON.stringify(d.raw)],
      );
    }
  });
  return { restaurants: data.restaurants.length, dishes: dishes.length, skipped };
}

export const SAMPLE_DIR = fileURLToPath(new URL("./sample", import.meta.url));

// Run directly: npm run seed
const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const { openDb } = await import("../db/client.js");
  const args = process.argv.slice(2);
  const dirFlag = args.indexOf("--dir");
  const dir = args.includes("--sample")
    ? SAMPLE_DIR
    : dirFlag >= 0
      ? resolve(args[dirFlag + 1])
      : fileURLToPath(new URL("../../../../data", import.meta.url));
  const db = await openDb();
  try {
    const data = await loadDataset(dir);
    const result = await seedDatabase(db, data);
    console.log(`Seeded ${result.restaurants} restaurants and ${result.dishes} dishes from ${dir}`);
    if (result.skipped.length) console.warn(`Skipped ${result.skipped.length} dishes:`, result.skipped.slice(0, 10));
  } finally {
    await db.close();
  }
}
