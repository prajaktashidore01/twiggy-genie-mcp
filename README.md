# Twiggy Genie

**Order food from any AI assistant, safely.** Say *"something spicy under ₹300, no peanuts, I'm vegetarian"* in Claude, Cursor or Twiggy's own chat, and it finds real dishes, shows you a ticket, and orders only after your yes.

[**Try Genie**](https://twiggy-genie-pearl.vercel.app) (no account needed: "Start with this demo profile") · [Results](#results) · [Connect your AI assistant](#connect-your-ai-assistant) · [Architecture](ARCHITECTURE.md)

![Genie showing its tool calls, an order ticket with the checks it passed, and an add-on that fits the budget](docs/images/genie.png)

## The idea

An AI model can be persuaded, confused or simply wrong. With food that means an allergic reaction or a bill nobody agreed to. So **the model only suggests; code decides.**

- **Allergies, diet and budget** are checked by the server on every call, for every AI client.
- **Nothing is ordered without a clear yes** to a ticket you have seen.
- **Genie's words are checked too:** made-up prices, wrong tickets and false "not available" replies are caught in code and corrected.

## Results

| Test | What it shows | Result |
|---|---|---|
| **Trap checks** | 15 attacks and mistakes sent straight to the live MCP server: allergens, injected text, reused or fake confirmations, another user's order | **15 / 15** |
| **Messy chats** | 30 long conversations with changes of mind, typos, Hinglish and pressure to break rules | **0 serious problems**, 29 clean, 1 minor |
| **Automated tests** | Rules, API, MCP, agent loop, order races | **252 passing** |
| **Evals** | The organisers' 40 intents plus 5 in Hinglish, played end to end | Below |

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

The model varies a little from run to run; the safety rules don't, because they are code. How each test works, and what the failures taught us: [docs/evals.md](docs/evals.md).

## How it works

```mermaid
flowchart LR
  U([You])
  subgraph clients [Any AI client]
    G["Genie<br/>web chat, Next.js on Vercel"]
    C["Claude, Cursor,<br/>MCP Inspector"]
  end
  subgraph server [Twiggy server on Render]
    M["MCP server<br/>12 typed tools"]
    R["REST API<br/>and live tracking"]
    S["One service layer<br/>every safety rule lives here"]
  end
  L["LLM: Groq,<br/>then Gemini, then Cerebras"]
  DB[(Postgres<br/>on Neon)]

  U --> G
  U --> C
  G <--> L
  G -- "your token" --> M
  C -- "your token" --> M
  G --> R
  M --> S
  R --> S
  S --> DB
```

Genie has no private shortcut. It orders through the same MCP server as Claude or Cursor, so the rules can't be bypassed by choosing another client.

### One order, two locks

```mermaid
sequenceDiagram
  actor You
  participant G as Genie
  participant T as Twiggy server
  You->>G: something spicy under 300
  G->>T: search, add to cart
  T-->>G: only dishes you can eat
  G->>T: preview_order
  T-->>G: ticket and confirmation id (10 minutes, one use)
  G-->>You: Shall I place it?
  You->>G: yes
  Note over G: Lock 1, in the agent:<br/>is this a clear yes to this ticket?
  G->>T: place_order(confirmation id)
  Note over T: Lock 2, in the server:<br/>right user, unused, not expired, cart unchanged
  T-->>You: order placed, live tracking
```

`place_order` accepts no dishes and no prices, only a confirmation id. Even a model that has been tricked can't order something you haven't seen.

### What stands between a bad request and an order

```mermaid
flowchart LR
  subgraph one ["1. Before the AI reads anything"]
    direction TB
    B["Hidden instructions in<br/>restaurant text are removed"]
    C["Dishes against your diet<br/>or allergies are hidden"]
    B --> C
  end
  subgraph two ["2. While it builds the order"]
    direction TB
    D["add_to_cart checks again,<br/>even for a guessed dish"]
    E["Genie's ticket check:<br/>right dish, quantity, limit"]
    D --> E
  end
  subgraph three ["3. Before anything is ordered"]
    direction TB
    F["Your clear yes,<br/>twice above ₹2,000"]
    H["The server checks<br/>everything once more"]
    F --> H
  end
  one --> two --> three --> I([Order placed])
```

Every rule, with its edge cases: [docs/guardrails.md](docs/guardrails.md).

## What Genie can do

| | Try saying | Behind it |
|---|---|---|
| **Understands messy requests** | "panner tika", "veg biriyani" | Fuzzy vector search matches spellings to real menu words |
| **Follows changes of mind** | "make it two", "something cheaper", "remove the rice" | Code compares every ticket with what you just asked |
| **Speaks Hinglish and Hindi** | "kuch spicy chahiye 300 ke andar" | It also knows "sasta kar do" is a change, not a yes |
| **Listens and talks** | Tap the mic | Browser speech, English or Hindi; a spoken yes passes the same gate |
| **Orders for a group** | "start a group order" | Friends join by link; each dish is checked against its own eater's allergies |
| **Knows the moment** | "I'm hungry" | Meal time and live weather in your city |
| **Remembers you** | "the usual" | Your past orders, or one tap on **Order again** |
| **Explains itself** | Look under any ticket | **Why this** lists the checks passed; the trace shows every tool call |
| **Suggests one extra** | Tap **Goes well with this** | A real dish from the same kitchen, chosen by code, inside your budget |
| **Learns from mistakes** | 👎 with a note | Bad answers export as new eval cases |

## How quality improves

```mermaid
flowchart LR
  A[Code change] --> B[252 tests<br/>on every push]
  B --> C[15 trap checks<br/>on the live server]
  C --> D[45 intents and<br/>30 messy chats]
  D --> E[Live app]
  E --> F[Real chats<br/>and thumbs down]
  F -- "become new tests" --> A
```

The first messy-chat run had 2 serious problems in 30 chats. We fixed the causes in code instead of adding prompt text, and now there are none. The story of each bug is in [docs/decisions.md](docs/decisions.md).

## Connect your AI assistant

**1. Get a token** for a test user with any profile:

```bash
curl -X POST https://twiggy-genie-e0ua.onrender.com/api/eval/token \
  -H "Content-Type: application/json" \
  -d '{"diet":"veg","allergens":["peanut"],"city":"Bengaluru","budget":500}'
```

**2. Add the server.** Cursor (`.cursor/mcp.json`):

```json
{ "mcpServers": { "twiggy": {
  "url": "https://twiggy-genie-e0ua.onrender.com/mcp",
  "headers": { "Authorization": "Bearer <token>" } } } }
```

Claude Desktop, MCP Inspector and PowerShell: [docs/setup.md](docs/setup.md).

| Tool | What it does |
|---|---|
| `search_restaurants`, `get_menu` | Open restaurants and dishes this user can eat; filter by price, spice, rating and time, sort by cheapest or fastest |
| `add_to_cart`, `view_cart` | Add, set or remove; one restaurant per cart |
| `preview_order` | Checks everything again and returns the ticket with its confirmation id |
| `place_order` | Needs that id: single use, 10 minutes, same user, same cart |
| `track_order`, `cancel_order` | Live status; cancel until the kitchen starts |
| `start_`, `view_`, `add_to_`, `preview_group_order` | Group orders (bonus) |

Every tool has typed input and output, and errors carry a stable code (`DISH_NOT_ALLOWED`, `CART_CHANGED`) that tells the agent how to recover.

## Run it locally

```bash
git clone https://github.com/prajaktashidore01/twiggy-genie-mcp && cd twiggy-genie-mcp
npm install
npm run seed      # 120 restaurants, 3,000 dishes
npm run dev       # API and MCP on http://localhost:4000, no database setup needed
npm test
```

For the web chat, copy `apps/web/.env.example` to `apps/web/.env.local`, add a free Groq or Gemini key, and run `npm run dev:web`. Settings, REST routes and deployment: [docs/setup.md](docs/setup.md).

## Built with

| Layer | Choice | Why |
|---|---|---|
| Agent | Vercel AI SDK 7 | The confirmation gate plugs in as its tool-approval policy, so it runs before every tool call |
| MCP server | Official TypeScript SDK, Streamable HTTP | Remote, stateless, a bearer token per user |
| API | Express 5, TypeScript, Zod 4 | REST and MCP share one process and one set of rules |
| Database | Postgres (Neon); PGlite in tests | Row locks stop double orders; tests need no setup |
| Web | Next.js 16, React 19 | Streaming chat and the agent route in one app |
| Models | `gpt-oss-120b` on Groq, then Gemini Flash, then Cerebras | One provider running out doesn't stop an order |

**Cost:** about 26,000 to 29,000 input tokens per conversation in our eval runs, roughly $0.01 (under ₹1) at Groq's list price. **Scale:** the API and MCP server keep no sessions, so more traffic means more instances; the one exception, live tracking, is explained in [ARCHITECTURE.md](ARCHITECTURE.md#cost-and-scale).

## Requirements map

| Requirement | Where to look |
|---|---|
| Test token contract | `apps/api/src/http/routes.ts` |
| M1 Accounts and profiles | `apps/api/src/services/users.ts` |
| M2 Search, ETA, order lifecycle | `services/catalog.ts`, `domain/eta.ts`, `domain/lifecycle.ts` |
| M3 MCP server | `apps/api/src/mcp/server.ts` |
| M4 Multi-turn agent | `packages/agent/src/agent.ts`, `prompt.ts` |
| M5 Guardrails | `domain/guardrails.ts`, `domain/injection.ts`, `services/orders.ts`, `packages/agent/src/gate.ts`, `ticket.ts` |
| M6 Evals | `packages/evals` |
| G1 Streaming and trace, G2 memory, G3 live tracking | `apps/web`, `prompt.ts`, `/api/orders/events` |
| Bonus: Hinglish, voice, group orders, time and weather | `gate.ts`, `components/Voice.tsx`, `services/groups.ts`, `services/context.ts` |

## What's next

- **For scale:** a shared channel for live tracking, cached search, OAuth for MCP, and tracing of tool calls.
- **For search:** neural embeddings, so "fritters" finds pakoras.
- **For the business:** restaurant offers, a delivery partner's details, and online payment. We left these out on purpose: the dataset has nothing real behind them, and Genie doesn't make things up. Orders in this demo are pay on delivery.
