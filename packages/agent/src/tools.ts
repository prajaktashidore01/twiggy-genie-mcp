// Connects to the Twiggy MCP server as one user (with the AI SDK's MCP client) and turns its
// tools into AI SDK tools for the agent.
import { createMCPClient } from "@ai-sdk/mcp";
import { jsonSchema, tool, type JSONSchema7, type ToolSet } from "ai";

// Keywords every provider understands. Gemini rejects $schema, additionalProperties,
// exclusiveMinimum and friends, so everything else is dropped.
const KEEP = new Set(["type", "description", "properties", "required", "items", "enum", "minimum", "maximum"]);

export function cleanSchema(schema: unknown): Record<string, unknown> {
  if (!schema || typeof schema !== "object") return {};
  const source = schema as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(source)) {
    if (key === "exclusiveMinimum" && typeof value === "number" && source.minimum === undefined) out.minimum = value;
    if (!KEEP.has(key)) continue;
    if (key === "properties" && value && typeof value === "object") {
      out.properties = Object.fromEntries(Object.entries(value).map(([k, v]) => [k, cleanSchema(v)]));
    } else if (key === "items") {
      out.items = cleanSchema(value);
    } else {
      out[key] = value;
    }
  }
  if (out.type === "object" && !out.properties) out.properties = {};
  return out;
}

export interface McpToolDefinition {
  name: string;
  description?: string;
  inputSchema: Record<string, unknown>;
}

export interface ToolResult {
  ok: boolean;
  data: Record<string, unknown>;
}

export interface TwiggyConnection {
  definitions: McpToolDefinition[];
  call(name: string, args: Record<string, unknown>): Promise<ToolResult>;
  close(): Promise<void>;
}

/** Opens an MCP connection (Streamable HTTP) for the user that owns `token`. */
export async function connectTwiggy(mcpUrl: string, token: string): Promise<TwiggyConnection> {
  const client = await createMCPClient({
    transport: { type: "http", url: mcpUrl, headers: { Authorization: `Bearer ${token}` } },
    clientName: "genie",
  });
  const { tools } = await client.listTools();
  return {
    definitions: tools as McpToolDefinition[],
    async call(name, args) {
      const result = await client.callTool({ name, arguments: args });
      const text = (result.content as { type: string; text?: string }[] | undefined)?.find((c) => c.type === "text")?.text ?? "{}";
      let data: Record<string, unknown>;
      try {
        data = (result.structuredContent as Record<string, unknown>) ?? JSON.parse(text);
      } catch {
        data = { text };
      }
      return { ok: !result.isError, data };
    },
    close: () => client.close(),
  };
}

/** What the user has said, read in code, for the rules in execute() below. */
export interface ChatFacts {
  timeMentioned?: boolean;
  moneyMentioned?: boolean;
  rejectedCart?: boolean;
  /** The price limit the user has set for this order, if any ("under 150"). */
  limit?: number | null;
}

const TIME = /\b(min|mins|minute|minutes|hour|hours|hr|quick|quickly|fast|fastest|asap|soon|urgent|jaldi|turant|ghante|time)\b|मिनट|जल्दी|घंटे/i;
const MONEY = /₹|\brs\b|rupee|\d{3,}|\b(under|below|within|cheap\w*|budget|sasta|tak|kam)\b|सस्ता|तक|कम|बजट/i;
const REJECTS = /\b(something else|anything else|kuch aur|koi aur|instead|actually|not (?:this|that)|don'?t want|cheaper|sasta|clear|replace|change|switch|badlo|nahi chahiye)\b|कुछ और|सस्ता|बदल/i;
const ALSO = /\b(also|too|both|bhi|saath)\b|भी/i;

/** `texts`: the user's messages, oldest first. `sinceTicket`: only those after the last ticket. */
export function chatFacts(texts: string[], sinceTicket: string[]): ChatFacts {
  const recent = sinceTicket.join(" \n ");
  return { timeMentioned: texts.some((t) => TIME.test(t)), moneyMentioned: texts.some((t) => MONEY.test(t)), rejectedCart: REJECTS.test(recent) && !ALSO.test(recent) };
}

/**
 * The MCP tools as AI SDK tools. Each call goes to the server as this user; the full result
 * is handed to `onResult` (for the cart panel, ticket and order card) and the model gets a
 * slimmed version. Previews (preview_order, preview_group_order) stay whole: the gate reads their confirmation id.
 */
export function twiggyTools(connection: TwiggyConnection, onResult: (toolCallId: string, name: string, result: ToolResult) => void, chat: ChatFacts = {}): ToolSet {
  return Object.fromEntries(
    connection.definitions.map((def) => [
      def.name,
      tool({
        description: def.description ?? def.name,
        inputSchema: jsonSchema(cleanSchema(def.inputSchema) as JSONSchema7),
        execute: async (args: unknown, { toolCallId }: { toolCallId: string }) => {
          // Models sometimes send null for an optional filter: leave it out instead.
          const clean = Object.fromEntries(Object.entries((args ?? {}) as Record<string, unknown>).filter(([, v]) => v !== null && v !== undefined));
          // A delivery-time limit the user never mentioned hides food for no reason: drop it.
          if (def.name === "search_restaurants" && chat.timeMentioned === false) delete clean.max_eta_minutes;
          // The user's own price limit stays on every search until they change it. "You choose" isn't
          // permission to go over it, so a search that drops or raises the limit gets it back. If nothing fits, the
          // server's hints say what to relax, and Genie asks.
          const limit = def.name === "search_restaurants" ? (chat.limit ?? null) : null;
          const asked = clean.max_price;
          const changed = limit !== null && !(Number(asked) <= limit);
          if (changed) clean.max_price = limit;
          let result = await connection.call(def.name, clean);
          // Say what was really searched. A model that asked for ₹500 and silently got ₹150 tells the
          // user "nothing under ₹500", which is untrue, and keeps searching.
          if (limit !== null && result.ok) {
            const note = result.data.total === 0 ? await nothingWithin(connection, clean) : changed ? `Only dishes up to ₹${limit} were searched: that is the limit the user set.` : null;
            if (note) result = { ok: true, data: { ...result.data, note: [note, result.data.note].filter(Boolean).join(" ") } };
          }
          // Genie often searches within the profile budget by itself. If that finds nothing, the dish
          // may exist and just cost more: "not available" would be untrue, so look again without it.
          if (def.name === "search_restaurants" && result.ok && result.data.total === 0 && clean.max_price !== undefined && chat.moneyMentioned === false) {
            const { max_price, ...rest } = clean;
            const wider = await connection.call(def.name, rest);
            if (wider.ok && Number(wider.data.total) > 0) {
              const note = `Nothing here costs ₹${max_price} or less, but it IS available: these results cost more. The user named no price, so say what it costs and that it's over their usual budget. Never say it isn't available.`;
              result = { ok: true, data: { ...wider.data, note: [note, wider.data.note].filter(Boolean).join(" ") } };
            }
          }
          // The user turned down what's in the cart ("kuch aur dikhao"), so it doesn't need another question.
          if (def.name === "add_to_cart" && chat.rejectedCart && (result.data.error as { code?: string } | undefined)?.code === "CART_HAS_OTHER_RESTAURANT") {
            result = await connection.call(def.name, { ...clean, replace_cart: true });
          }
          onResult(toolCallId, def.name, result);
          return def.name === "preview_order" || def.name === "preview_group_order" ? result.data : compactForModel(def.name, result.data);
        },
      }),
    ]),
  );
}

type Row = Record<string, unknown>;

/** The facts for "nothing within your limit": what the cheapest real option costs. Name and price only, no id to add. */
async function nothingWithin(connection: TwiggyConnection, searched: Row): Promise<string> {
  const { max_price, query, ...rest } = searched;
  const cheapest = async (args: Row) => {
    const found = await connection.call("search_restaurants", { ...args, sort_by: "price" });
    const dishes = ((found.data.results as Row[] | undefined) ?? []).flatMap((r) => (r.matching_dishes as Row[] | undefined) ?? []);
    return dishes.sort((a, b) => Number(a.price) - Number(b.price))[0];
  };
  const same = query ? await cheapest({ ...rest, query }) : undefined;
  const any = same ?? (await cheapest(rest));
  const fact = same
    ? `The cheapest match for "${query}" at any price is ${same.name}, ₹${same.price}.`
    : any
      ? `${query ? `"${query}" isn't on any menu here for this user. ` : ""}The cheapest dish they can have with these filters is ${any.name}, ₹${any.price}.`
      : "Nothing fits these filters at any price.";
  return `This searched up to ₹${max_price}, within the limit the user set, and found nothing. ${fact} Searching again within this limit won't help, so don't repeat it and never guess a dish id: tell the user this and ask if they want to raise the limit or change something. Don't call another price their limit.`;
}

/** Drops empty values and the fields the model never needs. */
function prune(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(prune);
  if (!value || typeof value !== "object") return value;
  const out: Row = {};
  for (const [key, v] of Object.entries(value as Row)) {
    if (v === undefined || v === null || v === "" || (Array.isArray(v) && v.length === 0)) continue;
    if (key === "allowed_for_you" && v === true) continue;
    if (key === "planned_steps" || key === "version" || key === "history" || key === "your_profile") continue;
    out[key] = prune(v);
  }
  return out;
}

/** The few dish fields the model needs to choose: what it is, cost, heat, diet, allergens, time. */
function slimDish(d: Row): Row {
  return prune({
    dish_id: d.dish_id,
    name: d.name,
    price: d.price,
    spice: d.spice_level,
    type: d.food_type,
    jain: d.jain_friendly === true ? true : undefined,
    allergens: d.allergens,
    eta: d.eta_minutes,
    dish_rating: d.rating,
    not_allowed: d.not_allowed_because,
  }) as Row;
}

export const SEARCH_RESTAURANTS_FOR_MODEL = 5;
export const DISHES_PER_RESTAURANT_FOR_MODEL = 3;

/**
 * Shrinks a tool result before it goes back to the model. The full result still goes to the
 * web app (cart panel, ticket); the model gets what it needs to decide, which keeps each
 * request small enough for free-tier rate limits and cheaper in the evals.
 */
export function compactForModel(name: string, data: Row): unknown {
  if (name === "search_restaurants" && Array.isArray(data.results)) {
    const results = (data.results as Row[]).slice(0, SEARCH_RESTAURANTS_FOR_MODEL).map((r) =>
      prune({
        restaurant_id: r.restaurant_id,
        name: r.name,
        cuisines: r.cuisines,
        restaurant_rating: r.rating,
        eta: r.eta_minutes,
        closed: r.is_open === false ? true : undefined,
        dishes: ((r.matching_dishes as Row[]) ?? []).slice(0, DISHES_PER_RESTAURANT_FOR_MODEL).map(slimDish),
        more_dishes: Math.max(0, Number(r.matching_dish_count ?? 0) - DISHES_PER_RESTAURANT_FOR_MODEL) || undefined,
      }),
    );
    return prune({
      results,
      more_restaurants: Math.max(0, Number(data.total ?? 0) - results.length) || undefined,
      hidden_for_diet_or_allergies: data.hidden_for_your_diet_or_allergies,
      // 0: only partial matches for the query (no dish has every word)
      exact_matches: data.exact_matches,
      spelling_matched: data.spelling_matched,
      spelling_note: data.spelling_note,
      // nothing matched (which single filter to relax), or only partial matches
      note: data.note,
      try_without: data.try_without,
    });
  }
  if (name === "get_menu" && Array.isArray(data.dishes)) {
    const r = (data.restaurant ?? {}) as Row;
    return prune({
      restaurant: prune({ restaurant_id: r.restaurant_id, name: r.name, restaurant_rating: r.rating, eta: r.eta_minutes, open: r.is_open, closed_reason: r.closed_reason, about: r.about }),
      dishes: (data.dishes as Row[]).map(slimDish),
      hidden_for_diet_or_allergies: data.hidden_for_your_diet_or_allergies,
    });
  }
  return prune(data);
}

/** What an old search or menu result becomes in later turns: just the ids and names seen. */
export function summarizeOldResult(name: string, content: string): string {
  if (name !== "search_restaurants" && name !== "get_menu") return content;
  try {
    const data = JSON.parse(content) as Row;
    const restaurants = (data.results as Row[] | undefined) ?? (data.restaurant ? [{ ...(data.restaurant as Row), dishes: data.dishes }] : []);
    const lines = restaurants.map(
      (r) => `${r.name} (${r.restaurant_id}): ${((r.dishes as Row[]) ?? []).map((d) => `${d.name} ${d.dish_id} ₹${d.price}`).join(", ")}`,
    );
    return JSON.stringify({ earlier_result: `${name}, shortened`, seen: lines });
  } catch {
    return JSON.stringify({ earlier_result: `${name}, omitted` });
  }
}
