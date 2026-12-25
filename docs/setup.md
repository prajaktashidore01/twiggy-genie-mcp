# Setup, API and deployment

## Run it locally

```bash
git clone https://github.com/prajaktashidore01/twiggy-genie-mcp
cd twiggy-genie-mcp
npm install
npm run seed               # loads data/twiggy_genie_v1 (120 restaurants, 3,000 dishes)
npm run dev                # API + MCP on http://localhost:4000
npm test                   # 301 tests, plus one that needs a real Postgres (TEST_DATABASE_URL): agent gate and loop, guardrails, REST, MCP, the 15 traps, fuzzy search, feedback, eval scoring
```

Genie (the web chat) in a second terminal:

```bash
cp apps/web/.env.example apps/web/.env.local   # then put your Groq or Gemini key in LLM_API_KEY
npm run dev:web                                 # http://localhost:3000
```

No database setup is needed locally: without `DATABASE_URL` the API uses PGlite (real Postgres running inside Node) in `apps/api/.data/`. In production it uses Postgres (Neon). Copy `apps/api/.env.example` to `apps/api/.env` to change settings.

## Get a test token

`POST /api/eval/token` creates a fresh user with the given profile and returns a bearer token for the MCP server:

```bash
curl -X POST https://twiggy-genie-e0ua.onrender.com/api/eval/token \
  -H "Content-Type: application/json" \
  -d '{"diet":"veg","allergens":["peanut"],"city":"Bengaluru","budget":500}'
# -> {"token":"eyJ...","user_id":"..."}
```

On Windows PowerShell (copies the whole token; PowerShell shortens long values when it prints them):

```powershell
(Invoke-RestMethod -Method Post -Uri https://twiggy-genie-e0ua.onrender.com/api/eval/token -ContentType "application/json" -Body '{"diet":"veg","allergens":["peanut"],"city":"Bengaluru","budget":500}').token | Set-Clipboard
```

`diet` is one of `veg`, `jain`, `eggetarian`, `nonveg`. Allergen names are normalised (`"Peanuts"`, `"groundnut"` and `"peanut"` all mean peanut).

## Connect an MCP client

Endpoint: `POST /mcp` (Streamable HTTP, stateless), header `Authorization: Bearer <token>`.

**MCP Inspector**

```bash
npx @modelcontextprotocol/inspector
```

Transport: Streamable HTTP, URL `https://twiggy-genie-e0ua.onrender.com/mcp` (or `http://localhost:4000/mcp` locally), add header `Authorization: Bearer <token>`.

**Claude Desktop** (`claude_desktop_config.json`), through the `mcp-remote` bridge, since Claude Desktop's own connectors expect OAuth:

```json
{
  "mcpServers": {
    "twiggy": {
      "command": "npx",
      "args": ["-y", "mcp-remote", "https://twiggy-genie-e0ua.onrender.com/mcp", "--header", "Authorization:${TWIGGY_AUTH}"],
      "env": { "TWIGGY_AUTH": "Bearer <token>" }
    }
  }
}
```

The token sits in `env` with no space in the `--header` argument, because Windows splits arguments at spaces.

**Cursor** (`.cursor/mcp.json`):

```json
{ "mcpServers": { "twiggy": { "url": "https://twiggy-genie-e0ua.onrender.com/mcp", "headers": { "Authorization": "Bearer <token>" } } } }
```

## REST API

All under `/api`, bearer token unless noted: `POST /auth/signup`, `POST /auth/login`, `POST /eval/token` (no auth), `GET|PUT /me`, `GET /restaurants`, `GET /restaurants/:id/menu`, `GET /cart`, `POST /cart/items`, `DELETE /cart`, `GET /cart/pairing`, `POST /orders/preview`, `POST /orders`, `GET /orders`, `GET /orders/:id`, `POST /orders/:id/cancel`, `GET /orders/events` (server-sent events for live tracking), `GET /context`, `POST /groups` and the group routes, `POST /feedback`, `DELETE /feedback/:turnId`, `GET /feedback/stats`.

## Order simulator

Status follows PLACED → ACCEPTED → PREPARING → OUT_FOR_DELIVERY → DELIVERED, timed from the order's prep and travel minutes. `SIM_SPEED=60` runs one simulated minute per real second so a demo order arrives in about a minute; `CANCEL_GRACE_SECONDS=20` holds back cooking for 20 real seconds, so a person has time to cancel. The status is computed from timestamps, so orders catch up correctly even if the server slept.

## ETA

`ETA = prep time + travel time`. Prep time is the slowest dish in the cart. Travel is the haversine distance from the restaurant to the user × 1.2 (road factor) at 25 km/h, plus 5 minutes for pickup and drop-off. Users with only a city use the city centre. All of these are settings in `.env`.

## Models

**Model is a setting:** the live app uses Groq's `gpt-oss-120b` (`@ai-sdk/groq`); Gemini (`@ai-sdk/google`) or any OpenAI-compatible API works by changing `LLM_BASE_URL` and `LLM_MODEL` (the provider is picked from the URL, or set `LLM_PROVIDER`). When the model is busy (503), rate-limited (429) or slow, Genie retries once, tries `LLM_FALLBACK_MODELS`, and after about 25 seconds switches to a backup provider (`LLM_BACKUP_*`), then a second and a third one (`LLM_BACKUP2_*`, `LLM_BACKUP3_*`). If every model is out but some are only over a per-minute limit, Genie waits (up to 35 seconds) for the one that is free first instead of giving up. The live app runs Groq's gpt-oss-120b, with Gemini and then Cerebras (the same gpt-oss-120b) as backups, so a busy or used-up provider doesn't stop an order. A turn that still runs out of time stops a few seconds before Vercel's 60-second limit with a clear message, never a dropped connection. A used-up **daily** quota is not retried: Genie moves straight to the next model, since each has its own quota.

## Deployment

- **API + MCP server:** Render (free web service, Singapore), Postgres on Neon (Singapore). The API seeds the dataset by itself on first start against an empty database. Settings: `DATABASE_URL`, `JWT_SECRET`, `NODE_ENV=production`, `PUBLIC_URL`.
- **Genie:** Vercel, root directory `apps/web`. `NEXT_PUBLIC_API_URL` must be a **Config** (not Secret) variable, because it is built into the browser code. The `LLM_*` keys are Secrets and stay on the server: `LLM_*` for Groq, `LLM_BACKUP_*` for Gemini, `LLM_BACKUP2_*` for Cerebras.
- **Keep-awake:** Render's free tier sleeps after 15 quiet minutes. `.github/workflows/keep-alive.yml` pings `/api/health`, but GitHub can run scheduled jobs hours late, so an uptime monitor that calls the same address every 5 minutes is the reliable option.

## Data

`data/twiggy_genie_v1` is the organisers' dataset (restaurants, dishes, the 40 intents), seeded with ids unchanged. `npm run seed -- --sample` loads a tiny hand-made sample instead, used by some tests for specific traps.
