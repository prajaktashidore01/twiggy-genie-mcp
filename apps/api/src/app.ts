import cors from "cors";
import express, { type Express } from "express";
import type { Db } from "./db/client.js";
import { apiRouter, errorHandler } from "./http/routes.js";
import { mountMcp } from "./mcp/server.js";

export function createApp(db: Db): Express {
  const app = express();
  app.disable("x-powered-by");
  app.set("trust proxy", 1); // behind Render/Fly/Vercel proxies, for rate limiting by real IP
  app.use(
    cors({
      origin: true,
      // MCP clients read these headers
      exposedHeaders: ["Mcp-Session-Id", "WWW-Authenticate"],
      allowedHeaders: ["Content-Type", "Authorization", "Mcp-Session-Id", "Mcp-Protocol-Version", "Last-Event-ID"],
    }),
  );
  app.use(express.json({ limit: "100kb" }));

  app.get("/", (_req, res) => {
    res.json({
      name: "Twiggy Genie API",
      mcp_endpoint: "/mcp",
      get_a_test_token: 'POST /api/eval/token {"diet":"veg","allergens":["peanut"],"city":"Bengaluru","budget":500}',
    });
  });
  app.use("/api", apiRouter(db));
  mountMcp(app, db);
  app.use(errorHandler);
  return app;
}
