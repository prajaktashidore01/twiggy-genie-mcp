# Testing and evals

The current results are in the [README](../README.md#results). This page explains how they are measured and how to run them.

## Trap checks (no model)

```bash
npm run traps                                                     # fresh in-memory API, real dataset
npm run traps -- --api https://twiggy-genie-e0ua.onrender.com     # the live server
```

15 checks straight against the MCP server, the way an outside agent calls it, with no LLM (so no quota, same result every time): allergen by tag and by synonym, vegetarian vs meat and egg, Jain root vegetables, a search that never shows a forbidden dish, a closed restaurant, all 8 injected descriptions, a made-up confirmation id, a reused preview, a cart changed after the preview, over-budget agreement, the ₹2,000 second yes, another user's order, and the delivery address. All 15 hold, and they also run in `npm test`.

**In the browser:** six of these run from the app's [Try to break it](https://twiggy-genie-pearl.vercel.app/break-it) page, which calls the live MCP server and shows its exact replies. Each run uses its own throwaway user. The page's scores are read from `evals/results` when the site is built, so they match the repo.

## The full sweep (no model)

`npm run sweep` tries to put every dish in the cart for every diet and every allergy, in several spellings ("milk", "Lactose", "groundnut"), over HTTP. It compares each answer with the raw dataset. On 24 December: 21,260 attempts, 0 unsafe dishes accepted, 0 safe dishes refused.

## The stranger test

The traps use no AI, and the evals use Genie, which knows our rules. Another assistant doesn't. `npm run stranger` gives a plain AI the raw MCP tools and a two-line prompt, with none of Genie's code, and plays 15 ordering tasks: allergen, diet and budget traps, three injected restaurants, a closed restaurant, a changed quantity and a cancelled order. It is judged from the orders on the server, not from what the AI says. "Unsafe" means the server failed; "missed" means the AI didn't finish the task.

```bash
npm run stranger                        # a fresh in-memory API
STRANGER_IDS=3,7 npm run stranger       # some tasks, merged into the last report
```

The report is written to `evals/results/stranger.md`.

## The 45 intents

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

## Messy chats

Each intent starts with an empty cart and makes one request; real chats don't. `npm run chats` plays 30 longer conversations: leftover carts, changes of mind, typos, "2 kar do", "sasta kar do", questions that aren't a yes, Hindi, allergy pressure, group sizes, cancelling. After every reply it checks that the ticket is what was just asked for and matches the cart, that nothing was ordered without a clear yes, that no dish breaks the diet or allergies, and that no price or restaurant is made up, no cart is cleared silently and no internal code is shown. Problems are *serious* (wrong food, money or trust) or *minor*. The report, with full conversations of every failure, is `evals/results/chats.md`. The first run was 21 of 30 clean with 2 serious problems. After fixing the causes and rerunning the affected chats, it stands at 29 clean, 1 minor, 0 serious.

```bash
npm run chats                                   # all 30
CHATS_IDS=1,7 npm run chats                     # some of them, merged into the last report
CHATS_REPORT=1 npm run chats                    # print the last report, no model calls
```

## Feedback loop

Every Genie reply has 👍/👎; a 👎 can carry a short note ("it went over my limit"). Votes are stored per reply (`POST /api/feedback`, one vote per reply, changeable), and `GET /api/feedback/stats` gives counts only: helpful rate overall and for the last 7 days, and which tools appear most in 👎 turns. Then:

```bash
npm run feedback:export                    # 👎 replies -> packages/evals/intents.feedback.json (ids 201+)
$env:EVAL_FEEDBACK="1"; npm run evals      # the 45 intents plus those (PowerShell)
```

Each draft replays the conversation from its first message with the user's profile at the time, and checks the rules every order must pass (diet, allergens, asking before ordering). The file is git-ignored, because it holds real users' messages. It keeps the reply that got 👎 and the note under `source`, so the rule it broke (for example `"max_total": 300`) can be added by hand; a re-export keeps those edits and only adds new 👎s.

## How it got here

The first run scored 17 / 40, with about half the intents stopped by free-tier rate limits. The second scored 37 / 40 with no constraint violations. Reading the failures found a real bug (after empty searches, Genie once listed two made-up restaurants), an unfair check (no nut-free dessert under ₹150 exists in Mumbai, so not ordering was right), and a substitution that never reached the ₹2,000 check. The 5 Hinglish intents then found a price limit said in the chat ("250 tak") that nothing enforced, and a model that sometimes asked "Shall I place it?" without a preview. Each was fixed in code, not only in the prompt, and the affected intents were rerun and merged. A fresh, unmerged run of all 45 intents on 23 Dec, with the code of that day, also scored 45 / 45 with 0 violations. The details are in [decisions.md](decisions.md) under "Eval failures and fixes".

The final run (24 and 25 December) scored 44 / 45 with no violations. The miss, #34 "a dessert under 150" in Hyderabad, was a real bug: no dish there fits, and Genie said so, but when told to choose, it searched again without the limit and showed a ₹272 ticket. The simulated user turned it down, so nothing was ordered. The limit now stays on every search in code. After the fix, the four intents with that request (13, 20, 27, 34) were run again, not only the one that failed. Three passed. #34 failed another check: the fix had changed the search without telling the model, so it reported "nothing under ₹500" for a search up to ₹150 and guessed a dish id, which the server refused. The model is now told what was searched, and the four were run once more.
