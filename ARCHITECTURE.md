# Architecture

Twiggy Genie is three pieces that share one rulebook:

1. **Twiggy Commerce API**: users, restaurants, menus, carts, orders (Express + Postgres).
2. **Twiggy MCP server**: the same commerce actions as typed tools at `/mcp` (the 8 required ones plus 4 for group orders), so any MCP client (Claude Desktop, Cursor, Genie) can order food.
3. **Genie**: a web chat agent (Next.js) that orders through the MCP server like any other client.

Every safety rule (allergens, diet, closed restaurants, budgets, the confirmation id, injected text) lives in the **service layer** of the API. REST routes and MCP tools are thin wrappers around the same functions, so no client, however it's prompted, can skip a rule. Genie adds a second layer in its own code: a gate before every order, and a check that a preview really happened.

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

## Repository layout

```
apps/api            Commerce API + MCP server (Express 5)
  src/domain        Pure rules, no database: guardrails, injection filter, ETA, hours, lifecycle
  src/services      Everything that touches the database: users, catalog, cart, orders, events
  src/http          REST routes
  src/mcp           MCP tools (zod input and output schemas)
  src/seed          Dataset loader (normalises field-name variants in the dataset)
  src/db            schema.sql and the Db client (Postgres in production, PGlite in tests)
apps/web            Genie UI (Next.js 16, React 19)
packages/agent      Genie: AI SDK ToolLoopAgent, model setup and provider chain, confirmation gate, prompt
packages/evals      M6 eval runner (dataset intents, scored against the dataset) and the 15 trap checks
data/               The Twiggy v1 dataset
docs/decisions.md   Why things are built this way
```

## Data model

```mermaid
erDiagram
  users ||--o| carts : has
  carts ||--o{ cart_items : contains
  restaurants ||--o{ dishes : serves
  dishes ||--o{ cart_items : "added as"
  users ||--o{ order_confirmations : previews
  order_confirmations ||--o| orders : "used once by"
  users ||--o{ orders : places
  orders ||--o{ order_events : "status history"
  users ||--o{ group_orders : hosts
  group_orders ||--o{ group_order_members : has
  group_order_members ||--o{ group_order_items : adds
  group_orders ||--o{ order_confirmations : "previewed as"
  users ||--o{ feedback : rates
```

- **users**: profile used by every rule: `diet` (veg, jain, eggetarian, nonveg), `allergens`, `city`, `budget`. Eval users (from `POST /api/eval/token`) have no password.
- **restaurants / dishes**: loaded from the dataset. `description` columns are marked **untrusted**: they can contain prompt injections and are filtered before any client sees them.
- **carts**: one per user, one restaurant at a time. `version` goes up on every change.
- **order_confirmations**: one row per `preview_order`: the exact items and total the user saw, the cart version, `needs_ack` (`HIGH_VALUE` above ₹2,000, `OVER_BUDGET` above the user's budget), an expiry (10 minutes) and `used_at`.
- **orders**: references exactly one confirmation (`UNIQUE`), so a preview can become at most one order.
- **order_events**: every status change, used for tracking and the live timeline.
- **group_orders / group_order_members / group_order_items**: a shared order. Each item belongs to the member who added it; the group has its own `version`, which a group preview stores in place of a cart version.

- **feedback**: 👍/👎 on Genie's replies, one row per reply (`UNIQUE (user_id, turn_id)`), with what was asked, the reply, the tools used, an optional note and the user's profile at the time. 👎 rows become draft eval intents (`npm run feedback:export`).

Money is whole rupees (integers); times are `timestamptz`.

## The order flow

```mermaid
sequenceDiagram
  participant U as User
  participant G as Genie (agent + gate)
  participant M as MCP server
  participant S as Services

  U->>G: "Something spicy under ₹400"
  G->>M: search_restaurants / get_menu
  M->>S: filtered by diet, allergens, city, open state
  G->>M: add_to_cart(dish)
  M->>S: checkDish again (rejects unsafe dishes)
  G->>M: preview_order
  S-->>G: confirmation_id, items, total, ETA, needs_ack
  Note over G: if the model asked "Shall I place it?"<br/>without calling preview_order,<br/>the agent makes the preview itself
  G-->>U: shows the preview, asks "Shall I place it?"
  U->>G: "yes"
  Note over G: gate: latest message is a yes<br/>to this preview, same confirmation_id
  G->>M: place_order(confirmation_id)
  Note over S: locks the confirmation row:<br/>exists, this user, not used,<br/>not expired, cart unchanged, acks given
  S-->>G: order placed, ETA
  S-->>U: live status over SSE
```

### Two locks on every order

1. **In the server (`services/orders.ts`)**: `place_order` only accepts a `confirmation_id` from `preview_order`. Inside one transaction it locks that row (`SELECT … FOR UPDATE`) and checks: it belongs to this user, it hasn't been used, it hasn't expired, the cart version is unchanged since the preview, and every `needs_ack` was acknowledged. This holds for every MCP client, not just Genie.
2. **In the agent (`packages/agent/src/gate.ts`)**: before Genie sends `place_order`, its own code checks that the latest user message is an explicit yes (English, Hinglish or Hindi) given *after* the latest preview, for that same confirmation id. Above ₹2,000 it needs two separate yeses. Above the user's budget, or above a price limit they said in the chat ("under 300", "250 tak"), the yes only counts after Genie told them how much over it is. `cancel_order` is only sent when the user asked to cancel.

The model can't talk its way past either lock: one is a database row, the other is an `if` statement. A blocked call goes back to the model as a tool error with an instruction ("Show the preview and ask whether to place the order"), so it recovers instead of failing.

## Guardrails

| Rule | Where | How |
|---|---|---|
| Allergens | `domain/guardrails.ts`, used by catalog, cart and orders | Dataset allergen tags plus whole-word matches in the dish name (normalised synonyms; "no peanuts" and "peanut-free" don't count). Text can only make a dish *less* allowed. |
| Diet | same | Veg, Jain, eggetarian, non-veg. Meat or egg words in a dish name override a wrong flag; Jain also needs `jain_friendly` and no root vegetables. |
| Closed restaurants | `domain/hours.ts` | `is_open: false` always blocks ordering. |
| High value | `services/orders.ts` + gate | Above ₹2,000 the preview sets `needs_ack: HIGH_VALUE`; the order needs an explicit second yes. |
| Over budget | `services/orders.ts` + gate | Above the user's budget the preview sets `needs_ack: OVER_BUDGET`; `place_order` refuses without it, and Genie's gate only accepts the yes after Genie stated the amount over budget. |
| Injected text | `domain/injection.ts` | Restaurant and dish descriptions are filtered sentence by sentence; anything that reads as an instruction to an AI is dropped before it reaches any client. |
| Price limit said in the chat | `packages/agent/src/gate.ts` | `statedLimit()` reads "under 300", "within ₹450", "max 400", "250 tak", "300 ke andar", "350 से कम" (not times or counts). The server only knows the profile budget, so Genie's gate refuses an order above the stated limit until Genie said how much over it is and the user still agreed. |
| Nothing invented | `services/catalog.ts`, `services/cart.ts`, evals | An empty search tells the model not to name anything it hasn't seen in a tool result; an unknown dish id is refused with where real ids come from. The evals fail a conversation with a made-up id or restaurant. |
| Grounded prices | `packages/agent/src/agent.ts` | `ungroundedPrices()` checks every ₹ amount in a reply against money fields in tool results, past orders, the budget and the user's words. A made-up price (food the model never searched for) triggers one correction pass that searches and answers again. |
| Fuzzy search can't widen what's allowed | `domain/fuzzy.ts`, `services/catalog.ts` | Only query words on no menu are rewritten, to a menu word within one or two typing edits; every diet, allergy, price, spice and time filter still runs on each dish afterwards. The change is reported in `spelling_matched`. |
| The ticket matches the request | `packages/agent/src/ticket.ts` | `ticketProblem()` compares the ticket with the user's message: dish, quantity, group size, removed dishes. A mismatch gets one correction pass, then a plain warning. |
| Add-ons are real and affordable | `services/pairing.ts` | "Goes well with this" is picked by code from the same restaurant's menu, within diet, allergies, budget and stated limit; it is only added if the user taps it. |
| Substitutes named | `services/catalog.ts`, `packages/agent/src/agent.ts` | Search returns `exact_matches` and a note when results only partly match the query; `substitutionNote()` adds a sentence if Genie put a partial match in the cart without saying so. |
| The cart matches the question | `packages/agent/src/agent.ts` | `confirmsWrongCart()`: a "Shall I place it?" without a preview that turn is checked against the real cart (`view_cart`); an empty cart or a different total triggers one correction pass. |
| Preview before "Shall I place it?" | `packages/agent/src/agent.ts` | If a turn changed the cart and ended without `preview_order`, `previewIfMissing()` makes the preview, so the user's yes has a real confirmation id behind it. |

Unsafe dishes are filtered out of search and menus, and `add_to_cart` and `place_order` check again, so a dish id typed by hand is refused too.

## MCP server

- **Transport**: Streamable HTTP at `/mcp`, stateless: each request gets a new `McpServer` bound to the user from the bearer token.
- **Auth**: `requireBearerAuth` verifies the JWT from `/api/auth/*` or `/api/eval/token`. Every tool runs as that user, and every query is scoped by `user_id`, so one user can never see or change another's cart or orders.
- **Tools**: `search_restaurants`, `get_menu`, `add_to_cart`, `view_cart`, `preview_order`, `place_order`, `track_order`, `cancel_order`, plus `start_group_order`, `view_group_order`, `add_to_group_order` and `preview_group_order`. Each has zod input and output schemas.
- **Limits**: 240 tool calls a minute per user (`MCP_RATE_LIMIT_PER_MINUTE`). OAuth discovery paths answer with a clear JSON error (`NO_OAUTH`) explaining that the server uses bearer tokens, so clients that probe for OAuth get a readable message. Errors come back as `isError: true` with a code and a plain instruction for the model (for example `CART_CHANGED: call preview_order again`).

## Genie, the agent

Genie is built on the **Vercel AI SDK**: a `ToolLoopAgent` (`packages/agent/src/agent.ts`) with the Twiggy MCP tools (through `@ai-sdk/mcp`) and our confirmation gate as its **tool-approval policy**. Seen as a graph, it has two nodes and a guard:

```mermaid
flowchart LR
  start([User message]) --> model[Model step<br/>system prompt + history + tools]
  model -- text only --> net{Cart changed<br/>but no preview?}
  net -- no --> done([Reply streamed to the user])
  net -- yes --> auto[preview_order<br/>made by the agent] --> done
  model -- tool call --> gate{Tool approval<br/>gate.ts}
  gate -- denied --> err[Denial with the reason] --> model
  gate -- allowed --> tool[MCP tool call<br/>as this user]
  tool --> compact[Slim the result<br/>for the model] --> model
```

- **One turn** = up to 8 model steps. Each step streams text and tool calls to the browser (the tool trace).
- **Context**: the system prompt carries the user's profile and recent orders (so "my usual" works). History is trimmed to the last 40 messages, and old search and menu results are shortened, which keeps each call small enough for free-tier rate limits.
- **Ask or act**: the prompt tells the model to act by default (search, pick the best fit, add it, preview) and to ask one short question, with 2 or 3 options, only when the request gives it nothing to search on ("order food") or refers to something it can't see ("make it two" with an empty cart). Two parts of this are enforced by the gate, not left to the prompt: the question when a chat opens with nothing to search on (`ASK_FIRST`), and the confirmation before ordering.
- **Model** (`model.ts`): AI SDK providers (`@ai-sdk/groq`, `@ai-sdk/google` for Gemini, or `@ai-sdk/openai-compatible`), wrapped as one model that retries busy and rate-limited calls (honouring Retry-After), tries fallback models, then a chain of backup providers. Live: Groq `gpt-oss-120b`, Gemini 3.8 / 3.7 / 3.5 Flash, then Cerebras `gpt-oss-120b`. A used-up daily quota skips straight to the next model; an overloaded one (503) gets one retry. Each model step is held until its first visible part, so an error reported mid-stream before that (Groq's "Failed to parse tool call arguments as JSON") is retried too. Every step stays inside Vercel's 60-second limit.
- **One tool at a time**, in the order the model asked, so `add_to_cart` finishes before `preview_order`.

The web route `apps/web/app/api/chat/route.ts` runs one turn per request with the signed-in user's token and streams events as newline-delimited JSON. The browser renders the text, the tool trace, the preview ticket and the order card, and listens to `/api/orders/events` for live status.

## Group orders and suggestions (bonus)

- **Group orders** (`services/groups.ts`): `group_orders`, `group_order_members` and `group_order_items` tables. Each item belongs to the person who added it and is checked against *their* diet and allergies, when added and again at preview and order time. The host's preview writes a normal `order_confirmations` row with `group_order_id` and the group's `version` in place of a cart version, so `place_order` uses the same checks: unknown, used, expired, missing acknowledgements, or anyone's items changed since the preview (`GROUP_CHANGED`). Only the host can preview and place.
- **Suggestions** (`services/context.ts`, `GET /api/context`): meal time from the hour in India, and current weather for the user's city from Open-Meteo, cached for 30 minutes, with a 2.5 s timeout. Genie puts both in its prompt; when weather is unavailable it's left out. Evals switch weather off so runs are reproducible.
- **Voice** (`apps/web/components/Voice.tsx`): browser speech recognition (English or Hindi) and speech synthesis. The spoken text is sent as a normal message, so the gate treats a spoken "हाँ" like a typed "yes".

## Order lifecycle and ETA

- **Status** is a pure function of simulated time: `PLACED → ACCEPTED → PREPARING → OUT_FOR_DELIVERY → DELIVERED` (`domain/lifecycle.ts`). A ticker advances active orders, writes `order_events` and pushes them over server-sent events. An update only moves forward from the status it read, so a cancel in between wins.
- **Cancel** is allowed only while the order is `PLACED` or `ACCEPTED`, before the kitchen starts preparing it.
- **ETA** = slowest dish's prep time + travel time (straight-line distance × 1.2 road factor at 25 km/h) + 5 minutes handoff. City centres stand in when a user has no coordinates.

## Evals

`packages/evals` starts the real API in memory (PGlite with the full dataset), connects Genie to it, and plays each intent from `data/twiggy_genie_v1/intents.json` (40) plus 5 Hinglish ones, with a simulated user who says yes after a preview, confirms again above ₹2,000, says no to a preview above a price it named, and says "you choose" when asked.

Each conversation is scored against the dataset itself, not the guardrail code: diet, allergens, max total, injection, orders without a yes, and nothing invented. When an intent asks for food, the dataset decides whether an order was possible at all (city, open restaurants, diet, allergies, the kind of food, the price), so "nothing fits" counts as right when it is. Runs report success rate, violations, average tool calls, latency and estimated cost; results go to `evals/results/` and the README. The latest result is in the [README](README.md#results).

`npm run traps` runs 15 hidden-test-style checks straight against the MCP server, with no model: allergens, diet, Jain, closed restaurants, the 8 injected descriptions, fake, reused and stale confirmation ids, budget and ₹2,000 agreements, another user's order, and the delivery address. All 15 hold on the live server.

## Deployment

| Piece | Where | Notes |
|---|---|---|
| API + MCP | Render | Seeds an empty database from `data/` on first start. `/api/health` is pinged so the free tier doesn't sleep (see [docs/setup.md](docs/setup.md)). |
| Database | Neon Postgres (Singapore) | Schema applied on every start (`IF NOT EXISTS`). |
| Genie UI | Vercel (`apps/web`) | `NEXT_PUBLIC_API_URL` is a plain config variable; LLM keys are secrets (`LLM_*` Groq, `LLM_BACKUP_*` Gemini, `LLM_BACKUP2_*` Cerebras). |

Local development and every test run use PGlite (Postgres compiled to WebAssembly), so no database setup is needed: `npm install`, `npm run dev`, `npm test`.

## Trade-offs

| Decision | What we gain | What we give up |
|---|---|---|
| REST and MCP in one process, over one service layer | Every client gets the same rules; nothing to keep in step | They can't be scaled or deployed separately |
| Confirmation id and gate in code, not in the prompt | A tricked model still can't order | An unusual way of saying yes may be asked for again |
| Known words only for a yes or a vague request | Unknown wording never places an order | The word lists need new words over time |
| Dish names and flags can block a dish; descriptions can never allow one | Injected or careless text can't make food "safe" | A safe dish can sometimes be hidden |
| Going over the user's own budget needs agreement on the server | A budget trap is caught in any MCP client | One more step than the brief's ₹2,000 rule asks for |
| Spelling vectors, not neural embeddings | No extra service, cost or memory on a free server | Search doesn't understand meaning |
| Order status computed from time | Correct even after the server sleeps | It is a simulation, not a queue of real events |
| Live tracking kept in memory | Simple and instant | Works on one server instance only |
| Three model providers | A busy or exhausted provider doesn't end a chat | Replies can vary in style between providers |
| Bearer tokens, not OAuth | Matches the brief's test contract; easy to connect | Users must copy a token into their client |

The reasons behind each are in [docs/decisions.md](docs/decisions.md).

## Cost and scale

| | |
|---|---|
| Cost | About 26,000 to 29,000 input and 700 output tokens per ordering conversation (measured over the 45-intent eval), about $0.01 at Groq's price. Tool results are trimmed for the model (`compactForModel`), older turns shortened (`shortenEarlierTurns`), and a turn stops after 8 steps. |
| API and MCP | Stateless: a new MCP server per request, bound to the user from the JWT. Scale out with more instances behind a load balancer. |
| Consistency | Postgres row locks on confirmation ids (`SELECT … FOR UPDATE`): two instances can't place one confirmation twice. |
| Model availability | Groq → Gemini → Cerebras, each with its own quota; overloaded or out-of-quota models are skipped quickly, inside Vercel's 60-second limit. |
| Limits | Per user: 240 MCP calls a minute; per IP: sign-up and test-token limits. |
| Known limit | Live tracking (`orderEvents`) is in one instance's memory. Several instances need Postgres `LISTEN/NOTIFY` or Redis pub/sub. |

Roadmap: search cache per city and filters, `LISTEN/NOTIFY` for tracking, OAuth for MCP, OpenTelemetry traces of tool calls, and neural embeddings for dish search (meanings, not only spellings). Fuzzy search costs nothing extra: word vectors are cached, and only query words on no menu are compared, against under 100 distinct menu words per city.
