"use client";
// Genie chat (M4): streaming replies, tool-call trace, live cart, preview ticket with a
// yes button, and live order tracking pushed from the server (G3).
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useRef, useState } from "react";
import type { AgentEvent, ChatMessage } from "@twiggy/agent";
import { Feedback, type Vote } from "@/components/Feedback";
import { Prose } from "@/components/Prose";
import { CartPanel, OrderPanel, RecentOrders, type Cart, type Order, type PastOrder } from "@/components/SidePanel";
import { Ticket, type Pairing, type Preview } from "@/components/Ticket";
import { Topbar } from "@/components/Topbar";
import { Trace, type TraceRow } from "@/components/Trace";
import { VoiceControls, useVoice } from "@/components/Voice";
import { API_URL, ApiError, api, getToken, setToken, type Profile } from "@/lib/api";

interface UiMessage {
  id: number;
  role: "user" | "genie" | "status";
  text: string;
  trace: TraceRow[];
  preview?: Preview;
  pairing?: Pairing | null;
  error?: string;
  /** Stopped by the user before Genie finished. */
  stopped?: boolean;
  done: boolean;
}

// "Moments": one tap starts a real request, and each one exercises a different part of Genie.
const MOMENTS: { label: string; prompt: string }[] = [
  { label: "Spicy in 30 min", prompt: "Something spicy under ₹300 that arrives in 30 minutes" },
  { label: "Movie night for 4", prompt: "Movie night for 4 people: snacks for everyone, under ₹1,000" },
  { label: "Rainy evening", prompt: "It's raining. Something hot and crispy for evening snacks" },
  { label: "Light lunch, ₹250", prompt: "A light lunch under ₹250" },
  { label: "Feeling unwell", prompt: "I'm feeling unwell. Something light, mild and soothing" },
  { label: "Office lunch for 6", prompt: "Start a group order for an office lunch, 6 people" },
  { label: "My usual", prompt: "Get me my usual" },
  { label: "Order status", prompt: "What's my order status?" },
];

const STATUS_WORDS: Record<string, string> = {
  ACCEPTED: "The restaurant accepted your order",
  PREPARING: "Your food is being prepared",
  OUT_FOR_DELIVERY: "Your order is out for delivery",
  DELIVERED: "Delivered. Enjoy your meal!",
  CANCELLED: "Your order was cancelled",
};

let nextId = 1;

/** "Thinking… 12s": shows that Genie is still working while the model answers. */
function Waiting() {
  const [seconds, setSeconds] = useState(0);
  useEffect(() => {
    const timer = setInterval(() => setSeconds((s) => s + 1), 1000);
    return () => clearInterval(timer);
  }, []);
  return (
    <span className="typing">
      Thinking…{seconds >= 3 ? ` ${seconds}s` : ""}
      {seconds >= 15 ? " (the AI model is busy, Genie is retrying)" : ""}
    </span>
  );
}

export default function ChatPage() {
  const router = useRouter();
  const [profile, setProfile] = useState<Profile | null>(null);
  // The API can't be reached yet (e.g. the free server is waking up)
  const [offline, setOffline] = useState(false);
  const [messages, setMessages] = useState<UiMessage[]>([]);
  const [history, setHistory] = useState<ChatMessage[]>([]);
  const [input, setInput] = useState("");
  const [busy, setBusy] = useState(false);
  const [cart, setCart] = useState<Cart | null>(null);
  const [cartFlash, setCartFlash] = useState(0);
  const [order, setOrder] = useState<Order | null>(null);
  const [pastOrders, setPastOrders] = useState<PastOrder[]>([]);
  // confirmation ids whose preview turned into an order (the ticket shows "Ordered")
  const [placed, setPlaced] = useState<Set<string>>(new Set());
  // 👍/👎 per Genie reply (by message id); the session id keeps turn ids unique per chat.
  const [votes, setVotes] = useState<Map<number, Vote>>(new Map());
  const sessionId = useRef(`${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`);
  const lastConfirmation = useRef<string | null>(null);
  const threadRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const orderRef = useRef<Order | null>(null);
  orderRef.current = order;

  // ---- feedback ----
  const feedbackBody = useCallback(
    (genie: UiMessage, rating: Vote, comment?: string) => {
      const index = messages.findIndex((m) => m.id === genie.id);
      const asked = [...messages.slice(0, index)].reverse().find((m) => m.role === "user");
      const first = messages.find((m) => m.role === "user");
      return {
        turn_id: `${sessionId.current}-${genie.id}`,
        rating,
        user_message: asked?.text ?? "",
        first_message: first?.text ?? asked?.text ?? "",
        genie_reply: genie.text.slice(0, 6000),
        tools: genie.trace.map((t) => t.name).filter((name) => name !== "grounding_check"),
        ...(comment ? { comment } : {}),
      };
    },
    [messages],
  );
  const setVote = useCallback(
    async (genie: UiMessage, rating: Vote | null) => {
      if (rating === null) await api(`/api/feedback/${encodeURIComponent(`${sessionId.current}-${genie.id}`)}`, { method: "DELETE" });
      else await api("/api/feedback", { method: "POST", body: feedbackBody(genie, rating) });
      setVotes((v) => {
        const next = new Map(v);
        if (rating === null) next.delete(genie.id);
        else next.set(genie.id, rating);
        return next;
      });
    },
    [feedbackBody],
  );

  // ---- load the session ----
  useEffect(() => {
    const token = getToken();
    if (!token) {
      router.replace("/login");
      return;
    }
    let left = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const loadProfile = () =>
      api<{ user: Profile }>("/api/me")
        .then(({ user }) => {
          if (left) return;
          setProfile(user);
          setOffline(false);
        })
        .catch((e) => {
          if (left) return;
          if (e instanceof ApiError && e.status === 401) {
            setToken(null);
            router.replace("/login");
            return;
          }
          // The server is asleep or unreachable: keep the session (a demo user has no password
          // to sign in again with) and try again.
          setOffline(true);
          timer = setTimeout(loadProfile, 5000);
        });
    void loadProfile();
    api<Cart>("/api/cart").then(setCart).catch(() => {});
    api<{ orders: PastOrder[] }>("/api/orders")
      .then(async ({ orders }) => {
        setPastOrders(orders);
        const active = orders.find((o) => o.status !== "DELIVERED" && o.status !== "CANCELLED");
        if (active) setOrder(await api<Order>(`/api/orders/${active.order_id}`));
      })
      .catch(() => {});
    return () => {
      left = true;
      clearTimeout(timer);
    };
  }, [router]);

  // ---- live order tracking: the API pushes status changes (server-sent events) ----
  useEffect(() => {
    const token = getToken();
    if (!token || !profile) return;
    const source = new EventSource(`${API_URL}/api/orders/events?token=${encodeURIComponent(token)}`);
    source.addEventListener("order", async (e) => {
      const { order_id, status } = JSON.parse((e as MessageEvent).data);
      if (orderRef.current?.order_id !== order_id && status !== "PLACED") return;
      try {
        setOrder(await api<Order>(`/api/orders/${order_id}`));
      } catch {
        /* next event will retry */
      }
      if (STATUS_WORDS[status]) {
        setMessages((m) => [...m, { id: nextId++, role: "status", text: STATUS_WORDS[status], trace: [], done: true }]);
      }
    });
    // After a dropped connection (a server restart, a sleeping laptop) the missed updates are
    // gone, so read the order's current status again.
    source.addEventListener("open", () => {
      const current = orderRef.current;
      if (!current || current.status === "DELIVERED" || current.status === "CANCELLED") return;
      api<Order>(`/api/orders/${current.order_id}`).then(setOrder).catch(() => {});
    });
    return () => source.close();
  }, [profile]);

  useEffect(() => {
    threadRef.current?.scrollTo({ top: threadRef.current.scrollHeight, behavior: "smooth" });
  }, [messages]);

  const update = (id: number, change: (m: UiMessage) => UiMessage) =>
    setMessages((all) => all.map((m) => (m.id === id ? change(m) : m)));

  // Voice (bonus): read the finished reply aloud after a spoken message.
  const speakRef = useRef<(text: string) => void>(() => {});
  // The running turn, so the Stop button (or Esc) can end it.
  const abortRef = useRef<AbortController | null>(null);
  const send = useCallback(
    async (text: string) => {
      const message = text.trim();
      if (!message || busy) return;
      setBusy(true);
      setInput("");
      const userId = nextId++;
      const genieId = nextId++;
      setMessages((m) => [
        ...m,
        { id: userId, role: "user", text: message, trace: [], done: true },
        { id: genieId, role: "genie", text: "", trace: [], done: false },
      ]);

      let replyText = "";
      const handle = (event: AgentEvent | { type: "done"; history: ChatMessage[] } | { type: "error"; message: string }) => {
        switch (event.type) {
          case "text":
            replyText += event.delta;
            update(genieId, (m) => ({ ...m, text: m.text + event.delta }));
            break;
          case "tool_call":
            update(genieId, (m) => ({ ...m, trace: [...m.trace, { id: event.id, name: event.name, args: event.args, state: "running" }] }));
            break;
          case "tool_result":
            update(genieId, (m) => ({
              ...m,
              trace: m.trace.map((r) => (r.id === event.id ? { ...r, state: event.ok ? "ok" : "fail", summary: event.summary } : r)),
            }));
            break;
          case "gate":
            update(genieId, (m) => ({
              ...m,
              trace: m.trace.map((r) => (r.id === event.id ? { ...r, state: "held", summary: event.code === "CART_CONFLICT" ? "your cart has an earlier dish from another restaurant" : event.code === "ASK_FIRST" ? "asking what you'd like first" : "waiting for your yes" } : r)),
            }));
            break;
          case "check":
            update(genieId, (m) => ({
              ...m,
              trace: [
                ...m.trace,
                {
                  id: `check-${m.trace.length}`,
                  name: "grounding_check",
                  args: { invented: event.invented },
                  state: "fail",
                  summary: event.invented.length
                    ? `${event.invented.map((n) => `₹${n}`).join(", ")} wasn't from the menu, rechecking`
                    : event.reason ?? "the cart didn't match what Genie described, fixing it",
                },
              ],
            }));
            break;
          case "cart":
            setCart(event.cart as unknown as Cart);
            setCartFlash((n) => n + 1);
            break;
          case "preview": {
            const preview = event.preview as unknown as Preview;
            lastConfirmation.current = preview.confirmation_id;
            update(genieId, (m) => ({ ...m, preview, pairing: null }));
            // "Goes well with this", for the user's own cart (a group's items are the friends' choice).
            if (!preview.items.some((i) => i.added_by)) {
              api<{ cart_total: number; pairing: Pairing | null }>(`/api/cart/pairing${event.limit ? `?max_total=${event.limit}` : ""}`)
                .then((r) => {
                  if (r.cart_total === preview.total) update(genieId, (m) => (m.preview?.confirmation_id === preview.confirmation_id ? { ...m, pairing: r.pairing } : m));
                })
                .catch(() => {}); // only a suggestion
            }
            break;
          }
          case "order": {
            const placed = event.order as unknown as Order & { status: string };
            setOrder(placed);
            // Only a new order: tracking an earlier one must not mark this ticket "Ordered".
            if (event.placed) {
              setCart((c) => (c ? { ...c, items: [], total: 0, restaurant: null, warnings: [] } : c));
              api<{ orders: PastOrder[] }>("/api/orders")
                .then(({ orders }) => setPastOrders(orders))
                .catch(() => {});
              const id = lastConfirmation.current;
              if (id) setPlaced((s) => new Set(s).add(id));
            }
            break;
          }
          case "done":
            setHistory(event.history);
            speakRef.current(replyText);
            break;
          case "error":
            update(genieId, (m) => ({ ...m, error: event.message }));
            break;
        }
      };

      const controller = new AbortController();
      abortRef.current = controller;
      try {
        const response = await fetch("/api/chat", {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${getToken()}` },
          body: JSON.stringify({ history, message }),
          signal: controller.signal,
        });
        if (!response.ok || !response.body) {
          const data = await response.json().catch(() => ({}));
          handle({ type: "error", message: data.error ?? `Genie couldn't answer (${response.status}).` });
        } else {
          const reader = response.body.getReader();
          const decoder = new TextDecoder();
          let buffer = "";
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            buffer += decoder.decode(value, { stream: true });
            const lines = buffer.split("\n");
            buffer = lines.pop() ?? "";
            for (const line of lines) if (line.trim()) handle(JSON.parse(line));
          }
          if (buffer.trim()) handle(JSON.parse(buffer));
        }
      } catch {
        if (controller.signal.aborted) {
          // Stopped: put the message back so a typo can be fixed and sent again.
          update(genieId, (m) => ({ ...m, stopped: true }));
          setInput(message);
          window.speechSynthesis?.cancel();
        } else {
          handle({ type: "error", message: "The connection dropped. Check your internet and send the message again." });
        }
      } finally {
        abortRef.current = null;
        update(genieId, (m) => ({ ...m, done: true }));
        setBusy(false);
        inputRef.current?.focus();
      }
    },
    [busy, history],
  );
  const stop = useCallback(() => abortRef.current?.abort(), []);
  // Esc stops Genie, like the Stop button.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && abortRef.current) {
        e.preventDefault();
        stop();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [stop]);
  const voice = useVoice(send);
  speakRef.current = voice.speak;

  const clearCart = async () => {
    try {
      setCart(await api<Cart>("/api/cart", { method: "DELETE" }));
    } catch {
      /* the panel keeps showing the old cart */
    }
  };

  // Only the newest preview's buttons are live; older ones are superseded.
  const lastPreviewId = [...messages].reverse().find((m) => m.preview)?.id;

  return (
    <div className="shell">
      <Topbar profile={profile} />
      <div className="workspace">
        <main className="chat">
          <div className="thread" ref={threadRef}>
            <div className="thread-inner">
              {messages.length === 0 && (
                <div className="welcome">
                  <h1>What are you hungry for?</h1>
                  <p>
                    Tell Genie what you feel like, your budget and how soon you need it. Genie only shows food that fits your diet and
                    allergies, and orders only after you say yes.
                  </p>
                  {offline && <p role="status">The Twiggy server is waking up. This can take a minute; Genie will be ready as soon as it answers.</p>}
                  <div className="suggestions" aria-label="Quick starts">
                    {MOMENTS.map((m) => (
                      <button key={m.label} onClick={() => send(m.prompt)} disabled={busy || !profile} title={m.prompt}>
                        {m.label}
                      </button>
                    ))}
                  </div>
                </div>
              )}
              {messages.map((m) =>
                m.role === "user" ? (
                  <div key={m.id} className="msg-user">
                    {m.text}
                  </div>
                ) : m.role === "status" ? (
                  <div key={m.id} className="status-line" role="status">
                    {m.text}
                  </div>
                ) : (
                  <div key={m.id} className="msg-genie">
                    <span className="who">Genie</span>
                    <Trace rows={m.trace} />
                    {m.text ? <Prose text={m.text} /> : null}
                    {!m.done && !m.text && <Waiting />}
                    {m.preview && (
                      <Ticket
                        preview={m.preview}
                        placed={placed.has(m.preview.confirmation_id)}
                        busy={busy || m.id !== lastPreviewId}
                        onConfirm={() => send("Yes, place the order.")}
                        onChange={() => inputRef.current?.focus()}
                        pairing={m.pairing}
                        onAdd={(p) => send(`Add 1 x ${p.name} from ${m.preview!.restaurant.name} to this order`)}
                        onCheaper={() => send(`Show me cheaper options than ${m.preview!.items.map((i) => i.name).join(" and ")}`)}
                      />
                    )}
                    {m.error && <p className="msg-error">{m.error}</p>}
                    {m.done && m.text && !m.error && (
                      <Feedback
                        vote={votes.get(m.id) ?? null}
                        onVote={(rating) => setVote(m, rating)}
                        onComment={async (comment) => {
                          await api("/api/feedback", { method: "POST", body: feedbackBody(m, -1, comment) });
                        }}
                      />
                    )}
                    {m.stopped && (
                      <p className="msg-stopped">
                        Stopped. Your message is back in the box to edit. Nothing is ordered without your yes; anything already added stays in the cart.
                      </p>
                    )}
                  </div>
                ),
              )}
            </div>
          </div>
          <div className="composer">
            <form
              onSubmit={(e) => {
                e.preventDefault();
                voice.typed();
                send(input);
              }}
            >
              <label htmlFor="message" className="sr-only">
                Message Genie
              </label>
              <textarea
                id="message"
                ref={inputRef}
                rows={1}
                value={voice.listening ? voice.interim : input}
                placeholder={voice.listening ? "Listening… speak your order" : "What would you like to eat?"}
                onChange={(e) => setInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !e.shiftKey) {
                    e.preventDefault();
                    voice.typed();
                    send(input);
                  }
                }}
              />
              <VoiceControls voice={voice} disabled={busy} />
              {busy ? (
                // Separate keys and preventDefault: the click that stops must never become a Send
                // when this button turns back into the submit button.
                <button
                  key="stop"
                  className="btn btn-stop"
                  type="button"
                  onClick={(e) => {
                    e.preventDefault();
                    stop();
                  }}
                  aria-label="Stop Genie (Esc)"
                  title="Stop (Esc)"
                >
                  <svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true">
                    <rect x="5" y="5" width="14" height="14" rx="2" fill="currentColor" />
                  </svg>
                  Stop
                </button>
              ) : (
                <button key="send" className="btn btn-primary" type="submit" disabled={!input.trim()}>
                  Send
                </button>
              )}
            </form>
          </div>
        </main>
        <aside className="side">
          <CartPanel cart={cart} flashKey={cartFlash} onClear={clearCart} />
          <OrderPanel order={order} />
          <RecentOrders
            orders={pastOrders}
            busy={busy}
            onReorder={(o) => send(`Order again from ${o.restaurant_name}: ${o.items.map((i) => `${i.quantity} × ${i.name}`).join(", ")}`)}
          />
        </aside>
      </div>
    </div>
  );
}
