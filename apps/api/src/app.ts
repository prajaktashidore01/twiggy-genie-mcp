import cors from "cors";
import express, { type Express } from "express";
import type { Db } from "./db/client.js";
import { apiRouter, errorHandler } from "./http/routes.js";
import { mountMcp } from "./mcp/server.js";

export function createApp(db: Db): Express {
  const app = express();
  app.disable("x-powered-by");
  app.set("trust proxy", 1); // behind Render/Fly/Vercel proxies, for rate limiting by real IP
  // CORS is open on purpose: auth is a bearer token (no cookies), so another site can't act
  // as a user, and browser-based MCP clients such as MCP Inspector must be able to connect.
  app.use(
    cors({
      origin: true,
      // MCP clients read these headers
      exposedHeaders: ["Mcp-Session-Id", "WWW-Authenticate"],
      allowedHeaders: ["Content-Type", "Authorization", "Mcp-Session-Id", "Mcp-Protocol-Version", "Last-Event-ID"],
    }),
  );
  app.use((_req, res, next) => {
    // A JSON API: no sniffing, no framing, no referrers leaking token-bearing URLs.
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader("Referrer-Policy", "no-referrer");
    next();
  });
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

  // MCP clients that get a 401 look for OAuth here. This server uses plain bearer tokens,
  // so answer in JSON with how to get one instead of an HTML error page.
  app.all(["/.well-known/oauth-authorization-server", "/.well-known/oauth-protected-resource", "/.well-known/openid-configuration", "/register", "/authorize", "/token"], (_req, res) => {
    res.status(404).json({
      error: {
        code: "NO_OAUTH",
        message: "This server uses bearer tokens, not OAuth. Get one from POST /api/eval/token or POST /api/auth/login and send Authorization: Bearer <token>.",
      },
    });
  });
  app.use((req, res) => {
    res.status(404).json({ error: { code: "NOT_FOUND", message: `No route for ${req.method} ${req.path}.` } });
  });
  app.use(errorHandler);
  return app;
}
