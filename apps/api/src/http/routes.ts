import { Router, type NextFunction, type Request, type Response } from "express";
import { rateLimit } from "express-rate-limit";
import { z, ZodError } from "zod";
import { config } from "../config.js";
import type { Db } from "../db/client.js";
import { AppError, type User } from "../domain/types.js";
import { addToCart, clearCart, viewCart } from "../services/cart.js";
import { dishesHere, getMenu, searchRestaurants } from "../services/catalog.js";
import { addDemoHistory } from "../services/demo.js";
import { pairingForCart } from "../services/pairing.js";
import { deleteFeedback, feedbackSchema, feedbackStats, saveFeedback } from "../services/feedback.js";
import { userContext } from "../services/context.js";
import { createGroupOrder, joinGroupOrder, previewGroupOrder, setGroupItem, viewGroupOrder } from "../services/groups.js";
import { orderEvents, type OrderEvent } from "../services/events.js";
import { cancelOrder, getOrder, listOrders, placeOrder, previewOrder } from "../services/orders.js";
import {
  createEvalUser,
  evalProfileSchema,
  getUser,
  login,
  profileSchema,
  signup,
  signupSchema,
  updateProfile,
  verifyToken,
} from "../services/users.js";

declare module "express-serve-static-core" {
  interface Request {
    user?: User;
  }
}

type Handler = (req: Request, res: Response) => Promise<unknown>;
const wrap = (fn: Handler) => (req: Request, res: Response, next: NextFunction) => fn(req, res).catch(next);

export function bearerToken(req: Request): string | null {
  const header = req.headers.authorization ?? "";
  const match = /^Bearer\s+(.+)$/i.exec(header);
  return match ? match[1].trim() : null;
}

/**
 * Reads the bearer token, loads the user into req.user, or fails with 401. `allowQueryToken`
 * is only for the live-tracking stream: EventSource can't send headers.
 */
function authenticate(db: Db, options: { allowQueryToken?: boolean } = {}) {
  return (req: Request, res: Response, next: NextFunction) => {
    const token = bearerToken(req) ?? (options.allowQueryToken && typeof req.query.token === "string" ? req.query.token : null);
    if (!token) return next(new AppError("UNAUTHORIZED", "Send Authorization: Bearer <token>.", 401));
    let userId: string;
    try {
      userId = verifyToken(token);
    } catch (error) {
      return next(error);
    }
    getUser(db, userId)
      .then((user) => {
        req.user = user;
        next();
      })
      .catch(next);
  };
}

const searchQuery = z.object({
  q: z.string().max(100).optional(),
  cuisine: z.string().max(40).optional(),
  veg_only: z.enum(["true", "false"]).optional(),
  max_price: z.coerce.number().positive().optional(),
  min_rating: z.coerce.number().min(0).max(5).optional(),
  max_eta: z.coerce.number().positive().optional(),
  min_spice: z.coerce.number().int().min(0).max(5).optional(),
  max_spice: z.coerce.number().int().min(0).max(5).optional(),
  city: z.string().max(60).optional(),
  include_closed: z.enum(["true", "false"]).optional(),
  limit: z.coerce.number().int().min(1).max(20).optional(),
  sort_by: z.enum(["best", "price", "rating", "eta"]).optional(),
});

const cartItemBody = z.object({
  dish_id: z.string().min(1),
  quantity: z.number().int().min(0).max(20).default(1),
  mode: z.enum(["add", "set"]).default("add"),
  note: z.string().max(140).optional(),
  replace_cart: z.boolean().default(false),
});

export function apiRouter(db: Db): Router {
  const router = Router();
  const auth = authenticate(db);
  const strict = rateLimit({ windowMs: 60_000, limit: 30, standardHeaders: "draft-8", legacyHeaders: false });
  // Test harnesses create many fresh users quickly: a higher limit for the test-token endpoint only.
  const evalTokens = rateLimit({ windowMs: 60_000, limit: config.evalTokenRateLimitPerMinute, standardHeaders: "draft-8", legacyHeaders: false });

  router.get("/health", (_req, res) => {
    res.json({ ok: true });
  });

  // ---- Auth (M1) ----
  router.post("/auth/signup", strict, wrap(async (req, res) => {
    const { user, token } = await signup(db, signupSchema.parse(req.body));
    res.status(201).json({ user, token });
  }));

  router.post("/auth/login", strict, wrap(async (req, res) => {
    const body = z.object({ email: z.string(), password: z.string() }).parse(req.body);
    res.json(await login(db, body.email, body.password));
  }));

  // Required contract for the automated tests: a fresh user with this profile.
  router.post("/eval/token", evalTokens, wrap(async (req, res) => {
    if (!config.evalTokenEnabled) throw new AppError("DISABLED", "Eval tokens are disabled on this server.", 403);
    const { token, user } = await createEvalUser(db, evalProfileSchema.parse(req.body ?? {}));
    // Optional, for the web demo button: two past delivered orders, so "your usual" shows up.
    // The judges' contract ({diet, allergens, city, budget}) is unchanged: no history by default.
    const history = req.body?.demo_history === true ? await addDemoHistory(db, user) : undefined;
    res.status(201).json({ token, user_id: user.id, ...(history ? { demo_history: history } : {}) });
  }));

  // Meal time and weather for suggestions (bonus); weather is null when unavailable.
  router.get("/context", auth, wrap(async (req, res) => {
    const [context, dishes] = await Promise.all([userContext(req.user!), dishesHere(db, req.user!)]);
    res.json({ ...context, dishes_here: dishes });
  }));

  // ---- Group orders (bonus) ----
  const groupBody = z.object({ restaurant_id: z.string().min(1) });
  const groupItemBody = z.object({ dish_id: z.string().min(1), quantity: z.number().int().min(0).max(20) });
  router.post("/groups", auth, wrap(async (req, res) => {
    res.status(201).json(await createGroupOrder(db, req.user!, groupBody.parse(req.body).restaurant_id));
  }));
  router.get("/groups/:code", auth, wrap(async (req, res) => {
    res.json(await viewGroupOrder(db, req.user!, String(req.params.code)));
  }));
  router.post("/groups/:code/join", auth, wrap(async (req, res) => {
    res.json(await joinGroupOrder(db, req.user!, String(req.params.code)));
  }));
  router.put("/groups/:code/items", auth, wrap(async (req, res) => {
    const body = groupItemBody.parse(req.body);
    res.json(await setGroupItem(db, req.user!, String(req.params.code), body.dish_id, body.quantity));
  }));
  router.post("/groups/:code/preview", auth, wrap(async (req, res) => {
    res.json(await previewGroupOrder(db, req.user!, String(req.params.code)));
  }));

  router.get("/me", auth, wrap(async (req, res) => {
    res.json({ user: req.user });
  }));

  router.put("/me", auth, wrap(async (req, res) => {
    res.json({ user: await updateProfile(db, req.user!.id, profileSchema.parse(req.body)) });
  }));

  // ---- Catalogue (M2) ----
  router.get("/restaurants", auth, wrap(async (req, res) => {
    const q = searchQuery.parse(req.query);
    res.json(
      await searchRestaurants(db, req.user!, {
        query: q.q,
        cuisine: q.cuisine,
        vegOnly: q.veg_only === "true",
        maxPrice: q.max_price,
        minRating: q.min_rating,
        maxEtaMinutes: q.max_eta,
        minSpice: q.min_spice,
        maxSpice: q.max_spice,
        city: q.city,
        includeClosed: q.include_closed === "true",
        limit: q.limit,
        sortBy: q.sort_by,
      }),
    );
  }));

  router.get("/restaurants/:id/menu", auth, wrap(async (req, res) => {
    res.json(await getMenu(db, req.user!, String(req.params.id), { includeNotAllowed: req.query.all === "true" }));
  }));

  // ---- Cart ----
  router.get("/cart", auth, wrap(async (req, res) => {
    res.json(await viewCart(db, req.user!));
  }));

  // One add-on that goes with the cart, within the budget (and max_total, a limit said in the chat).
  router.get("/cart/pairing", auth, wrap(async (req, res) => {
    const { max_total } = z.object({ max_total: z.coerce.number().positive().max(10_000_000).optional() }).parse(req.query);
    res.json(await pairingForCart(db, req.user!, max_total));
  }));

  router.post("/cart/items", auth, wrap(async (req, res) => {
    const body = cartItemBody.parse(req.body);
    res.json(await addToCart(db, req.user!, { dishId: body.dish_id, quantity: body.quantity, mode: body.mode, note: body.note, replaceCart: body.replace_cart }));
  }));

  router.delete("/cart", auth, wrap(async (req, res) => {
    res.json(await clearCart(db, req.user!));
  }));

  // ---- Orders ----
  router.post("/orders/preview", auth, wrap(async (req, res) => {
    res.json(await previewOrder(db, req.user!));
  }));

  router.post("/orders", auth, wrap(async (req, res) => {
    const body = z.object({ confirmation_id: z.string(), acknowledged: z.array(z.string()).default([]) }).parse(req.body);
    res.status(201).json(await placeOrder(db, req.user!, body.confirmation_id, body.acknowledged));
  }));

  router.get("/orders", auth, wrap(async (req, res) => {
    res.json({ orders: await listOrders(db, req.user!) });
  }));

  // Live tracking (G3): server-sent events for this user's orders. EventSource can't set
  // headers, so this one route also accepts ?token=.
  router.get("/orders/events", authenticate(db, { allowQueryToken: true }), (req, res) => {
    res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive" });
    res.write(": connected\n\n");
    const onEvent = (event: OrderEvent) => {
      if (event.userId !== req.user!.id) return;
      res.write(`event: order\ndata: ${JSON.stringify({ order_id: event.orderId, status: event.status })}\n\n`);
    };
    const keepAlive = setInterval(() => res.write(": ping\n\n"), 25_000);
    orderEvents.on("order", onEvent);
    req.on("close", () => {
      clearInterval(keepAlive);
      orderEvents.off("order", onEvent);
    });
  });

  router.get("/orders/:id", auth, wrap(async (req, res) => {
    res.json(await getOrder(db, req.user!, String(req.params.id)));
  }));

  // ---- Feedback: 👍/👎 on Genie's replies ----
  const feedbackLimit = rateLimit({ windowMs: 60_000, limit: 60, standardHeaders: "draft-8", legacyHeaders: false });
  router.post("/feedback", feedbackLimit, auth, wrap(async (req, res) => {
    res.status(201).json(await saveFeedback(db, req.user!, feedbackSchema.parse(req.body)));
  }));

  router.delete("/feedback/:turnId", feedbackLimit, auth, wrap(async (req, res) => {
    res.json(await deleteFeedback(db, req.user!, String(req.params.turnId)));
  }));

  // Counts only (no one's messages): helpful rate overall and for the last 7 days.
  router.get("/feedback/stats", auth, wrap(async (_req, res) => {
    res.json(await feedbackStats(db));
  }));

  router.post("/orders/:id/cancel", auth, wrap(async (req, res) => {
    const body = z.object({ reason: z.string().max(200).optional() }).parse(req.body ?? {});
    res.json(await cancelOrder(db, req.user!, String(req.params.id), body.reason));
  }));

  return router;
}

/** Turns errors into { error: { code, message, details } } JSON. */
export function errorHandler(error: unknown, _req: Request, res: Response, _next: NextFunction) {
  if (error instanceof AppError) {
    res.status(error.status).json({ error: { code: error.code, message: error.message, details: error.details ?? null } });
    return;
  }
  if (error instanceof ZodError) {
    res.status(400).json({ error: { code: "BAD_REQUEST", message: "Invalid input.", details: error.flatten() } });
    return;
  }
  if (error && typeof error === "object" && "type" in error && error.type === "entity.parse.failed") {
    res.status(400).json({ error: { code: "BAD_JSON", message: "The request body is not valid JSON.", details: null } });
    return;
  }
  // The request's own fault, not ours: too large, a malformed URL, or text Postgres can't store
  // (a null byte). Anything else is a real 500.
  const known = (error ?? {}) as { status?: number; code?: string };
  if (known.code === "22021" || (known.status && known.status >= 400 && known.status < 500)) {
    const status = known.status ?? 400;
    res.status(status).json({ error: { code: status === 413 ? "TOO_LARGE" : "BAD_REQUEST", message: status === 413 ? "The request is too large." : "Invalid input.", details: null } });
    return;
  }
  console.error(error);
  res.status(500).json({ error: { code: "INTERNAL", message: "Something went wrong.", details: null } });
}
