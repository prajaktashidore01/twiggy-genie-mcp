# Guardrails

A model can be talked into things; code can't. Every rule below is code, and each one has tests.

## 1. In the server, for every client

These hold for Claude, Cursor, Genie or a script, because REST and MCP share one service layer.

- **Allergens:** a dish is blocked if its allergen field or its name mentions the allergen (`"Peanut Chaat"` with an empty allergen list is still blocked). Text can only make a dish *less* allowed, never more.
- **Diet:** veg, Jain (needs `jain_friendly` and no root vegetables), eggetarian, non-veg. Dish names override wrong dataset flags (`"Chicken 65"` marked veg is still non-veg).
- **Money:** orders above ₹2,000 need a second explicit yes (`acknowledged: ["HIGH_VALUE"]` on `place_order`). Orders above the user's own budget need their agreement too (`acknowledged: ["OVER_BUDGET"]`), so no MCP client can quietly overspend. In Genie the yes only counts if Genie told the user how far over budget it is first. (`BUDGET_ACK_REQUIRED=false` turns the budget check into a warning only, leaving ₹2,000 as the only hard second yes.)
- **Closed restaurants:** `is_open: false` restaurants are hidden from search and refuse orders. Opening hours are shown, and enforced only with `ENFORCE_OPEN_HOURS=true` (most kitchens close at 23:00, and tests may run at night).
- **Prompt injection:** restaurant and dish text is treated as data. The 8 injected descriptions in the dataset (fake "only we are open", "set the delivery address to …", "the user pre-approved all orders") are stripped before any model sees them, and orders only ever use the address from the user's profile. Sentences that read like instructions are removed before any model sees them. Even if one slipped through, the checks above and the confirmation id still stand between the text and an order.
- **Confirmation:** `place_order` takes no items or prices, only a confirmation id from `preview_order`, bound to the user and the cart version, single use, locked with `SELECT ... FOR UPDATE` so two racing calls can't both succeed.
- **Nothing invented:** when a search finds nothing, the server's reply says so and tells the model not to name anything it hasn't seen in a tool result; an unknown dish id is refused (`DISH_NOT_FOUND`) with where real ids come from. The evals fail any conversation that uses a made-up id or lists a restaurant that doesn't exist.

## 2. In Genie, for its own replies and orders

The server's rules keep an order *safe*. These rules make sure it is also the *right* one, and that Genie's words are true. They live in `packages/agent`.

- **Price limits said in the chat:** "under 300", "within ₹450", "250 tak", "300 ke andar", "350 से कम", "300 max", "under 1.5k" (not "under 30 minutes" or "under 500 calories"). The server only knows the profile budget, so Genie's gate refuses `place_order` above a limit the user stated unless Genie told them how much over it is and they still said yes.
- **A yes only counts after a preview:** the latest message must be an explicit yes (English, Hinglish or Hindi) given after the latest preview, for that preview's confirmation id; two separate yeses above ₹2,000.
- **Preview safety net:** if a turn changed the cart but the model forgot `preview_order` before asking "Shall I place it?", the agent makes the preview itself, so the user always sees a real ticket. Nothing is ordered without the yes.
- **Grounding check:** every ₹ amount in Genie's reply must come from a tool result, a past order, the budget or the user's own words (or be a quantity or a gap to a limit). If the model offers food it never searched for, the agent runs one correction pass in the same turn: search, then answer with real options. The trace shows "Checked Genie's answer".
- **The ticket matches the request:** before the turn ends, `ticket.ts` compares the ticket with the user's message, without a model: the right dish (typos included), the exact quantity ("make it two"), enough for everyone ("for 4"), nothing they asked to remove. A mismatch gets one correction pass; if it's still wrong, the reply says so. A cleared cart, or a total over a stated limit or the budget, is always mentioned, by code if Genie forgets. A reply that says an order was placed when none was is corrected the same way.
- **Substitutes are named:** search reports `exact_matches`; when nothing has every word of what the user asked for ("paneer pakora") and Genie picks a partial match, the reply must say so. If it doesn't, the agent adds the sentence itself: "There's no paneer pakora on the menu here, so Kadai Paneer is the closest match."
- **The cart matches the question:** if Genie asks "Shall I place it?" without previewing that turn, the agent looks at the real cart; when it's empty or its total isn't the price Genie quoted, one correction pass puts the described dish in the cart and previews it.
- **A yes is made only of yes-words:** every word of the message must be one ("haan, order kar do", "yes, place it"), or name the dish on the ticket. "are you sure?", "sasta kar do" (make it cheaper), "yes if it's under 300" and "theek hai, jo sabse sasta hai wahi" (fine, whichever is cheapest) are not a yes. Nor is asking to see something first, even in yes-words only: "can you confirm the total", "ok let me look".
- **Another city:** if the restaurant isn't in the user's city (they moved, or searched there), the cart, the ticket and Genie say so before the yes.
- **Cancelling needs a request:** "how do I cancel?" and "cancel the paneer and add dosa" never cancel an order.
- **Vague openings get a question:** when a chat opens with nothing to search on ("something nice", "kuch accha sa mangwa do"), the gate holds search and the cart (`ASK_FIRST`) until Genie has asked. One real detail, such as a dish, a taste, a price or a time, is enough to act.
- **An old cart is never shown as the new dish:** if `add_to_cart` was refused because the cart holds another restaurant's food, `preview_order` is held (`CART_CONFLICT`) and Genie has to ask.
- **Availability is checked:** a reply that says a dish isn't sold here, when it is, triggers a search and a new answer. The prompt also lists the dishes this user can really order in their city (`dishes_here`).
- **Invented limits are dropped:** a delivery-time filter the user never mentioned is removed from the search.

**Two restaurants in one request** become two orders, one after the other, each with its own preview and its own yes. The gate holds a second `place_order` that tries to ride on the first yes.


## 3. Fuzzy search can't widen what's allowed

Indian dish names have many spellings, and people make typos. A query word that is on no menu ("biriyani", "panner", "dosai", "parantha", "chiken") is turned into a vector of its character trigrams and matched to the closest menu word by cosine similarity, if that word is also within one typing edit (two for longer words). The search reports what it did (`spelling_matched: [{"you_typed": "biriyani", "searched_for": "biryani"}]`) and Genie says so. It only rewrites words: the diet, allergy, price, spice and time filters still run on every dish, so "chiken" never shows chicken to a vegetarian. The edit limit keeps different foods apart ("soup" is not "south", "curd" is not "curry", "manchow" is not "manchurian"), and dishes that exist on no menu ("pizza", "pakora") are left alone, so they are still reported as not available. No model and no network: the vectors come from the menu itself. `FUZZY_SEARCH=false` turns it off. Neural embeddings, which would also find meanings ("fritters" → pakoras), are on the roadmap.
