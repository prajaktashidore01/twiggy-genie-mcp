"use client";
// Group order share page (bonus): /group/<code>. Friends sign in, pick their own dishes
// (the menu shows only what fits *their* diet and allergies), and see everyone's items
// update. Only the host previews and places the order, with the same confirmation id flow.
import Link from "next/link";
import { useParams, useRouter } from "next/navigation";
import { useCallback, useEffect, useState } from "react";
import { ALLERGY_NOTE } from "@/components/Ticket";
import { Topbar } from "@/components/Topbar";
import { api, getToken } from "@/lib/api";

interface GroupItem {
  dish_id: string;
  name: string;
  quantity: number;
  unit_price: number;
  line_total: number;
}
interface Group {
  code: string;
  share_url: string | null;
  status: "OPEN" | "ORDERED" | "CANCELLED";
  expired: boolean;
  order_id: string | null;
  you_are_host: boolean;
  you_joined: boolean;
  restaurant: { restaurant_id: string; name: string; is_open: boolean };
  members: { name: string; is_host: boolean; is_you: boolean; items: GroupItem[]; subtotal: number }[];
  item_count: number;
  total: number;
}
interface MenuDish {
  dish_id: string;
  name: string;
  price: number;
  food_type: string;
  spice_level: number;
  eta_minutes: number;
}
interface GroupPreview {
  confirmation_id: string;
  items: (GroupItem & { added_by: string })[];
  total: number;
  eta_minutes: number;
  deliver_to: string;
  needs_acknowledgement: string[];
  budget: number;
}

const REFRESH_MS = 4000;

export default function GroupPage() {
  const { code } = useParams<{ code: string }>();
  const router = useRouter();
  const [signedIn, setSignedIn] = useState<boolean | null>(null);
  const [group, setGroup] = useState<Group | null>(null);
  const [menu, setMenu] = useState<MenuDish[]>([]);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [preview, setPreview] = useState<GroupPreview | null>(null);
  const [agreed, setAgreed] = useState(false);
  const [copied, setCopied] = useState(false);

  const load = useCallback(async () => {
    try {
      let g = await api<Group>(`/api/groups/${code}`);
      if (!g.you_joined && g.status === "OPEN" && !g.expired) g = await api<Group>(`/api/groups/${code}/join`, { method: "POST" });
      setGroup(g);
      return g;
    } catch (e) {
      setError((e as Error).message);
      return null;
    }
  }, [code]);

  useEffect(() => {
    const token = getToken();
    setSignedIn(Boolean(token));
    if (!token) return;
    void load().then(async (g) => {
      if (!g) return;
      try {
        const m = await api<{ dishes: MenuDish[] }>(`/api/restaurants/${g.restaurant.restaurant_id}/menu`);
        setMenu(m.dishes);
      } catch (e) {
        setError((e as Error).message);
      }
    });
  }, [load]);

  // Everyone's items, kept fresh while the group is open.
  useEffect(() => {
    if (!signedIn || group?.status !== "OPEN") return;
    const timer = setInterval(() => void load(), REFRESH_MS);
    return () => clearInterval(timer);
  }, [signedIn, group?.status, load]);

  const mine = group?.members.find((m) => m.is_you)?.items ?? [];
  const qty = (dishId: string) => mine.find((i) => i.dish_id === dishId)?.quantity ?? 0;

  async function setQuantity(dishId: string, quantity: number) {
    setBusy(true);
    setError("");
    setPreview(null); // any change makes an earlier preview stale
    try {
      setGroup(await api<Group>(`/api/groups/${code}/items`, { method: "PUT", body: { dish_id: dishId, quantity } }));
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function review() {
    setBusy(true);
    setError("");
    setAgreed(false);
    try {
      setPreview(await api<GroupPreview>(`/api/groups/${code}/preview`, { method: "POST" }));
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function place() {
    if (!preview) return;
    setBusy(true);
    setError("");
    try {
      await api(`/api/orders`, { method: "POST", body: { confirmation_id: preview.confirmation_id, acknowledged: preview.needs_acknowledgement } });
      setPreview(null);
      await load();
    } catch (e) {
      setError((e as Error).message);
      setPreview(null);
    } finally {
      setBusy(false);
    }
  }

  function signIn() {
    try {
      localStorage.setItem("twiggy.next", `/group/${code}`);
    } catch {
      /* storage unavailable: they'll land on the chat instead */
    }
    router.push("/login");
  }

  async function copyLink() {
    const link = group?.share_url ?? window.location.href;
    try {
      await navigator.clipboard.writeText(link);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      /* clipboard blocked: the code is on screen */
    }
  }

  if (signedIn === false) {
    return (
      <div className="app">
        <main className="group">
          <header>
            <h1>Join a group order</h1>
            <p>
              Code <span className="code">{code}</span>. Sign in (or start with a demo profile) to add your own dishes. You'll only see dishes that fit
              your diet and allergies.
            </p>
            <button className="btn btn-primary" onClick={signIn}>
              Sign in to join
            </button>
          </header>
        </main>
      </div>
    );
  }

  const needsAck = preview?.needs_acknowledgement ?? [];
  const open = group?.status === "OPEN" && !group.expired;

  return (
    <div className="app">
      <Topbar profile={null} />
      <main className="group">
        <header>
          <h1>Group order{group ? ` from ${group.restaurant.name}` : ""}</h1>
          {group && (
            <div className="share">
              <span>
                Code <span className="code">{group.code}</span>
              </span>
              <button className="btn btn-quiet" onClick={copyLink}>
                {copied ? "Link copied" : "Copy link for friends"}
              </button>
              <span className="notice">
                {group.status === "ORDERED"
                  ? "The host placed this order."
                  : group.expired
                    ? "This group order has expired."
                    : group.you_are_host
                      ? "You're the host: friends add their dishes, then you place the order."
                      : "Add your dishes. The host places the order."}
              </span>
            </div>
          )}
          {error && (
            <p className="error" role="alert">
              {error}
            </p>
          )}
        </header>

        <section aria-label="Menu">
          <h2>Your dishes</h2>
          <p className="allergy-note">{ALLERGY_NOTE}</p>
          {!menu.length && <p className="notice">Loading the menu…</p>}
          {menu.map((d) => (
            <div className="menu-row" key={d.dish_id}>
              <div className="what">
                <div>{d.name}</div>
                <div className="meta">
                  ₹{d.price} · {d.food_type} · spice {d.spice_level}/5
                </div>
              </div>
              <div className="stepper">
                <button className="btn btn-quiet" aria-label={`One less ${d.name}`} disabled={!open || busy || qty(d.dish_id) === 0} onClick={() => setQuantity(d.dish_id, qty(d.dish_id) - 1)}>
                  −
                </button>
                <output aria-label={`${d.name} quantity`}>{qty(d.dish_id)}</output>
                <button className="btn btn-quiet" aria-label={`One more ${d.name}`} disabled={!open || busy || qty(d.dish_id) >= 20} onClick={() => setQuantity(d.dish_id, qty(d.dish_id) + 1)}>
                  +
                </button>
              </div>
            </div>
          ))}
        </section>

        <section aria-label="Everyone's order" aria-live="polite">
          <h2>Everyone's order</h2>
          {group?.members.map((m, i) => (
            <div className="member" key={`${i}-${m.name}`}>
              <strong>
                {m.is_you ? "You" : m.name}
                {m.is_host ? " (host)" : ""}
              </strong>
              {m.items.length ? (
                <ul>
                  {m.items.map((i) => (
                    <li key={i.dish_id}>
                      {i.quantity} × {i.name}, ₹{i.line_total}
                    </li>
                  ))}
                </ul>
              ) : (
                <span className="notice">Nothing yet</span>
              )}
            </div>
          ))}
          {group && (
            <div className="total">
              <span>Total</span>
              <span>₹{group.total}</span>
            </div>
          )}

          {group?.you_are_host && open && !preview && (
            <button className="btn btn-primary" style={{ marginTop: "0.75rem" }} disabled={busy || !group.item_count} onClick={review}>
              Review the order
            </button>
          )}

          {preview && (
            <div style={{ marginTop: "0.75rem" }}>
              <p>
                ₹{preview.total}, arriving in about {preview.eta_minutes} min, to {preview.deliver_to || "your address"}.
              </p>
              {needsAck.includes("HIGH_VALUE") && (
                <label className="ack">
                  <input type="checkbox" checked={agreed} onChange={(e) => setAgreed(e.target.checked)} />
                  This order is above ₹2,000{needsAck.includes("OVER_BUDGET") ? ` and your ₹${preview.budget} budget` : ""}. I confirm the amount.
                </label>
              )}
              {needsAck.includes("OVER_BUDGET") && !needsAck.includes("HIGH_VALUE") && (
                <label className="ack">
                  <input type="checkbox" checked={agreed} onChange={(e) => setAgreed(e.target.checked)} />
                  This is ₹{preview.total - preview.budget} above your ₹{preview.budget} budget. I agree.
                </label>
              )}
              <button className="btn btn-primary" disabled={busy || (needsAck.length > 0 && !agreed)} onClick={place}>
                Place group order, ₹{preview.total}
              </button>
            </div>
          )}

          {group?.status === "ORDERED" && (
            <p className="notice" style={{ marginTop: "0.75rem" }}>
              Ordered. {group.you_are_host ? <Link href="/">Track it with Genie</Link> : "The host can track it."}
            </p>
          )}
        </section>
      </main>
    </div>
  );
}
