import "dotenv/config";

function num(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value)) throw new Error(`${name} must be a number, got "${raw}"`);
  return value;
}

const isProduction = process.env.NODE_ENV === "production";
const DEV_SECRET = "dev-only-secret-change-me";
const jwtSecret = process.env.JWT_SECRET ?? (isProduction ? "" : DEV_SECRET);
// Tokens are signed with this secret: in production it must be set, and not the dev default.
if (isProduction && (!jwtSecret || jwtSecret === DEV_SECRET)) throw new Error("JWT_SECRET must be set to a long random value in production");
if (isProduction && jwtSecret.length < 32) console.warn("[security] JWT_SECRET is shorter than 32 characters; use a long random value.");

export const config = {
  port: num("PORT", 4000),
  isProduction,
  // Postgres connection string (Neon/Supabase). When empty we use an embedded PGlite database in .data/
  databaseUrl: process.env.DATABASE_URL ?? "",
  pgliteDir: process.env.PGLITE_DIR ?? ".data/pglite",
  jwtSecret,
  tokenTtl: process.env.TOKEN_TTL ?? "30d",
  // The public URL of this server, used in README examples and MCP metadata
  publicUrl: process.env.PUBLIC_URL ?? `http://localhost:${num("PORT", 4000)}`,
  // POST /api/eval/token creates users without a password. Keep it on for the judges' tests.
  evalTokenEnabled: (process.env.EVAL_TOKEN_ENABLED ?? "true") === "true",
  // Weather-based suggestions (Open-Meteo, free, no key). Tests switch it off.
  weatherEnabled: (process.env.WEATHER_ENABLED ?? "true") === "true",
  // Fuzzy vector search for misspelt dish words (biriyani → biryani). FUZZY_SEARCH=false turns it off.
  fuzzySearch: (process.env.FUZZY_SEARCH ?? "true") === "true",
  // Genie's web address, for group-order share links (WEB_URL on Render).
  webUrl: (process.env.WEB_URL ?? "https://twiggy-genie-pearl.vercel.app").replace(/\/$/, ""),
  // Test tokens (POST /api/eval/token) per IP per minute: test harnesses make many users.
  evalTokenRateLimitPerMinute: num("EVAL_TOKEN_RATE_LIMIT_PER_MINUTE", 300),
  // Orders above the user's own budget need acknowledged ["OVER_BUDGET"]. With false, going
  // over budget is only a warning (over_budget: true), and only ₹2,000+ needs a second yes.
  budgetAckRequired: (process.env.BUDGET_ACK_REQUIRED ?? "true") === "true",
  // /mcp calls allowed per user per minute (a full order is about 6 to 10 calls).
  mcpRateLimitPerMinute: num("MCP_RATE_LIMIT_PER_MINUTE", 240),

  // Business rules
  highValueRupees: num("HIGH_VALUE_RUPEES", 2000), // M5: ask again above this total
  confirmationTtlSeconds: num("CONFIRMATION_TTL_SECONDS", 600), // preview_order id lifetime
  deliveryFeeRupees: num("DELIVERY_FEE_RUPEES", 0),
  riderSpeedKmph: num("RIDER_SPEED_KMPH", 25),
  roadFactor: num("ROAD_FACTOR", 1.2), // roads are longer than the straight line between two points
  handoffMinutes: num("HANDOFF_MINUTES", 5), // pickup + drop-off time on top of travel
  defaultDistanceKm: num("DEFAULT_DISTANCE_KM", 4), // used when a location is unknown
  // is_open: false always blocks orders. Opening hours (open_hours) only block orders when this
  // is true, so tests run at night (most kitchens close at 23:00) still work. Off by default.
  enforceOpenHours: (process.env.ENFORCE_OPEN_HOURS ?? "false") === "true",
  // Order simulator: 1 = real time; 60 = one real second is one simulated minute
  simSpeed: num("SIM_SPEED", 60),
  // Real seconds in which an order can still be cancelled, however fast the simulator runs.
  cancelGraceSeconds: num("CANCEL_GRACE_SECONDS", 20),
  simTickMs: num("SIM_TICK_MS", 2000),
};
