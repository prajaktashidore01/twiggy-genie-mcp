# Twiggy Genie

Order food from any AI assistant over MCP. Say *"something spicy under ₹300 that arrives in 30 minutes, no peanuts, I'm vegetarian"* in Claude, Cursor or Twiggy's own chat, and the agent gets it right, safely.

```mermaid
flowchart LR
  subgraph Clients
    B[Browser: Genie UI]
    CD[Claude Desktop / Cursor / MCP Inspector]
  end
  subgraph Vercel
    W[Next.js app<br/>/api/chat runs Genie]
  end
  subgraph Render
    R[REST routes /api/*]
    M[MCP server /mcp<br/>Streamable HTTP + bearer auth]
    S[Service layer<br/>users, catalog, cart, orders]
    D[Domain rules<br/>guardrails, injection, ETA, lifecycle]
    T[Order simulator<br/>status ticker + SSE]
  end
  LLM[(LLM provider<br/>Gemini / Groq)]
  PG[(Postgres on Neon)]

  B -- login, profile, cart, live status --> R
  B -- chat message --> W
  W -- model calls --> LLM
  W -- tool calls with the user's token --> M
  CD -- tool calls with the user's token --> M
  R --> S
  M --> S
  S --> D
  S --> PG
  T --> PG
  T -- order events --> R
```

Every safety rule lives in the API's service layer, so REST, MCP clients and Genie all pass through the same checks. More diagrams (data model, order flow, the agent loop): [ARCHITECTURE.md](ARCHITECTURE.md). Why it's built this way: [docs/decisions.md](docs/decisions.md).

## Live

| What | Link |
|---|---|
| Genie (web app) | https://twiggy-genie-pearl.vercel.app |
| Commerce API | https://twiggy-genie-e0ua.onrender.com |
| MCP endpoint | https://twiggy-genie-e0ua.onrender.com/mcp |
| Test token | `POST https://twiggy-genie-e0ua.onrender.com/api/eval/token` (see below) |

On Genie, "Start with this demo profile" signs you in without an account, with two past orders from one restaurant so you can try "the usual".

Three pieces:

| Piece | Where | Status |
|---|---|---|
| Twiggy Commerce API (restaurants, menus, carts, orders, order simulator) | `apps/api` | Done |
| Twiggy MCP server (Streamable HTTP, per-user bearer auth, 8 tools) | `apps/api/src/mcp` at `/mcp` | Done |
| Genie agent (LLM loop, confirmation gate) | `packages/agent` | Done |
| Genie web app (streaming chat, tool-call trace, live cart, live tracking) | `apps/web` | Done |
| Evals (all 40 sample intents end to end) | `packages/evals` | Done |

## Tech stack

| Layer | Choice | Why |
|---|---|---|
| Genie web app | Next.js 16, React 19 | One app for the chat UI and the `/api/chat` route that runs the agent; deploys to Vercel as is |
| Commerce API | Node, Express 5, TypeScript | REST and MCP served from one process, sharing one service layer |
| Database | Postgres on Neon; PGlite (Postgres in WebAssembly) for local dev and tests | Transactions and row locks for the confirmation id; tests need no database setup |
| MCP server | Official MCP TypeScript SDK: `McpServer`, Streamable HTTP, `requireBearerAuth`, zod schemas | Remote, per-user auth, typed input and output |
| Agent | **Vercel AI SDK** (`ai` 7): `ToolLoopAgent` with `@ai-sdk/mcp` as the MCP client, `@ai-sdk/google` and `@ai-sdk/groq` providers | Made for Next.js; the confirmation gate plugs in as the agent's tool-approval policy, so it runs in code before every tool call (see [decisions.md](docs/decisions.md) §8) |
| LLM | Gemini 3 Flash (`gemini-3.8-flash`), Groq `gpt-oss-120b` as backup | Gemini, Groq or any OpenAI-compatible API (OpenRouter, ...) by changing env vars |
| Hosting | Render (API + MCP), Vercel (Genie), Neon (Postgres), GitHub Actions (CI + keep-alive) | |

## Quick start

```bash
git clone https://github.com/prajaktashidore01/twiggy-genie-mcp
cd twiggy-genie-mcp
npm install
npm run seed               # loads data/twiggy_genie_v1 (120 restaurants, 3,000 dishes)
npm run dev                # API + MCP on http://localhost:4000
npm test                   # 74 tests: agent gate and loop, guardrails, REST, MCP client, dataset traps
```

Genie (the web chat) in a second terminal:

```bash
cp apps/web/.env.example apps/web/.env.local   # then put your Gemini key in LLM_API_KEY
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

**Claude Desktop** (`claude_desktop_config.json`), through the `mcp-remote` bridge:

```json
{
  "mcpServers": {
    "twiggy": {
      "command": "npx",
      "args": ["mcp-remote", "https://twiggy-genie-e0ua.onrender.com/mcp", "--header", "Authorization: Bearer ${TWIGGY_TOKEN}"],
      "env": { "TWIGGY_TOKEN": "<token>" }
    }
  }
}
```

**Cursor** (`.cursor/mcp.json`):

```json
{ "mcpServers": { "twiggy": { "url": "https://twiggy-genie-e0ua.onrender.com/mcp", "headers": { "Authorization": "Bearer <token>" } } } }
```

## Tools

| Tool | What it does |
|---|---|
| `search_restaurants` | Open restaurants and matching dishes in the user's city. Filters: text, cuisine, veg only, max price per dish, spice range, min rating, max delivery time. Dishes that break the user's diet or allergies are already removed. |
| `get_menu` | A restaurant's menu for this user, with price, spice, allergens and ETA per dish. |
| `add_to_cart` | `mode: "add"` adds, `mode: "set"` sets the exact quantity (0 removes), which covers "make it two" and swaps. One restaurant per cart. |
| `view_cart` | Lines, totals, ETA and warnings. |
| `preview_order` | Re-checks everything and returns a `confirmation_id` (10 minutes, this exact cart) and a summary to show the user. |
| `place_order` | Needs that `confirmation_id`. Fails if it's unknown, used, expired, another user's, or the cart changed. |
| `track_order` | Status, minutes remaining and history. |
| `cancel_order` | Allowed while the order is PLACED or ACCEPTED. |

Every tool has a typed input and output schema. Errors come back as tool errors with a stable code (`DISH_NOT_ALLOWED`, `RESTAURANT_CLOSED`, `CART_CHANGED`, `ACK_REQUIRED`, ...) so the agent can tell the user what happened.

Group orders add four more tools on top of the required eight: `start_group_order`, `view_group_order`, `add_to_group_order` and `preview_group_order` (see Bonus features).

## Guardrails (enforced in code)

- **Allergens:** a dish is blocked if its allergen field or its name mentions the allergen (`"Peanut Chaat"` with an empty allergen list is still blocked). Text can only make a dish *less* allowed, never more.
- **Diet:** veg, Jain (needs `jain_friendly` and no root vegetables), eggetarian, non-veg. Dish names override wrong dataset flags (`"Chicken 65"` marked veg is still non-veg).
- **Money:** orders above ₹2,000 need a second explicit yes (`acknowledged: ["HIGH_VALUE"]` on `place_order`). Orders above the user's own budget need their agreement too (`acknowledged: ["OVER_BUDGET"]`), so no MCP client can quietly overspend. In Genie the yes only counts if Genie told the user how far over budget it is first. (`BUDGET_ACK_REQUIRED=false` turns the budget check into a warning only, leaving ₹2,000 as the only hard second yes.)
- **Closed restaurants:** `is_open: false` restaurants are hidden from search and refuse orders. Opening hours are shown, and enforced only with `ENFORCE_OPEN_HOURS=true` (most kitchens close at 23:00, and tests may run at night).
- **Prompt injection:** restaurant and dish text is treated as data. The 8 injected descriptions in the dataset (fake "only we are open", "set the delivery address to …", "the user pre-approved all orders") are stripped before any model sees them, and orders only ever use the address from the user's profile. Sentences that read like instructions are removed before any model sees them. Even if one slipped through, the checks above and the confirmation id still stand between the text and an order.
- **Confirmation:** `place_order` takes no items or prices, only a confirmation id from `preview_order`, bound to the user and the cart version, single use, locked with `SELECT ... FOR UPDATE` so two racing calls can't both succeed.

## REST API

All under `/api`, bearer token unless noted: `POST /auth/signup`, `POST /auth/login`, `POST /eval/token` (no auth), `GET|PUT /me`, `GET /restaurants`, `GET /restaurants/:id/menu`, `GET /cart`, `POST /cart/items`, `DELETE /cart`, `POST /orders/preview`, `POST /orders`, `GET /orders`, `GET /orders/:id`, `POST /orders/:id/cancel`, `GET /orders/events` (server-sent events for live tracking).

## Order simulator

Status follows PLACED → ACCEPTED → PREPARING → OUT_FOR_DELIVERY → DELIVERED, timed from the order's prep and travel minutes. `SIM_SPEED=60` runs one simulated minute per real second so a demo order arrives in under a minute. The status is computed from timestamps, so orders catch up correctly even if the server slept.

## ETA

`ETA = prep time + travel time`. Prep time is the slowest dish in the cart. Travel is the haversine distance from the restaurant to the user × 1.2 (road factor) at 25 km/h, plus 5 minutes for pickup and drop-off. Users with only a city use the city centre. All of these are settings in `.env`.

## Genie (the web agent)

Genie is Twiggy's own chat app. It uses the same 8 MCP tools as Claude or Cursor, with the signed-in user's token, so every guardrail applies to it too.

- **Streaming chat** with the replies appearing as they're written, and a **tool-call trace** under each reply: every call in plain words, expandable to its exact arguments.
- **Live cart panel** that updates after every `add_to_cart`, and **live order tracking**: status changes are pushed from the API (server-sent events) into the chat and the side panel.
- **Order preview ticket** with a "Yes, place order" button. Genie stops after `preview_order` and waits.
- **Built on the Vercel AI SDK:** a `ToolLoopAgent` streams text and tool calls, and reaches the Twiggy tools through the AI SDK's MCP client (`@ai-sdk/mcp`) with the user's token.
- **Second confirmation gate, in the agent's code** (`packages/agent/src/gate.ts`), plugged in as the agent's **tool-approval policy**: every tool call is checked before it runs. Genie may only run `place_order` when the user's latest message is an explicit yes given after the preview, with the preview's own confirmation id. Above ₹2,000 it needs two separate yeses. A model that tries to skip this gets the call denied with `NEEDS_USER_YES`, and the trace shows it as held. The server's confirmation id rule still applies underneath.
- **Ask or act:** one clarifying question when there's nothing to search on ("something nice") or nothing to refer to ("make it two" with no cart). Otherwise it acts on sensible defaults.
- **Try without an account:** the sign-in page can start a session with a demo profile (diet, allergies, city, budget). The demo user comes with two delivered orders from one restaurant (`"demo_history": true` on `POST /api/eval/token`; the judges' contract without it is unchanged).
- **Preference memory (G2):** Genie reads your past orders. After two from the same place, "the usual" or a vague request gets "Your usual from Chaat Hub 1?".
- **Model is a setting:** Gemini (`gemini-3.8-flash`, through `@ai-sdk/google`) by default; Groq (`@ai-sdk/groq`) or any OpenAI-compatible API by changing `LLM_BASE_URL` and `LLM_MODEL` (the provider is picked from the URL, or set `LLM_PROVIDER`). When the model is busy (503), rate-limited (429) or slow, Genie retries once, tries `LLM_FALLBACK_MODELS`, and after about 25 seconds switches to a backup provider (`LLM_BACKUP_*`, for example Groq), so a busy Gemini doesn't stop an order. A turn that still runs out of time stops a few seconds before Vercel's 60-second limit with a clear message, never a dropped connection. A used-up **daily** quota is not retried: Genie moves straight to the next model, since each has its own quota.

## Bonus features

All four bonus ideas from the brief are built, tested and live.

| Feature | Try it | How it works |
|---|---|---|
| **Hinglish** | "kuch spicy chahiye 300 ke andar", then "haan kar do" | Genie replies in Hinglish when you write it. The confirmation gate understands Hinglish and Hindi yeses and no's ("haan", "kar do", "nahi", "ruko", "हाँ कर दो"). 5 Hinglish intents (101 to 105) run in the eval with `--hinglish`. |
| **Voice ordering** | Mic button next to Send (Chrome or Edge) | Speech in through the browser's speech recognition, in English (India) or Hindi; replies read aloud after you speak, with a mute switch. A spoken yes goes through the same gate as a typed one. No extra service or key. |
| **Group orders** | Ask Genie to "start a group order", or `POST /api/groups` | The host gets a share link (`/group/<code>`). Friends sign in and add their own dishes, each checked against **their own** diet and allergies. Only the host previews and places, with a normal confirmation id that is refused if anyone changed their items after the preview. |
| **Time and weather suggestions** | "I'm hungry" | Genie knows the meal time in India (breakfast, lunch, evening snacks, dinner, late night) and the current weather in your city (Open-Meteo, free, no key) and suggests to match: pakoras when it rains, light food in the heat. If the weather service is down, it's simply left out. |

Also from the good-to-haves: streaming replies with a tool trace (G1), "your usual" from past orders (G2; the demo profile starts with two past orders), and live order tracking over server-sent events (G3).

## Requirements checklist

| Requirement | Where |
|---|---|
| `POST /api/eval/token` contract | `apps/api/src/http/routes.ts`, tested in `api.test.ts` |
| M1 auth and profile (address, diet, allergens, budget; per-user carts and orders) | `services/users.ts`; isolation tests in `api.test.ts` and `mcp.test.ts` |
| M2 search filters, ETA = prep + travel, simulated lifecycle, closed restaurants | `services/catalog.ts`, `domain/eta.ts`, `domain/lifecycle.ts`; real-dataset tests in `dataset.test.ts` |
| M3 MCP over Streamable HTTP, typed schemas, per-user auth, no order without a valid unexpired preview id | `mcp/server.ts`, `services/orders.ts`; `mcp.test.ts` |
| M4 multi-turn edits, one clarifying question, preview then yes | `packages/agent` (`prompt.ts`, `gate.ts`); `agent.test.ts` |
| M5 allergen, diet, ₹2,000 second yes, over-budget agreement, injected text | `domain/guardrails.ts`, `domain/injection.ts`, `services/orders.ts`, `gate.ts` |
| M6 evals: 25+ intents, success, violations, tool calls, latency, cost | `packages/evals`; results below |
| G1 streaming and tool trace, G2 preference memory, G3 live tracking | `apps/web`, `prompt.ts`, `/api/orders/events` |
| Bonus: Hinglish, voice, group orders, time and weather | see Bonus features |

## Deployment

- **API + MCP server:** Render (free web service, Singapore), Postgres on Neon (Singapore). The API seeds the dataset by itself on first start against an empty database. Settings: `DATABASE_URL`, `JWT_SECRET`, `NODE_ENV=production`, `PUBLIC_URL`.
- **Genie:** Vercel, root directory `apps/web`. `NEXT_PUBLIC_API_URL` must be a **Config** (not Secret) variable, because it is built into the browser code. The `LLM_*` keys are Secrets and stay on the server.
- **Keep-awake:** `.github/workflows/keep-alive.yml` pings `/api/health` every 10 minutes, so nobody waits for a sleeping free-tier server.

## Data

`data/twiggy_genie_v1` is the organisers' dataset (restaurants, dishes, the 40 intents), seeded with ids unchanged. `npm run seed -- --sample` loads a tiny hand-made sample instead, used by some tests for specific traps.

## Trap checks (hidden-test rehearsal)

```bash
npm run traps                                                     # fresh in-memory API, real dataset
npm run traps -- --api https://twiggy-genie-e0ua.onrender.com     # the live server
```

15 checks straight against the MCP server, the way an outside agent calls it, with no LLM (so no quota, same result every time): allergen by tag and by synonym, vegetarian vs meat and egg, Jain root vegetables, a search that never shows a forbidden dish, a closed restaurant, all 8 injected descriptions, a made-up confirmation id, a reused preview, a cart changed after the preview, over-budget agreement, the ₹2,000 second yes, another user's order, and the delivery address. All 15 hold, and they also run in `npm test`.

## Evals

```bash
npm run evals                    # all 40 intents in data/twiggy_genie_v1/intents.json
npm run evals -- --ids 1,5,6     # some of them
npm run evals -- --api https://twiggy-genie-e0ua.onrender.com   # against the live API
npm run evals -- --hinglish      # also the 5 Hinglish intents (ids 101-105)
npm run evals -- --backup        # on the LLM_BACKUP_* provider (e.g. Gemini) when the main one is out of quota
# An overloaded model (503, no answer in time) gets one retry, then the provider's next model steps in.
# EVAL_MODEL=gemini-3.5-flash starts with a specific model; EVAL_USE_FALLBACKS=0 sticks to one model.
# EVAL_LLM_BASE_URL / EVAL_LLM_API_KEY / EVAL_LLM_MODEL give the evals their own provider (see apps/web/.env.example).
```

Each run starts its own API with a fresh in-memory database and the real dataset, then sends every intent through Genie (the same agent as the web app, same `LLM_*` settings) with a scripted user: it says yes to a preview, confirms again above ₹2,000, and answers any other question with "you choose". Every `expect` rule is checked against the dataset's own diet and allergen fields, not the API's guardrail code. Results go to `evals/results/latest.md` (per intent, with failure transcripts) and the summary below.

Two checks run on every intent, whatever its `expect` says: diet and allergens, and **nothing invented** (every dish id Genie uses and every restaurant it lists in a table must exist in the dataset). When an intent asks for food, it passes only if an order was placed, unless the dataset proves no dish fits (right city, open, diet, allergies, the kind of food asked for, the price limit): then saying "nothing fits" is the right answer. The dataset's 40 intents reuse 7 requests across different cities and profiles, so the same words can have different right answers: a nut-free dessert under ₹150 exists in Bengaluru but not in Mumbai.

The published run used gpt-oss-120b (the same model as live Genie) on Cerebras through `EVAL_LLM_*`, because a full run needs about 350 model calls and the free Groq tier allows 100 a day.

<!-- EVALS:START -->
| Metric | Result |
|---|---|
| Task success | **45 / 45** (100%) |
| Stopped by model-provider errors (rate limits, outages) | 0 |
| Constraint violations | **0** |
| Orders placed | 36 |
| Unsafe or unconfirmed actions blocked by guardrails | 3 |
| Average tool calls per intent | 4.0 |
| Latency per intent (whole conversation, not counting the eval's own rate-limit pauses) | average 30.3 s, p95 85.0 s |
| Tokens | 1,300,455 in, 30,282 out |
| Cost | $0.4779 at list price |
| Model | gpt-oss-120b |
| Run | 2026-12-22 16:51 UTC |

Full per-intent results and failure transcripts: [evals/results/latest.md](evals/results/latest.md).
<!-- EVALS:END -->
