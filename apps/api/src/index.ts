import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createApp } from "./app.js";
import { config } from "./config.js";
import { openDb } from "./db/client.js";
import { loadDataset, seedDatabase } from "./seed/seed.js";
import { startSimulator } from "./services/orders.js";

const db = await openDb();

// First start on an empty database (e.g. a new Neon project): load the dataset in data/.
// Later starts skip this, so restarts never touch users, carts or orders.
const [{ count }] = await db.query<{ count: number }>("SELECT count(*)::int AS count FROM restaurants");
let restaurants = count;
if (count === 0) {
  const dataDir = fileURLToPath(new URL("../../../data", import.meta.url));
  if (existsSync(dataDir)) {
    const result = await seedDatabase(db, await loadDataset(dataDir));
    restaurants = result.restaurants;
    console.log(`Empty database: seeded ${result.restaurants} restaurants and ${result.dishes} dishes`);
  } else {
    console.warn("No restaurants and no data/ folder. Run `npm run seed`.");
  }
}

const app = createApp(db);
const stopSimulator = startSimulator(db);
const server = app.listen(config.port, () => {
  console.log(`Twiggy API on ${config.publicUrl}  (REST: /api, MCP: /mcp, ${restaurants} restaurants)`);
});

async function shutdown() {
  stopSimulator();
  server.close();
  await db.close();
  process.exit(0);
}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
