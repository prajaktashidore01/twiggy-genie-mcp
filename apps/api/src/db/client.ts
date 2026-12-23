// One small database interface used by every service.
// - Production: Postgres (Neon / Supabase) through node-postgres, when DATABASE_URL is set.
// - Local dev and tests: PGlite, a real Postgres compiled to WebAssembly that runs inside Node,
//   so the project works with zero setup and the SQL is identical in both places.
import { readFile } from "node:fs/promises";
import { mkdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import pg from "pg";
import { config } from "../config.js";

export interface Queryable {
  query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]>;
}

export interface Db extends Queryable {
  /** Runs fn inside one transaction: everything commits together or nothing does. */
  tx<T>(fn: (q: Queryable) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

function fromPglite(pglite: PGlite): Db {
  return {
    async query<T>(sql: string, params: unknown[] = []) {
      const result = await pglite.query<T>(sql, params);
      return result.rows;
    },
    async tx<T>(fn: (q: Queryable) => Promise<T>) {
      return pglite.transaction(async (t) =>
        fn({
          async query<R>(sql: string, params: unknown[] = []) {
            return (await t.query<R>(sql, params)).rows;
          },
        }),
      );
    },
    close: () => pglite.close(),
  };
}

function fromPool(pool: pg.Pool): Db {
  // An idle connection can be closed by the server (Neon does it when it sleeps or restarts).
  // Without this listener Node treats that as an uncaught error and the whole API exits; with
  // it, the pool drops that connection and opens a new one for the next query.
  pool.on("error", (error) => console.warn("[db] idle connection closed:", error.message));
  return {
    async query<T>(sql: string, params: unknown[] = []) {
      const result = await pool.query(sql, params);
      return result.rows as T[];
    },
    async tx<T>(fn: (q: Queryable) => Promise<T>) {
      const client = await pool.connect();
      // Same for a connection that drops between two queries of a transaction: the next query
      // rejects normally, and release(broken) below throws the connection away.
      let broken: Error | undefined;
      const onError = (error: Error) => {
        broken = error;
      };
      client.on("error", onError);
      try {
        await client.query("BEGIN");
        const value = await fn({
          async query<R>(sql: string, params: unknown[] = []) {
            return (await client.query(sql, params)).rows as R[];
          },
        });
        await client.query("COMMIT");
        return value;
      } catch (error) {
        // Keep the original error even when the connection is gone and ROLLBACK fails too.
        await client.query("ROLLBACK").catch((e: Error) => {
          broken = e;
        });
        throw error;
      } finally {
        client.off("error", onError);
        client.release(broken);
      }
    },
    close: () => pool.end(),
  };
}

/** memory = true gives a throwaway in-memory database (used by tests). */
export async function openDb(options: { memory?: boolean } = {}): Promise<Db> {
  let db: Db;
  if (options.memory) {
    db = fromPglite(new PGlite());
  } else if (config.databaseUrl) {
    const needsSsl = !/localhost|127\.0\.0\.1/.test(config.databaseUrl);
    db = fromPool(
      new pg.Pool({
        connectionString: config.databaseUrl,
        ssl: needsSsl ? { rejectUnauthorized: false } : undefined,
        max: 5,
        connectionTimeoutMillis: 15_000, // a clear error instead of a request that hangs forever
      }),
    );
  } else {
    await mkdir(config.pgliteDir, { recursive: true });
    db = fromPglite(new PGlite(config.pgliteDir));
  }
  await migrate(db);
  return db;
}

/** Creates the tables if they don't exist. schema.sql is safe to run on every start. */
export async function migrate(db: Db): Promise<void> {
  const file = fileURLToPath(new URL("./schema.sql", import.meta.url));
  const sql = await readFile(file, "utf8");
  // Run statement by statement so it works the same on node-postgres and PGlite.
  for (const statement of sql.split(/;\s*$/m)) {
    const trimmed = statement.trim();
    if (trimmed) await db.query(trimmed);
  }
}
