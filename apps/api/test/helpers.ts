import type { AddressInfo } from "node:net";
import { createApp } from "../src/app.js";
import { config } from "../src/config.js";
import { openDb, type Db } from "../src/db/client.js";
import { loadDataset, SAMPLE_DIR, seedDatabase } from "../src/seed/seed.js";

export interface Harness {
  db: Db;
  url: string;
  close(): Promise<void>;
  /** Calls the REST API and returns { status, body }. */
  call(method: string, path: string, token?: string, body?: unknown): Promise<{ status: number; body: any }>;
  /** A fresh user through the judges' contract, POST /api/eval/token. */
  evalToken(profile: Record<string, unknown>): Promise<string>;
}

export async function startHarness(): Promise<Harness> {
  config.weatherEnabled = false; // no network in tests
  const db = await openDb({ memory: true });
  await seedDatabase(db, await loadDataset(SAMPLE_DIR));
  const server = createApp(db).listen(0);
  await new Promise((resolve) => server.once("listening", resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const call: Harness["call"] = async (method, path, token, body) => {
    const response = await fetch(url + path, {
      method,
      headers: {
        "Content-Type": "application/json",
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) : null };
  };

  return {
    db,
    url,
    call,
    async evalToken(profile) {
      const { status, body } = await call("POST", "/api/eval/token", undefined, profile);
      if (status !== 201) throw new Error(`eval token failed: ${status} ${JSON.stringify(body)}`);
      return body.token;
    },
    async close() {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
      await db.close();
    },
  };
}
