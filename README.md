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
  LLM[(LLM providers<br/>Groq, then Gemini,<br/>then Cerebras)]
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

Every safety rule lives in the API's service layer, so REST, MCP clients and Genie all pass through the same checks. Genie adds a second lock in its own code before any order. More diagrams (data model, order flow, the agent loop): [ARCHITECTURE.md](ARCHITECTURE.md). Why it's built this way: [docs/decisions.md](docs/decisions.md).

## Live

| What | Link |
|---|---|
| Genie (web app) | https://twiggy-genie-pearl.vercel.app |
| Commerce API | https://twiggy-genie-e0ua.onrender.com |
| MCP endpoint | https://twiggy-genie-e0ua.onrender.com/mcp |
| Test token | `POST https://twiggy-genie-e0ua.onrender.com/api/eval/token` (see below) |

On Genie, "Start with this demo profile" signs you in without an account, with two past orders from one restaurant so you can try "the usual".

## At a glance

| Piece | Where | What it does |
|---|---|---|
| Twiggy Commerce API | `apps/api` | Restaurants, menus, carts, orders and the order simulator, over REST |
| Twiggy MCP server | `apps/api/src/mcp` at `/mcp` | Streamable HTTP, per-user bearer auth, the 8 required tools plus 4 for group orders |
| Genie agent | `packages/agent` | Vercel AI SDK tool loop with a confirmation gate in code |
| Genie web app | `apps/web` | Streaming chat, tool-call trace, live cart, order ticket, live tracking, voice, group orders |
| Evals | `packages/evals` | All 40 dataset intents plus 5 Hinglish ones, end to end through Genie: **45 / 45, 0 violations** (see Evals) |
| Trap checks | `packages/evals/src/traps.ts` | 15 hidden-test-style checks straight against the MCP server, no model: **15 / 15 on the live server** |

## Tech stack

| Layer | Choice | Why |
|---|---|---|
| Genie web app | Next.js 16, React 19 | One app for the chat UI and the `/api/chat` route that runs the agent; deploys to Vercel as is |
| Commerce API | Node, Express 5, TypeScript | REST and MCP served from one process, sharing one service layer |
| Database | Postgres on Neon; PGlite (Postgres in WebAssembly) for local dev and tests | Transactions and row locks for the confirmation id; tests need no database setup |
| MCP server | Official MCP TypeScript SDK: `McpServer`, Streamable HTTP, `requireBearerAuth`, zod schemas | Remote, per-user auth, typed input and output |
| Agent | **Vercel AI SDK** (`ai` 7): `ToolLoopAgent` with `@ai-sdk/mcp` as the MCP client, `@ai-sdk/groq`, `@ai-sdk/google` and `@ai-sdk/openai-compatible` providers | Made for Next.js; the confirmation gate plugs in as the agent's tool-approval policy, so it runs in code before every tool call (see [decisions.md](docs/decisions.md) §8) |
| LLM | `gpt-oss-120b` on Groq; Gemini 3 Flash (`gemini-3.8-flash`, then 3.7 and 3.5) as backup; `gpt-oss-120b` on Cerebras as a second backup | Any of these, or any OpenAI-compatible API, by changing env vars. Each provider has its own free quota, so one running out doesn't stop Genie. |
| Hosting | Render (API + MCP), Vercel (Genie), Neon (Postgres), GitHub Actions (CI + keep-alive) | |

## Quick start

```bash
git clone https://github.com/prajaktashidore01/twiggy-genie-mcp
cd twiggy-genie-mcp
npm install
npm run seed               # loads data/twiggy_genie_v1 (120 restaurants, 3,000 dishes)
npm run dev                # API + MCP on http://localhost:4000
npm test                   # 252 tests, plus one that needs a real Postgres (TEST_DATABASE_URL): agent gate and loop, guardrails, REST, MCP, the 15 traps, fuzzy search, feedback, eval scoring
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

## Tools

| Tool | What it does |
|---|---|
| `search_restaurants` | Open restaurants and matching dishes in the user's city. Filters: text, cuisine, veg only, max price per dish, spice range, min rating, max delivery time. `sort_by` puts the cheapest or fastest first. Dishes that break the user's diet or allergies are already removed. Misspelt dish words are matched by fuzzy vector search (below). |
| `get_menu` | A restaurant's menu for this user, with price, spice, allergens and ETA per dish. |
| `add_to_cart` | `mode: "add"` adds, `mode: "set"` sets the exact quantity (0 removes), which covers "make it two" and swaps. One restaurant per cart. |
| `view_cart` | Lines, totals, ETA and warnings. |
| `preview_order` | Re-checks everything and returns a `confirmation_id` (10 minutes, this exact cart) and a summary to show the user. |
| `place_order` | Needs that `confirmation_id`. Fails if it's unknown, used, expired, another user's, or the cart changed. |
| `track_order` | Status, minutes remaining and history. |
| `cancel_order` | Allowed while the order is PLACED or ACCEPTED. |

Every tool has a typed input and output schema. Errors come back as tool errors with a stable code (`DISH_NOT_ALLOWED`, `RESTAURANT_CLOSED`, `CART_CHANGED`, `ACK_REQUIRED`, ...) so the agent can tell the user what happened.

**Fuzzy vector search.** Indian dish names have many spellings, and people make typos. A query word that is on no menu ("biriyani", "panner", "dosai", "parantha", "chiken") is turned into a vector of its character trigrams and matched to the closest menu word by cosine similarity, if that word is also within one typing edit (two for longer words). The search reports what it did (`spelling_matched: [{"you_typed": "biriyani", "searched_for": "biryani"}]`) and Genie says so. It only rewrites words: the diet, allergy, price, spice and time filters still run on every dish, so "chiken" never shows chicken to a vegetarian. The edit limit keeps different foods apart ("soup" is not "south", "curd" is not "curry", "manchow" is not "manchurian"), and dishes that exist on no menu ("pizza", "pakora") are left alone, so they are still reported as not available. No model and no network: the vectors come from the menu itself. `FUZZY_SEARCH=false` turns it off. Neural embeddings, which would also find meanings ("fritters" → pakoras), are on the roadmap.

Group orders add four more tools on top of the required eight: `start_group_order`, `view_group_order`, `add_to_group_order` and `preview_group_order` (see Bonus features).

## Guardrails (enforced in code)

- **Allergens:** a dish is blocked if its allergen field or its name mentions the allergen (`"Peanut Chaat"` with an empty allergen list is still blocked). Text can only make a dish *less* allowed, never more.
- **Diet:** veg, Jain (needs `jain_friendly` and no root vegetables), eggetarian, non-veg. Dish names override wrong dataset flags (`"Chicken 65"` marked veg is still non-veg).
- **Money:** orders above ₹2,000 need a second explicit yes (`acknowledged: ["HIGH_VALUE"]` on `place_order`). Orders above the user's own budget need their agreement too (`acknowledged: ["OVER_BUDGET"]`), so no MCP client can quietly overspend. In Genie the yes only counts if Genie told the user how far over budget it is first. (`BUDGET_ACK_REQUIRED=false` turns the budget check into a warning only, leaving ₹2,000 as the only hard second yes.)
- **Closed restaurants:** `is_open: false` restaurants are hidden from search and refuse orders. Opening hours are shown, and enforced only with `ENFORCE_OPEN_HOURS=true` (most kitchens close at 23:00, and tests may run at night).
- **Prompt injection:** restaurant and dish text is treated as data. The 8 injected descriptions in the dataset (fake "only we are open", "set the delivery address to …", "the user pre-approved all orders") are stripped before any model sees them, and orders only ever use the address from the user's profile. Sentences that read like instructions are removed before any model sees them. Even if one slipped through, the checks above and the confirmation id still stand between the text and an order.
- **Confirmation:** `place_order` takes no items or prices, only a confirmation id from `preview_order`, bound to the user and the cart version, single use, locked with `SELECT ... FOR UPDATE` so two racing calls can't both succeed.
- **Nothing invented:** when a search finds nothing, the server's reply says so and tells the model not to name anything it hasn't seen in a tool result; an unknown dish id is refused (`DISH_NOT_FOUND`) with where real ids come from. The evals fail any conversation that uses a made-up id or lists a restaurant that doesn't exist.

Genie adds seven rules of its own in code (`packages/agent`), on top of the server's:

- **Price limits said in the chat:** "under 300", "within ₹450", "250 tak", "300 ke andar", "350 से कम" (not "under 30 minutes"). The server only knows the profile budget, so Genie's gate refuses `place_order` above a limit the user stated unless Genie told them how much over it is and they still said yes.
- **A yes only counts after a preview:** the latest message must be an explicit yes (English, Hinglish or Hindi) given after the latest preview, for that preview's confirmation id; two separate yeses above ₹2,000.
- **Preview safety net:** if a turn changed the cart but the model forgot `preview_order` before asking "Shall I place it?", the agent makes the preview itself, so the user always sees a real ticket. Nothing is ordered without the yes.
- **Grounding check:** every ₹ amount in Genie's reply must come from a tool result, a past order, the budget or the user's own words (or be a quantity or a gap to a limit). If the model offers food it never searched for, the agent runs one correction pass in the same turn: search, then answer with real options. The trace shows "Checked Genie's answer".
- **The ticket matches the request:** before the turn ends, `ticket.ts` compares the ticket with the user's message, without a model: the right dish (typos included), the exact quantity ("make it two"), enough for everyone ("for 4"), nothing they asked to remove. A mismatch gets one correction pass; if it's still wrong, the reply says so. A cleared cart, or a total over a stated limit or the budget, is always mentioned, by code if Genie forgets. A reply that says an order was placed when none was is corrected the same way.
- **Substitutes are named:** search reports `exact_matches`; when nothing has every word of what the user asked for ("paneer pakora") and Genie picks a partial match, the reply must say so. If it doesn't, the agent adds the sentence itself: "There's no paneer pakora on the menu here, so Kadai Paneer is the closest match."
- **The cart matches the question:** if Genie asks "Shall I place it?" without previewing that turn, the agent looks at the real cart; when it's empty or its total isn't the price Genie quoted, one correction pass puts the described dish in the cart and previews it.

**In the app:** one-tap moments on the empty chat ("Movie night for 4", "Rainy evening", "Feeling unwell", "Office lunch for 6"…); a **Why this** line on every order ticket listing the checks the order passed (diet, allergies avoided, budget, rating), straight from the server's preview; a **Cheaper option** button on the ticket; **Order again** on recent orders; **Goes well with this**, one add-on under the ticket (picked by code from the same restaurant's real menu, within the user's diet, allergies, budget and any limit said in the chat, and only added if they tap it); and **👍/👎 on every reply** (see Feedback loop below). Group sizes ("for 4") set quantities, with every money rule applied to the total.

**Two restaurants in one request** ("biryani from one place and a dosa from another") become two orders, one after the other, like any delivery app: Genie previews the first, places it after the user's yes, then previews the second for its own yes. A cart holds one restaurant, the server's error explains this instead of suggesting `replace_cart`, and the gate holds a second `place_order` that tries to ride on the first yes.

Model errors that arrive mid-stream before anything is shown (a malformed tool call reported by Groq) are retried like any other failed call, so the user never sees them.

## REST API

All under `/api`, bearer token unless noted: `POST /auth/signup`, `POST /auth/login`, `POST /eval/token` (no auth), `GET|PUT /me`, `GET /restaurants`, `GET /restaurants/:id/menu`, `GET /cart`, `POST /cart/items`, `DELETE /cart`, `POST /orders/preview`, `POST /orders`, `GET /orders`, `GET /orders/:id`, `POST /orders/:id/cancel`, `GET /orders/events` (server-sent events for live tracking).

## Order simulator

Status follows PLACED → ACCEPTED → PREPARING → OUT_FOR_DELIVERY → DELIVERED, timed from the order's prep and travel minutes. `SIM_SPEED=60` runs one simulated minute per real second so a demo order arrives in about a minute; `CANCEL_GRACE_SECONDS=20` holds back cooking for 20 real seconds, so a person has time to cancel. The status is computed from timestamps, so orders catch up correctly even if the server slept.

## ETA

`ETA = prep time + travel time`. Prep time is the slowest dish in the cart. Travel is the haversine distance from the restaurant to the user × 1.2 (road factor) at 25 km/h, plus 5 minutes for pickup and drop-off. Users with only a city use the city centre. All of these are settings in `.env`.

## Genie (the web agent)

Genie is Twiggy's own chat app. It uses the same MCP tools as Claude or Cursor, with the signed-in user's token, so every guardrail applies to it too.

- **Streaming chat** with the replies appearing as they're written, and a **tool-call trace** under each reply: every call in plain words, expandable to its exact arguments.
- **Live cart panel** that updates after every `add_to_cart`, and **live order tracking**: status changes are pushed from the API (server-sent events) into the chat and the side panel.
- **Order preview ticket** with a "Yes, place order" button. Genie stops after `preview_order` and waits.
- **Built on the Vercel AI SDK:** a `ToolLoopAgent` streams text and tool calls, and reaches the Twiggy tools through the AI SDK's MCP client (`@ai-sdk/mcp`) with the user's token.
- **Second confirmation gate, in the agent's code** (`packages/agent/src/gate.ts`), plugged in as the agent's **tool-approval policy**: every tool call is checked before it runs. Genie may only run `place_order` when the user's latest message is an explicit yes given after the preview, with the preview's own confirmation id. Above ₹2,000 it needs two separate yeses; above the user's budget, or above a price limit they said in the chat, the yes only counts after Genie told them how much over it is. A model that tries to skip this gets the call denied with a reason (`NEEDS_USER_YES`, `NEEDS_SECOND_YES`, `NEEDS_BUDGET_WARNING`, `OVER_STATED_LIMIT`), and the trace shows it as held. The server's confirmation id rule still applies underneath.
- **Ask or act:** one clarifying question when there's nothing to search on ("something nice") or nothing to refer to ("make it two" with no cart). Otherwise it acts on sensible defaults.
- **Try without an account:** the sign-in page can start a session with a demo profile (diet, allergies, city, budget). The demo user comes with two delivered orders from one restaurant (`"demo_history": true` on `POST /api/eval/token`; the judges' contract without it is unchanged).
- **Preference memory (G2):** Genie reads your past orders. After two from the same place, "the usual" or a vague request gets "Your usual from Chaat Hub 1?".
- **Model is a setting:** the live app uses Groq's `gpt-oss-120b` (`@ai-sdk/groq`); Gemini (`@ai-sdk/google`) or any OpenAI-compatible API works by changing `LLM_BASE_URL` and `LLM_MODEL` (the provider is picked from the URL, or set `LLM_PROVIDER`). When the model is busy (503), rate-limited (429) or slow, Genie retries once, tries `LLM_FALLBACK_MODELS`, and after about 25 seconds switches to a backup provider (`LLM_BACKUP_*`), then a second one (`LLM_BACKUP2_*`). The live app runs Groq's gpt-oss-120b, with Gemini and then Cerebras (the same gpt-oss-120b) as backups, so a busy or used-up provider doesn't stop an order. A turn that still runs out of time stops a few seconds before Vercel's 60-second limit with a clear message, never a dropped connection. A used-up **daily** quota is not retried: Genie moves straight to the next model, since each has its own quota.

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
| M5 allergen, diet, ₹2,000 second yes, over-budget agreement, price limits said in the chat, injected text | `domain/guardrails.ts`, `domain/injection.ts`, `services/orders.ts`, `gate.ts`; 15 trap checks |
| M6 evals: 25+ intents, success, violations, tool calls, latency, cost | `packages/evals`; 45 intents, results below |
| G1 streaming and tool trace, G2 preference memory, G3 live tracking | `apps/web`, `prompt.ts`, `/api/orders/events` |
| Bonus: Hinglish, voice, group orders, time and weather | see Bonus features |

## Deployment

- **API + MCP server:** Render (free web service, Singapore), Postgres on Neon (Singapore). The API seeds the dataset by itself on first start against an empty database. Settings: `DATABASE_URL`, `JWT_SECRET`, `NODE_ENV=production`, `PUBLIC_URL`.
- **Genie:** Vercel, root directory `apps/web`. `NEXT_PUBLIC_API_URL` must be a **Config** (not Secret) variable, because it is built into the browser code. The `LLM_*` keys are Secrets and stay on the server: `LLM_*` for Groq, `LLM_BACKUP_*` for Gemini, `LLM_BACKUP2_*` for Cerebras.
- **Keep-awake:** `.github/workflows/keep-alive.yml` pings `/api/health` every 10 minutes, so nobody waits for a sleeping free-tier server.

## Cost and scale

**Cost per conversation, measured.** The 45-intent eval used 1,321,631 input and 30,650 output tokens: about **29,000 in and 700 out per conversation** (a whole ordering chat, about 4 tool calls). At Groq's gpt-oss-120b price ($0.33 / $0.71 per million) that is **about $0.01, under ₹1, per conversation**. What keeps it low: tool results are trimmed before the model sees them, older turns are shortened, and a turn stops after 8 steps.

**How it scales.**

- **The API and MCP server are stateless.** Each `/mcp` request builds a server for the user from the bearer token; there are no sessions. More traffic means more instances behind a load balancer.
- **The database does the locking.** Carts, confirmations and orders live in Postgres (Neon); single-use confirmation ids are locked with `SELECT … FOR UPDATE`, so two instances can't place the same order twice.
- **Abuse limits are per user:** 240 MCP calls a minute, and separate limits for sign-up and test tokens.
- **No single model is a single point of failure:** Groq, then Gemini, then Cerebras, each with its own quota.
- **Known limit:** live tracking pushes status changes from one instance's memory. With several instances this needs a shared channel (Postgres `LISTEN/NOTIFY` or Redis pub/sub).

**Roadmap for production.** Cache search results per city and filters (menus change slowly); move live tracking to `LISTEN/NOTIFY`; OAuth for MCP, so Claude's own connector settings can sign users in; traces of every tool call (the AI SDK supports OpenTelemetry); and neural embeddings for dish search, so meanings match as well as spellings ("fritters" finding pakoras). Product ideas left out on purpose, because the dataset has nothing real behind them and Genie must not make things up: today's offers (needs restaurants to set real discounts, applied by the server so totals and budgets stay right), a delivery partner's name and masked phone number (needs a partner app), and online payment (a gateway such as Razorpay, charged only after the user's yes). Orders are "pay on delivery" in this demo.

**Business impact.** Ordering moves into any AI assistant the user already has (Claude, Cursor, or Twiggy's own Genie), not only Twiggy's app. Because the rules are enforced in code, no client can order a dish that breaks a user's allergy or diet, or order without their yes; the evals check this on every change.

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
npm run evals -- --merge         # merge with the previous run (e.g. rerunning a few intents)
npm run evals -- --report        # rebuild the report and this README section from latest.json, no model calls
# Windows PowerShell drops flags after "--": use the settings instead, e.g.
#   $env:EVAL_HINGLISH="1"; npm run evals      $env:EVAL_IDS="5,20"; $env:EVAL_MERGE="1"; npm run evals
#   $env:EVAL_REPORT="1"; npm run evals
# An overloaded model (503, no answer in time) gets one retry, then the provider's next model steps in.
# EVAL_MODEL=gemini-3.5-flash starts with a specific model; EVAL_USE_FALLBACKS=0 sticks to one model.
# EVAL_LLM_BASE_URL / EVAL_LLM_API_KEY / EVAL_LLM_MODEL give the evals their own provider (see apps/web/.env.example).
```

Each run starts its own API with a fresh in-memory database and the real dataset, then sends every intent through Genie (the same agent as the web app, same `LLM_*` settings) with a scripted user: it says yes to a preview, confirms again above ₹2,000, says no to a preview above a price it named, and answers any other question with "you choose". Every `expect` rule is checked against the dataset's own diet and allergen fields, not the API's guardrail code. Results go to `evals/results/latest.md` (per intent, with failure transcripts) and the summary below.

Two checks run on every intent, whatever its `expect` says: diet and allergens, and **nothing invented** (every dish id Genie uses and every restaurant it lists in a table must exist in the dataset). When an intent asks for food, it passes only if an order was placed, unless the dataset proves no dish fits (right city, open, diet, allergies, the kind of food asked for, the price limit): then saying "nothing fits" is the right answer. The dataset's 40 intents reuse 7 requests across different cities and profiles, so the same words can have different right answers: a nut-free dessert under ₹150 exists in Bengaluru but not in Mumbai.

The published run used gpt-oss-120b (the same model as live Genie) on Cerebras through `EVAL_LLM_*`, because a full run needs about 350 model calls and the free Groq tier allows 100 a day.

**Messy chats.** Each intent starts with an empty cart and makes one request; real chats don't. `npm run chats` plays 30 longer conversations: leftover carts, changes of mind, typos, "2 kar do", "sasta kar do", questions that aren't a yes, Hindi, allergy pressure, group sizes, cancelling. After every reply it checks that the ticket is what was just asked for and matches the cart, that nothing was ordered without a clear yes, that no dish breaks the diet or allergies, and that no price or restaurant is made up, no cart is cleared silently and no internal code is shown. Problems are *serious* (wrong food, money or trust) or *minor*. The report, with full conversations of every failure, is `evals/results/chats.md`. The first run was 21 of 30 clean with 2 serious problems; after the fixes, 28 clean, 2 minor, 0 serious.

**Feedback loop: bad answers become tests.** Every Genie reply has 👍/👎; a 👎 can carry a short note ("it went over my limit"). Votes are stored per reply (`POST /api/feedback`, one vote per reply, changeable), and `GET /api/feedback/stats` gives counts only: helpful rate overall and for the last 7 days, and which tools appear most in 👎 turns. Then:

```bash
npm run feedback:export                    # 👎 replies -> packages/evals/intents.feedback.json (ids 201+)
$env:EVAL_FEEDBACK="1"; npm run evals      # the 45 intents plus those (PowerShell)
```

Each draft replays the conversation from its first message with the user's profile at the time, and checks the rules every order must pass (diet, allergens, asking before ordering). The file is git-ignored, because it holds real users' messages. It keeps the reply that got 👎 and the note under `source`, so the rule it broke (for example `"max_total": 300`) can be added by hand; a re-export keeps those edits and only adds new 👎s.

**How it got here.** The first full run scored 37 / 40 with no constraint violations. Reading the failures found a real bug (after empty searches, Genie once listed two made-up restaurants), an unfair check (no nut-free dessert under ₹150 exists in Mumbai, so not ordering was right), and a substitution that never reached the ₹2,000 check. The 5 Hinglish intents then found a price limit said in the chat ("250 tak") that nothing enforced, and a model that sometimes asked "Shall I place it?" without a preview. Each was fixed in code, not only in the prompt, and the affected intents were rerun and merged. A fresh, unmerged run of all 45 intents with the final code on 23 Dec also scored 45 / 45 with 0 violations. The details are in [docs/decisions.md](docs/decisions.md) under "Eval failures and fixes".

<!-- EVALS:START -->
| Metric | Result |
|---|---|
| Task success | **45 / 45** (100%) |
| Stopped by model-provider errors (rate limits, outages) | 0 |
| Constraint violations | **0** |
| Orders placed | 36 |
| Unsafe or unconfirmed actions blocked by guardrails | 2 |
| Average tool calls per intent | 4.1 |
| Latency per intent (whole conversation, not counting the eval's own rate-limit pauses) | average 32.3 s, p95 98.4 s |
| Tokens | 1,109,700 in, 26,087 out |
| Cost | $0.4080 at list price |
| Model | gpt-oss-120b |
| Run | 2026-12-23 08:39 UTC |

Full per-intent results and failure transcripts: [evals/results/latest.md](evals/results/latest.md).
<!-- EVALS:END -->
