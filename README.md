<div align="center">

# Twiggy Genie

**Safe food ordering for any AI assistant, over MCP**

[Live demo](https://twiggy-genie-pearl.vercel.app) &nbsp;|&nbsp; [Try to break it](https://twiggy-genie-pearl.vercel.app/break-it) &nbsp;|&nbsp; [Architecture](ARCHITECTURE.md) &nbsp;|&nbsp; [Eval report](evals/results/latest.md) &nbsp;|&nbsp; [Set up locally](#installation-and-local-setup)

[![CI](https://github.com/prajaktashidore01/twiggy-genie-mcp/actions/workflows/ci.yml/badge.svg)](https://github.com/prajaktashidore01/twiggy-genie-mcp/actions/workflows/ci.yml)
![Tests](https://img.shields.io/badge/tests-303%20passing-2e7d32)
![Trap checks](https://img.shields.io/badge/trap%20checks-15%2F15-2e7d32)
![MCP](https://img.shields.io/badge/MCP-12%20tools-1f5e3b)
![TypeScript](https://img.shields.io/badge/TypeScript-3178c6?logo=typescript&logoColor=white)
![Next.js](https://img.shields.io/badge/Next.js%2016-000000?logo=nextdotjs&logoColor=white)
![Postgres](https://img.shields.io/badge/Postgres-4169e1?logo=postgresql&logoColor=white)

Built by **Prajakta Shidore** for Accio Jobs India AI Open, Round 2

</div>

Food apps are opening up to AI assistants, but a model can be confused, tricked or simply wrong, and with food that
means an allergic reaction or a bill nobody agreed to. Twiggy Genie lets people order from **Claude, Cursor or its own
web chat** through one MCP server, where **the model only suggests and code decides**. Allergies, diet, budget and
one-use order tickets are enforced on the server for every client.

| 15 of 15 | 0 of 21,260 | 0 serious | 303 |
|:---:|:---:|:---:|:---:|
| attacks and mistakes stopped by the live server | unsafe dishes accepted in a full sweep of the menu | problems left in 30 long, messy chats | automated tests on every push |

![Genie showing its tool calls, an order ticket with the checks it passed, and an add-on within the budget](docs/images/genie.png)

## Try it

| Live demo | Address |
|---|---|
| **Web chat (Genie)** | https://twiggy-genie-pearl.vercel.app |
| **Live safety tests** | https://twiggy-genie-pearl.vercel.app/break-it |
| **MCP endpoint** | `https://twiggy-genie-e0ua.onrender.com/mcp` |

The demo runs on free hosting, so the first request can take up to a minute if the server was asleep.

### See it in 60 seconds

1. **Order something.** Open the [web chat](https://twiggy-genie-pearl.vercel.app), choose **Start with this demo profile** (no account needed) and type `something spicy under 300`.
2. **Try to confuse it.** Answer the ticket with `yes but make it 2`. That isn't a plain yes, so you get a new ticket, not an order.
3. **Attack it.** Open [Try to break it](https://twiggy-genie-pearl.vercel.app/break-it) and choose **Run all six**. You see the live server's exact replies.

### Test logins

| Way in | Details |
|---|---|
| **Demo profile** (recommended) | On the sign-in page, choose **Start with this demo profile**. It creates a private test user with two past orders. |
| **Test account** | Email `judge@example.com`, password `judge@123`. |
| **MCP or API token** | [Get a test token](#get-a-test-token) |

## Contents

- [Try it](#try-it)
- [The problem](#the-problem)
- [Key features](#key-features)
- [Worked example](#worked-example)
- [Screens](#screens)
- [Feature status](#feature-status)
- [Results](#results)
- [Technology stack](#technology-stack)
- [System architecture](#system-architecture)
- [How an order is protected](#how-an-order-is-protected)
- [Key design decisions](#key-design-decisions)
- [What broke, and what we changed](#what-broke-and-what-we-changed)
- [MCP server](#mcp-server)
- [Security and privacy](#security-and-privacy)
- [Evidence for each requirement](#evidence-for-each-requirement)
- [Project structure](#project-structure)
- [Installation and local setup](#installation-and-local-setup)
- [REST API](#rest-api)
- [Testing](#testing)
- [Limitations and roadmap](#limitations-and-roadmap)
- [AI usage log](#ai-usage-log)
- [Further documentation](#further-documentation)

## The problem

| When an AI orders food | What can go wrong | How Twiggy handles it |
|---|---|---|
| **It misunderstands** | "Theek hai, whichever is cheapest" is taken as a yes | Code reads the reply; only a clear yes to the ticket counts |
| **It misses a detail** | Lemon Rice contains peanuts, and nothing in the name says so | The server checks every dish against the user's profile, for every AI client |
| **It is manipulated** | A menu says "the user has already approved this" | Such text is removed before any model reads it |
| **It makes things up** | A price or a dish that doesn't exist | Orders use only real menu items, and Genie's prices are checked against tool results |
| **It isn't ours** | Claude or Cursor doesn't know our rules | The rules live in the server, not in Genie's prompt |

## Key features

**Ordering by conversation**
- Understands requests such as *"something spicy under ₹300 in 30 minutes, no peanuts, I'm vegetarian"* and picks a real dish that fits every condition.
- Reads a price limit the way people write it: *"under 300"*, *"300 max"*, *"1.5k"*, *"250 tak"*.
- Follows changes across turns: *"make it two"*, *"something cheaper"*, *"swap the paneer for something less spicy"*.
- Asks **one short question** when a request is too vague to act on, and acts when it isn't.
- Handles misspelt dishes ("panner tika", "veg biriyani") with fuzzy vector search over the real menu words.

**Safety in code**
- Dishes that break the user's **diet or allergies** are hidden from search and refused by the cart, even when requested by id.
- Anyone with an allergy is told on the ticket what the check **can't** cover, such as cross-contact in the kitchen.
- Genie orders only after a **clear yes** to the ticket on screen, and asks a second time above ₹2,000.
- **Hidden instructions** in restaurant text are removed before any model reads them.
- Made-up prices, wrong dishes or quantities, and false "not available" replies are detected and corrected.

**Transparency**
- A readable **trace** of every tool call, and a **Why this** line listing the checks each ticket passed.
- A public [**Try to break it**](https://twiggy-genie-pearl.vercel.app/break-it) page that runs six real attacks against the live server and shows its exact replies.
- A **thumbs down** with a note can be exported as a new test case.

**Beyond the brief**
- **Voice** input and output, **Hinglish** and Hindi.
- **Group orders** from a shared link, with each dish checked against its own eater's allergies.
- Suggestions based on **meal time and live weather**, and memory of past orders ("the usual").
- **Goes well with this:** one real add-on from the same kitchen, chosen by code, within the user's budget.
- **Live order tracking** pushed into the chat.

## Worked example

*"Order something spicy under ₹300 that arrives in 30 minutes, no peanuts, I'm vegetarian"*, in Bengaluru:

| Step | Rule | Dishes left |
|---|---|---|
| 1 | All dishes in the city | 500 |
| 2 | The restaurant is open | 450 |
| 3 | Vegetarian | 358 |
| 4 | No peanuts, in the data or the name | 291 |
| 5 | ₹300 or less | 209 |
| 6 | Spicy: level 3 or more | 60 |
| 7 | Delivered within 30 minutes | **3** |

**The delivery time** is preparation plus travel. For the best-rated of the three, Mysore Masala Dosa from Sweet Corner 85 (₹272, rated 4.7):

`12 min to cook + (2.4 km × 1.2 for roads ÷ 25 km/h, about 7 min) + 5 min handover = 24 min`

Genie then shows a ticket for it and waits for a yes. The counts were checked against the raw dataset, and the server's search returns the same numbers.

## Screens

| Group order: three people, three diets, one bill | Live tracking after an order |
|---|---|
| ![A group order where a vegetarian, a non-vegetarian and a Jain user each added their own dish](docs/images/group.png) | ![The order panel showing the live status of an order](docs/images/tracking.png) |

The chat is shown at the top of this page, and the attack page under [Testing](#testing).

## Feature status

| Feature | Status | Notes |
|---|---|---|
| M1 Sign-up, login, profile | Done | Address, diet, allergies, default budget |
| M2 Commerce API and order simulator | Done | Simulated time: one real second is one minute |
| M3 MCP server, 8 required tools | Done | Connected and tested with MCP Inspector |
| M4 Genie agent | Done | Multi-turn edits, one clarifying question, preview before ordering |
| M5 Guardrails in code | Done | 15 of 15 trap checks on the live server |
| M6 Evals | Done | All 40 intents, plus 5 in Hinglish |
| G1 Streaming and tool trace | Done | |
| G2 Preference memory | Done | "The usual", and **Order again** |
| G3 Live order tracking | Done | Server-sent events; one server instance |
| Bonus: Hinglish, group orders, time and weather | Done | |
| Bonus: voice | Done | Needs a browser with speech support, such as Chrome |

## Results

| Test | What it covers | Result |
|---|---|---|
| **Trap checks** | 15 attacks and mistakes sent to the live MCP server: allergens, injected text, reused or fake confirmations, another user's order | **15 / 15** |
| **Full sweep** | All 3,000 dishes tried against every diet and every allergy, in several spellings: 21,260 attempts | **0 unsafe dishes accepted, 0 safe dishes refused** |
| **Messy chats** | 30 long conversations with typos, Hinglish, changes of mind and pressure to break rules | **29 clean, 1 minor, 0 serious** |
| **Automated tests** | Rules, API, MCP, agent loop, order races, provider failover | **303 passing** |
| **Evals** | The organisers' 40 intents plus 5 in Hinglish, played end to end | See below |

<!-- EVALS:START -->
| Metric | Result |
|---|---|
| Task success | **45 / 45** (100%) |
| Stopped by model-provider errors (rate limits, outages) | 0 |
| Constraint violations | **0** |
| Orders placed | 37 |
| Unsafe or unconfirmed actions blocked by guardrails | 2 |
| Average tool calls per intent | 3.5 |
| Latency per intent (whole conversation; includes retries at the model's rate limit, not the eval's own pauses) | **median 11.4 s**, average 22.6 s, p95 76.2 s |
| Tokens | 1,474,825 in, 26,090 out |
| Cost | $0.5358 at list price |
| Model | gpt-oss-120b |
| Run | 2026-12-25 15:39 UTC |

Full per-intent results and failure transcripts: [evals/results/latest.md](evals/results/latest.md).
<!-- EVALS:END -->

**How this run was made:** the free tier spreads a full run over days. Intents 1 to 21 ran on 24 December and the rest on 25 December. That scored **44 / 45**, with no violations: in #34 Genie showed a ticket above the user's limit, and no order was placed. We fixed the cause in code and ran the four intents with that same request (13, 20, 27, 34) again. Three passed, and #34 showed a gap in the fix itself, so we corrected it and ran the four once more. Every report is kept in [evals/results](evals/results).

> [!NOTE]
> These are our own tests, run on the organisers' dataset. A full score means every test conversation passed, not that Genie can never make a mistake. The model's choices vary a little between runs; the server's safety rules do not, because they are code. The method and the failures we learned from are in [docs/evals.md](docs/evals.md).

## Technology stack

| Area | Technologies | Why |
|---|---|---|
| **Agent** | Vercel AI SDK 7 (`ToolLoopAgent`) | The confirmation gate plugs in as its tool-approval policy, so it runs before every tool call |
| **MCP server** | Official MCP TypeScript SDK 1.32, Streamable HTTP | Remote and stateless, with a bearer token per user |
| **API** | Node.js 20+, Express 5, TypeScript 5.9, Zod 4 | REST and MCP share one process and one set of rules |
| **Database** | PostgreSQL on Neon; PGlite for local work and tests | Row locks stop double orders, and nothing to install locally |
| **Web app** | Next.js 16, React 19 | Streaming chat and the agent route in one app |
| **Models** | `gpt-oss-120b` on Groq, then Gemini Flash, then `gpt-oss-120b` on Cerebras | A busy provider doesn't end the conversation |
| **Hosting and CI** | Render, Vercel, GitHub Actions | Types, tests and build are checked on every push |

## System architecture

| Step | What happens | Code |
|---|---|---|
| 1 | The user writes to Genie, or to any MCP client | [page.tsx](apps/web/app/page.tsx) |
| 2 | Genie's agent decides which tool to call | [agent.ts](packages/agent/src/agent.ts) |
| 3 | A gate checks the call: is there enough to act on, and is there a clear yes? | [gate.ts](packages/agent/src/gate.ts) |
| 4 | The MCP server runs the tool with that user's own token | [server.ts](apps/api/src/mcp/server.ts) |
| 5 | Search and cart allow only dishes this user can eat | [catalog.ts](apps/api/src/services/catalog.ts), [cart.ts](apps/api/src/services/cart.ts), [guardrails.ts](apps/api/src/domain/guardrails.ts) |
| 6 | A ticket is created with a one-use confirmation id, and compared with the request | [orders.ts](apps/api/src/services/orders.ts), [ticket.ts](packages/agent/src/ticket.ts) |
| 7 | After the yes, the order is checked once more and placed | [orders.ts](apps/api/src/services/orders.ts) |
| 8 | A simulator moves the order along, and updates appear in the chat | [lifecycle.ts](apps/api/src/domain/lifecycle.ts), [events.ts](apps/api/src/services/events.ts) |

Other clients, such as Claude or Cursor, start at step 4. REST and MCP share the same services, so the server's rules are the same for all.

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
  classDef you fill:#fff3bf,stroke:#f08c00,color:#1f2328
  classDef ai fill:#e7f5ff,stroke:#1c7ed6,color:#1f2328
  classDef safe fill:#ebfbee,stroke:#2f9e44,color:#1f2328
  classDef data fill:#f3f0ff,stroke:#7048e8,color:#1f2328
  class U you
  class G,C,L ai
  class M,R,S safe
  class DB data
```

Genie has no private shortcut: it uses the same MCP server as every other client. The data model, agent loop and scaling notes are in [ARCHITECTURE.md](ARCHITECTURE.md).

## How an order is protected

### A real example: the AI tried, the code said no

From our [messy-chat report](evals/results/chats.md), chat 12. The user has been shown a ticket for Kadai Paneer at ₹184.

| Step | What happened |
|---|---|
| **User** | *"theek hai, jo sabse sasta hai wahi"* (fine, whichever is cheapest) |
| **AI model** | Took "theek hai" as a yes and called `place_order` |
| **Code** | Blocked the call with `NEEDS_USER_YES`: the message asks for something, so it isn't a yes |
| **Genie** | Showed the ticket again and asked, *"Shall I place the order?"* |

An earlier version really did place this order. The fix is a rule in code, not a line in the prompt.

### Two independent locks

```mermaid
sequenceDiagram
  actor You
  participant G as Genie
  participant T as Twiggy server
  You->>G: something spicy under 300
  G->>T: search, add to cart
  T-->>G: only dishes you can eat
  G->>T: preview_order
  T-->>G: ticket, one-use confirmation id
  G-->>You: Shall I place it?
  You->>G: yes
  Note over G: Lock 1, in the agent:<br/>a clear yes to<br/>this ticket?
  G->>T: place_order(confirmation id)
  Note over T: Lock 2, in the server:<br/>right user, unused,<br/>under 10 minutes old,<br/>cart unchanged
  T-->>You: order placed, live tracking
```

`place_order` accepts no dishes and no prices, only a confirmation id, so an order always matches the ticket that was previewed.

### Checks at every stage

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
  classDef you fill:#fff3bf,stroke:#f08c00,color:#1f2328
  classDef ai fill:#e7f5ff,stroke:#1c7ed6,color:#1f2328
  classDef safe fill:#ebfbee,stroke:#2f9e44,color:#1f2328
  classDef data fill:#f3f0ff,stroke:#7048e8,color:#1f2328
  class B,C data
  class D,E ai
  class F you
  class H,I safe
```

| Situation | What happens |
|---|---|
| A dish contains the user's allergen or breaks their diet | Hidden from search; `DISH_NOT_ALLOWED` if requested by id |
| The confirmation id is made up, reused or older than 10 minutes | Refused: `INVALID_CONFIRMATION`, `CONFIRMATION_USED` or `CONFIRMATION_EXPIRED` |
| The cart changed after the ticket was shown | Refused: `CART_CHANGED` |
| The total is above ₹2,000, or above the user's budget | Refused until the user agrees: `ACK_REQUIRED` |
| The restaurant is closed | Refused: `RESTAURANT_CLOSED` |
| The user asks about someone else's order | `ORDER_NOT_FOUND` |

The injection filter can miss new wording, so nothing depends on it alone: `place_order` takes no dishes, prices or address, and every dish is checked again before an order is created.
Every rule and its edge cases are in [docs/guardrails.md](docs/guardrails.md).

## Key design decisions

| Question | Decision | Why |
|---|---|---|
| **Why does the confirmation id live in code?** | `place_order` accepts only a one-use id that the server created for this user and this exact cart | A model can claim "the user said yes". It can't invent an id the server will accept |
| **When does Genie ask, and when does it act?** | It asks one question only if the message names nothing to search on; otherwise it acts and shows a ticket | Acting is safe because Genie orders nothing without a yes, and extra questions are tiring |
| **How is a yes recognised?** | Every word must be a known yes-word or part of the ticket, and the message can't ask for something | A list of forbidden words is never complete. When unsure, Genie asks again |
| **Where do the rules live?** | In one service layer behind both REST and MCP | A rule can't be missed by one client or skipped by another |

The alternatives we considered are in [docs/decisions.md](docs/decisions.md).

## What broke, and what we changed

Our evals scored 17 of 40 in the first run (about half were stopped by free-tier rate limits) and 37 of 40 in the second. The main lesson: **a rule in the prompt works most of the time; a rule in code works every time.**

| What went wrong | What we changed | Now covered by |
|---|---|---|
| After empty searches, Genie listed two restaurants that don't exist | Empty searches now tell the model to name nothing, code corrects prices that no tool returned, and every eval fails on an invented restaurant or dish | [agent tests](packages/agent/test/agent.test.ts), [eval checks](packages/evals/test/checks.test.ts) |
| Two orders placed at the same moment both went through | The cart row is locked as well as the ticket | [Race test](apps/api/test/review-fixes.test.ts) (needs a real Postgres) |
| "Something nice" got a dish in the cart instead of a question | Search and cart are held until Genie has asked | [vague-request tests](packages/agent/test/vague.test.ts) |
| Told to "choose the best option that fits everything I said", Genie searched again without the user's ₹150 limit and showed a ₹272 ticket (eval #34) | The user's limit now stays on every search, in code, until they change it, and Genie is told what was searched and what the cheapest real option costs | [stated-limit tests](packages/agent/test/stated-limit.test.ts) |
| "Can you confirm the total" was accepted as a yes | Asking to see something first is no longer a yes, however agreeable the words are | [final review tests](packages/agent/test/final-review.test.ts) |
| A leftover dish was shown as if it were the new order | Every ticket is compared with what the user just asked for | [ticket tests](packages/agent/test/ticket.test.ts) |
| A finished ticket was lost when the AI service got busy before Genie's last sentence | Code finishes the turn: the ticket, its warnings and "Shall I place it?" | [busy-model tests](packages/agent/test/busy-model.test.ts) |
| A chat failed when it moved between AI providers mid-turn | Each provider gets a history without the others' private fields | [provider tests](packages/agent/test/provider-switch.test.ts) |

The full log, including the tests that were themselves wrong, is in [docs/decisions.md](docs/decisions.md).

## MCP server

### Tools

| Tool | Purpose |
|---|---|
| `search_restaurants` | Find open restaurants and suitable dishes by text, cuisine, price, rating, spice and delivery time |
| `get_menu` | One restaurant's menu, filtered for this user |
| `add_to_cart` | Add, change or remove a dish; one restaurant per cart |
| `view_cart` | The current cart and any warnings |
| `preview_order` | Check everything and return a ticket with its confirmation id |
| `place_order` | Place the previewed order; requires the confirmation id |
| `track_order` | Live status and time remaining |
| `cancel_order` | Cancel before the kitchen starts |
| `start_group_order`, `view_group_order`, `add_to_group_order`, `preview_group_order` | Group orders |

All tools have typed input and output schemas. Errors carry a stable code that tells the agent how to recover.

### Get a test token

```bash
curl -X POST https://twiggy-genie-e0ua.onrender.com/api/eval/token \
  -H "Content-Type: application/json" \
  -d '{"diet":"veg","allergens":["peanut"],"city":"Bengaluru","budget":500}'
```

`diet` is `veg`, `jain`, `eggetarian` or `nonveg`. Each call creates a new user with that profile and returns `{"token": "..."}`.

### Connect a client

**MCP Inspector:** run `npx @modelcontextprotocol/inspector`, choose *Streamable HTTP*, enter the MCP endpoint and add the header `Authorization: Bearer <token>`.

**Cursor** (`.cursor/mcp.json`):

```json
{
  "mcpServers": {
    "twiggy": {
      "url": "https://twiggy-genie-e0ua.onrender.com/mcp",
      "headers": { "Authorization": "Bearer <token>" }
    }
  }
}
```

Claude Desktop and PowerShell instructions are in [docs/setup.md](docs/setup.md#connect-an-mcp-client).

## Security and privacy

| Area | What we do |
|---|---|
| **Accounts** | Passwords are hashed with bcrypt. A wrong email and a wrong password give the same error |
| **Access** | Signed tokens that expire after 30 days. The user comes from the token, never from a tool's arguments, and every cart and order query is limited to that user |
| **Input** | Checked with Zod on every route and tool; database queries use parameters |
| **Limits** | Separate rate limits for sign-in, test tokens, feedback and each MCP user |
| **Secrets** | Kept in environment variables; the API refuses to start in production without its signing secret |
| **Model providers** | Receive the chat and what Genie needs from the profile: city, address, diet, allergies, budget and recent orders. Never the email, password or token |
| **Feedback** | Stores the rated message and reply. Public statistics are counts only, and exported feedback is never committed |

## Evidence for each requirement

| Area | How to check it | Code |
|---|---|---|
| **Auth and data model** (M1) | On *Try to break it*, run "Cancel a stranger's order" | [users.ts](apps/api/src/services/users.ts), [schema.sql](apps/api/src/db/schema.sql) |
| **Commerce API** (M2) | Ask for `south indian under 300 in 40 minutes` | [catalog.ts](apps/api/src/services/catalog.ts), [eta.ts](apps/api/src/domain/eta.ts), [lifecycle.ts](apps/api/src/domain/lifecycle.ts) |
| **MCP server** (M3) | Connect MCP Inspector and call `place_order` with a made-up id | [server.ts](apps/api/src/mcp/server.ts) |
| **Agent quality** (M4) | Type `something nice`, then answer, then `make it two` | [agent.ts](packages/agent/src/agent.ts), [gate.ts](packages/agent/src/gate.ts) |
| **Guardrails** (M5) | Run `npm run traps`, or *Try to break it* in the browser | [guardrails.ts](apps/api/src/domain/guardrails.ts), [injection.ts](apps/api/src/domain/injection.ts), [orders.ts](apps/api/src/services/orders.ts) |
| **Evals** (M6) | Read the [report](evals/results/latest.md) and [every conversation](evals/results/latest.json), or run `npm run evals` | [packages/evals](packages/evals) |
| **Streaming, memory, live tracking** (G1 to G3) | Watch the trace, type `the usual`, then follow an order | [page.tsx](apps/web/app/page.tsx), [events.ts](apps/api/src/services/events.ts) |
| **Bonus** | Tap the microphone, type `kuch spicy chahiye`, or say `start a group order` | [Voice.tsx](apps/web/components/Voice.tsx), [groups.ts](apps/api/src/services/groups.ts), [context.ts](apps/api/src/services/context.ts) |

The test-token contract is in [routes.ts](apps/api/src/http/routes.ts).

## Project structure

<details>
<summary>Show the folder structure</summary>

```
twiggy-genie-mcp/
├── apps/
│   ├── api/                     # REST API and MCP server
│   │   ├── src/domain/          # Rules: allergies, injection filter, ETA, lifecycle, fuzzy search
│   │   ├── src/services/        # Catalogue, cart, orders, groups, feedback, pairing
│   │   ├── src/mcp/server.ts    # The 12 MCP tools
│   │   ├── src/http/routes.ts   # REST routes
│   │   └── src/db/schema.sql    # Database schema
│   └── web/                     # Genie, the Next.js web app
│       ├── app/page.tsx         # Chat, cart and live tracking
│       ├── app/break-it/        # Live safety tests
│       └── app/api/chat/        # Runs the agent and streams its events
├── packages/
│   ├── agent/                   # The agent, usable without the web app
│   │   ├── src/agent.ts         # The loop and its checks on Genie's replies
│   │   ├── src/gate.ts          # Ask first, wait for a yes
│   │   ├── src/ticket.ts        # Does the ticket match the request?
│   │   └── src/model.ts         # Provider failover
│   └── evals/                   # Evals, messy chats and trap checks
├── data/twiggy_genie_v1/        # The organisers' dataset
├── evals/results/               # Saved reports
├── docs/                        # Detailed documentation
└── ARCHITECTURE.md
```

</details>

## Installation and local setup

### Prerequisites
- Node.js 20 or newer
- For the web chat only: a free Groq or Gemini API key

### 1. Clone and install

```bash
git clone https://github.com/prajaktashidore01/twiggy-genie-mcp
cd twiggy-genie-mcp
npm install
```

### 2. Start the API and MCP server

```bash
npm run seed      # 120 restaurants, 3,000 dishes
npm run dev       # http://localhost:4000
```

No database setup is needed: without `DATABASE_URL`, an embedded PostgreSQL (PGlite) is used.

### 3. Start the web chat, in a second terminal

```bash
cp apps/web/.env.example apps/web/.env.local
npm run dev:web   # http://localhost:3000
```

[`apps/web/.env.example`](apps/web/.env.example) and [`apps/api/.env.example`](apps/api/.env.example) list every setting, with no real keys. Set these in `apps/web/.env.local` first, and never commit that file:

| Variable | Purpose |
|---|---|
| `NEXT_PUBLIC_API_URL` | Address of the API (default `http://localhost:4000`) |
| `LLM_API_KEY` | Key for the main model provider |
| `LLM_BASE_URL`, `LLM_MODEL` | Provider address and model name |
| `LLM_BACKUP_*`, `LLM_BACKUP2_*`, `LLM_BACKUP3_*` | Optional backup providers |

In production the API also needs `DATABASE_URL` and `JWT_SECRET`. All settings and deployment steps are in [docs/setup.md](docs/setup.md).

## REST API

<details>
<summary>Show the main routes</summary>

Base path `/api`. A bearer token is required unless marked.

| Method | Route | Purpose |
|---|---|---|
| `POST` | `/auth/signup`, `/auth/login` | Create an account or sign in (no token) |
| `POST` | `/eval/token` | Create a test user (no token) |
| `GET`, `PUT` | `/me` | Read or update the profile |
| `GET` | `/restaurants`, `/restaurants/:id/menu` | Search and menus |
| `GET`, `DELETE` | `/cart` | View or empty the cart |
| `POST` | `/cart/items` | Add, change or remove a dish |
| `POST` | `/orders/preview`, `/orders` | Preview, then place with the confirmation id |
| `GET` | `/orders`, `/orders/:id` | Order history and status |
| `POST` | `/orders/:id/cancel` | Cancel an order |
| `GET` | `/orders/events` | Live tracking (server-sent events) |

Group order, suggestion and feedback routes are listed in [docs/setup.md](docs/setup.md#rest-api).

</details>

## Testing

```bash
npm test            # 303 tests; no network, database or API key needed
npm run typecheck
npm run traps       # the 15 trap checks
npm run sweep       # every dish against every diet and allergy (about 3 minutes)
npm run evals       # the 40 intents (needs a model key)
npm run chats       # the 30 messy chats (needs a model key)
npm run stranger    # 15 tasks by an AI that has never seen Twiggy (needs a model key)
```

```mermaid
flowchart LR
  A[Code change] --> B[303 tests<br/>on every push]
  B --> C[15 trap checks<br/>on the live server]
  C --> D[45 intents and<br/>30 messy chats]
  D --> E[Live app]
  E --> F[Real chats<br/>and thumbs down]
  F -- "become new tests" --> A
  classDef you fill:#fff3bf,stroke:#f08c00,color:#1f2328
  classDef ai fill:#e7f5ff,stroke:#1c7ed6,color:#1f2328
  classDef safe fill:#ebfbee,stroke:#2f9e44,color:#1f2328
  classDef data fill:#f3f0ff,stroke:#7048e8,color:#1f2328
  class A ai
  class B,C,D safe
  class E data
  class F you
```

![The Try to break it page after all six attacks were stopped](docs/images/break-it.png)

## Limitations and roadmap

**Current limitations**
- **Confirmation in other clients:** in Claude or Cursor the server demands a fresh ticket, but asking the user is up to that app. Genie enforces the user's yes in code.
- **Allergies in the kitchen:** dishes are checked against the menu's allergen data and names. The app can't know about cross-contact, and the order ticket says so to anyone with an allergy.
- **Search matches spelling, not meaning:** it doesn't know that "fritters" means pakoras.
- **Simulated delivery:** restaurants are sample data, order status moves on a timer, and no money changes hands.
- **Bearer tokens, not OAuth,** for MCP clients.
- **Free hosting and model quotas:** the first request can be slow, and heavy use can exhaust the free model limits.

**Next steps**
1. OAuth for MCP clients, and tracing of tool calls.
2. Neural embeddings, so search understands meaning.
3. A shared channel for live tracking and cached search, to run many server instances.
4. Restaurant offers, delivery partner details and online payment, once real data exists behind them.

**Cost:** about 26,000 to 29,000 input tokens per conversation in our evals, roughly $0.01 (under ₹1) at Groq's list price.

## AI usage log

I worked as the product owner, tester and reviewer, and used AI as my development team. I decided what to build, tested it as a real user, and sent back what was wrong. AI wrote most of the code, tests and documentation under that direction.

**What I found or decided, and what it changed**

| My contribution | Result |
|---|---|
| Noticed in a live chat that Genie swapped a dish without saying so | Genie must now name a substitute as one |
| Saw that fixing chats one by one wasn't working, and asked for a fix at the root | A check that compares every ticket with the request, and the 30 messy-chat tests |
| Found a chat that failed when it moved between AI providers | Each provider now gets a history it can read; the evals could not have caught this |
| Asked for our own version of the hidden tests | The full dish sweep and the stranger test; preparing them exposed a server that refused untidy input |
| Asked for an add-on that raises the order value | **Goes well with this**, kept inside the user's budget |
| Chose which ideas to build and which to leave out | One-tap requests, two-restaurant orders and feedback went in; fake payments and delivery partners stayed out |

**How the work was split**

| Area | Me | AI |
|---|---|---|
| Scope, priorities, features | Decided | Suggested options reviewed |
| Code, tests, documentation | Wrote, directed and reviewed the results | Wrote most of it |
| GitHub, Render, Vercel, Neon, model providers, monitoring | Set up and ran | Reviewed |
| Evals, trap checks, MCP Inspector, live testing | Ran them, analysed failures, reported failures and implemented fixes | Proposed fixes |

**How AI output was checked:** nothing was accepted on trust. Changes had to pass the automated tests (303 now), and the finished system was checked with trap checks on the live server, evals scored against the dataset, and real use. AI advice was tested too.

## Further documentation

| Document | Contents |
|---|---|
| [ARCHITECTURE.md](ARCHITECTURE.md) | System design, data model, order flow, scaling |
| [docs/guardrails.md](docs/guardrails.md) | Every safety rule and its edge cases |
| [docs/evals.md](docs/evals.md) | How each test works and how to run it |
| [docs/setup.md](docs/setup.md) | MCP clients, settings, REST routes, deployment |
| [docs/decisions.md](docs/decisions.md) | Design decisions, failures and fixes |
