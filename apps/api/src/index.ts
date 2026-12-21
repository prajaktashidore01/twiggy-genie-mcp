import { createApp } from "./app.js";
import { config } from "./config.js";
import { openDb } from "./db/client.js";
import { startSimulator } from "./services/orders.js";

const db = await openDb();
const [{ count }] = await db.query<{ count: number }>("SELECT count(*)::int AS count FROM restaurants");
if (count === 0) console.warn("No restaurants yet. Run `npm run seed` (or `npm run seed -- --sample`).");

const app = createApp(db);
const stopSimulator = startSimulator(db);
const server = app.listen(config.port, () => {
  console.log(`Twiggy API on ${config.publicUrl}  (REST: /api, MCP: /mcp, ${count} restaurants)`);
});

async function shutdown() {
  stopSimulator();
  server.close();
  await db.close();
  process.exit(0);
}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
