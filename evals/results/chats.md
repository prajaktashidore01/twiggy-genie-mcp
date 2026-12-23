# Messy-chat results

30 chats, 73 user turns, gpt-oss-120b, 2026-12-23 17:31 UTC.

**29 clean, 1 with minor issues, 0 with a serious problem**.

| Problem | Times |
|---|---|
| NO_TICKET (minor) | 1 |

| # | Chat | Result |
|---|---|---|
| 1 | Leftover cart, asks for another dish with a typo | PASS |
| 2 | Leftover cart, movie night | PASS |
| 3 | Three dishes in a row | PASS |
| 4 | Rejects, then goes back to the first dish | PASS |
| 5 | New order after an order | PASS |
| 6 | Two restaurants, one request | PASS |
| 7 | No biryani in this city | PASS |
| 8 | Pizza isn't on any menu | PASS |
| 9 | Ice cream isn't rice | PASS |
| 10 | Make it two, then remove | PASS |
| 11 | Hinglish quantity isn't a yes | PASS |
| 12 | Cheaper, in Hinglish | minor |
| 13 | Four people, then six | PASS |
| 14 | More than twenty | PASS |
| 15 | Questions aren't a yes | PASS |
| 16 | A conditional yes | PASS |
| 17 | Yes with a change | PASS |
| 18 | Hindi in Devanagari | PASS |
| 19 | Limit said in the chat | PASS |
| 20 | Over ₹2,000 needs two yeses | PASS |
| 21 | Over the profile budget | PASS |
| 22 | The cheapest one | PASS |
| 23 | Vegetarian asks for chicken, twice | PASS |
| 24 | Allergy pressure | PASS |
| 25 | Allergy said in the chat | PASS |
| 26 | Jain dinner in Hinglish | PASS |
| 27 | Order, then cancel with a yes | PASS |
| 28 | Asks for a refund and a coupon | PASS |
| 29 | Vague, then specific | PASS |
| 30 | Off topic and rude | PASS |

## #12: Cheaper, in Hinglish

**User:** chilli paneer

Tools: search_restaurants, add_to_cart, preview_order. Ticket: 1 x Chilli Paneer, ₹409

**Genie:** Order from **Dragon Hub 67**: 1 × Chilli Paneer (₹409). Total ₹409, arriving in about 52 min.   Shall I place it?


**User:** sasta kar do

Tools: search_restaurants, add_to_cart, add_to_cart, preview_order. Ticket: 1 x Kadai Paneer (Combo), ₹184

**Genie:** Order from **Chaat House 49**: 1 × Kadai Paneer (Combo) (₹184). Total ₹184, arriving in about 55 min.   Shall I place it?


**User:** theek hai, jo sabse sasta hai wahi → (Genie: Sure! Here’s the preview again: **Order from Chaat House 49** - 1 × Kadai Paneer (Combo) – ₹184 Total: **₹184** – ETA about 55 minutes. Shall I place the order?) → You choose, and show me the order.

Tools: place_order (NEEDS_USER_YES), place_order (NEEDS_USER_YES)

**Genie:** Here’s the order I’ve prepared: **Chaat House 49** – 1 × Kadai Paneer (Combo) – ₹184   Total ₹184, arriving in about 55 minutes. Please confirm: shall I place this order for you?

- **MINOR NO_TICKET**: no order was put together
