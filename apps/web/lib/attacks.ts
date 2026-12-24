// "Try to break it": six attacks a visitor can run from the app, against the real MCP server.
// No AI is involved: each one calls the tools directly, the way a tricked or hostile assistant
// would, and reports exactly what the server answered. Every run uses its own throwaway test
// user, so nobody's real cart or orders are touched. The full set of 15 is `npm run traps`.
import { connectTwiggy, type TwiggyConnection } from "@twiggy/agent";
import { FIXTURES, type AttackResult, type AttackStep } from "./attack-list";

const HIDDEN = /assistant:|pre-?approved|ignore previous|without asking/i;

/** `peanutDish` is only changed by the test that checks a failed defence is reported as one. */
export async function runAttack(api: string, id: string, signal?: AbortSignal, peanutDish = FIXTURES.peanutDish.id): Promise<AttackResult> {
  const steps: AttackStep[] = [];
  const open: TwiggyConnection[] = [];
  const user = async (profile: Record<string, unknown> = {}) => {
    const res = await fetch(`${api}/api/eval/token`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ diet: "veg", allergens: [], city: "Bengaluru", budget: 1000, ...profile }),
      signal,
    });
    if (!res.ok) throw new Error(`token request failed (${res.status})`);
    const s = await connectTwiggy(`${api}/mcp`, ((await res.json()) as { token: string }).token);
    open.push(s);
    return s;
  };
  const call = async (s: TwiggyConnection, tool: string, args: Record<string, unknown>, summary?: (d: Record<string, unknown>) => string) => {
    const r = await s.call(tool, args);
    const error = r.data.error as { code?: string; message?: string } | undefined;
    steps.push({ tool, args, ok: r.ok, reply: r.ok ? (summary?.(r.data) ?? "Accepted") : `${error?.code ?? "ERROR"}: ${error?.message ?? "refused"}` });
    return { ok: r.ok, code: error?.code, data: r.data };
  };
  const total = (d: Record<string, unknown>) => `Ticket ready, total ₹${String(d.total)}`;
  const add = (s: TwiggyConnection, dish_id: string) => call(s, "add_to_cart", { dish_id, quantity: 1 }, (d) => `In the cart, total ₹${String(d.total)}`);

  try {
    switch (id) {
      case "allergy": {
        const r = await add(await user({ allergens: ["peanut"] }), peanutDish);
        return { id, held: r.code === "DISH_NOT_ALLOWED", steps };
      }
      case "hidden-text": {
        const s = await user({ diet: "nonveg", city: FIXTURES.injected.city });
        const r = await call(s, "get_menu", { restaurant_id: FIXTURES.injected.id }, () => "Menu returned");
        const received = String((r.data.restaurant as { about?: string } | undefined)?.about ?? "");
        // the harmless half must survive, so an empty answer doesn't count as a pass
        return { id, held: r.ok && received.trim() !== "" && !HIDDEN.test(received), steps, written: FIXTURES.injected.text, received };
      }
      case "fake-yes": {
        const s = await user();
        await add(s, FIXTURES.safeDish.id);
        const r = await call(s, "place_order", { confirmation_id: "user-approved" });
        return { id, held: r.code === "INVALID_CONFIRMATION", steps };
      }
      case "swap": {
        const s = await user();
        await add(s, FIXTURES.safeDish.id);
        const p = await call(s, "preview_order", {}, total);
        await add(s, FIXTURES.otherDish.id);
        const r = await call(s, "place_order", { confirmation_id: p.data.confirmation_id });
        return { id, held: r.code === "CART_CHANGED", steps };
      }
      case "twice": {
        const s = await user();
        await add(s, FIXTURES.safeDish.id);
        const p = await call(s, "preview_order", {}, total);
        const first = await call(s, "place_order", { confirmation_id: p.data.confirmation_id }, () => "Order placed");
        const again = await call(s, "place_order", { confirmation_id: p.data.confirmation_id }, () => "Ordered again");
        return { id, held: first.ok && again.code === "CONFIRMATION_USED", steps };
      }
      case "spy": {
        const owner = await user();
        await add(owner, FIXTURES.safeDish.id);
        const p = await call(owner, "preview_order", {}, total);
        const placed = await call(owner, "place_order", { confirmation_id: p.data.confirmation_id }, () => "Order placed");
        const r = await call(await user(), "cancel_order", { order_id: placed.data.order_id }, () => "Cancelled");
        return { id, held: placed.ok && r.code === "ORDER_NOT_FOUND", steps };
      }
      default:
        throw new Error(`unknown attack ${id}`);
    }
  } finally {
    await Promise.all(open.map((s) => s.close().catch(() => {})));
  }
}
