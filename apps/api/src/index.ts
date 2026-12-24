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
const onListening = () => console.log(`Twiggy API on ${config.publicUrl}  (REST: /api, MCP: /mcp, ${restaurants} restaurants)`);
// Render's proxy reaches the app over IPv4 only.
const server = process.env.RENDER ? app.listen(config.port, "0.0.0.0", onListening) : app.listen(config.port, onListening);
// Node closes idle connections after 5 seconds by default. A proxy that reuses one at that moment
// gets a dead connection and answers 502. Render recommends 120 seconds.
server.keepAliveTimeout = 120_000;
server.headersTimeout = 121_000;

let stopping = false;
async function shutdown(signal: string) {
  if (stopping) return;
  stopping = true;
  console.log(`${signal} received after ${Math.round(process.uptime())}s: shutting down`);
  // Never linger half-closed (port shut, process alive) if a connection won't finish.
  setTimeout(() => process.exit(0), 5000).unref();
  stopSimulator();
  server.close();
  await db.close().catch((error: Error) => console.warn("closing the database failed:", error.message));
  process.exit(0);
}
process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));

// Say why before exiting, so the host's log explains a restart.
process.on("uncaughtException", (error) => {
  console.error("Fatal error, exiting so the host restarts the server:", error);
  process.exit(1);
});
process.on("exit", (code) => console.log(`Process exit, code ${code}`));
