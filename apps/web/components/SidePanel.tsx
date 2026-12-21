// Live cart (updates after every add_to_cart) and the active order's progress.

export interface Cart {
  restaurant: { name: string } | null;
  items: { dish_id: string; name: string; quantity: number; line_total: number }[];
  total: number;
  eta_minutes: number | null;
  warnings: string[];
}

export interface Order {
  order_id: string;
  restaurant: { name: string };
  status: string;
  total: number;
  minutes_remaining: number;
  items: { name: string; quantity: number }[];
}

const STEPS = [
  ["PLACED", "Placed"],
  ["ACCEPTED", "Accepted by the restaurant"],
  ["PREPARING", "Being prepared"],
  ["OUT_FOR_DELIVERY", "Out for delivery"],
  ["DELIVERED", "Delivered"],
] as const;

export function CartPanel({ cart, flashKey, onClear }: { cart: Cart | null; flashKey: number; onClear(): void }) {
  const empty = !cart || !cart.items.length;
  return (
    <section className="panel" aria-live="polite">
      <h2>Cart</h2>
      {empty ? (
        <p className="empty">Empty. Ask Genie for something and it lands here.</p>
      ) : (
        <div key={flashKey} className="flash">
          <p className="empty">{cart!.restaurant?.name}</p>
          <ul className="cart-lines">
            {cart!.items.map((item) => (
              <li key={item.dish_id}>
                <span>
                  {item.quantity} × {item.name}
                </span>
                <span className="amt">₹{item.line_total}</span>
              </li>
            ))}
          </ul>
          <div className="cart-total">
            <span>Total</span>
            <span>₹{cart!.total}</span>
          </div>
          {cart!.eta_minutes != null && <p className="empty">About {cart!.eta_minutes} min to your door</p>}
          {cart!.warnings.length > 0 && (
            <ul className="cart-warn">
              {cart!.warnings.map((w) => (
                <li key={w}>{w}</li>
              ))}
            </ul>
          )}
          <p>
            <button className="btn btn-quiet" onClick={onClear}>
              Empty the cart
            </button>
          </p>
        </div>
      )}
    </section>
  );
}

export function OrderPanel({ order }: { order: Order | null }) {
  if (!order) return null;
  const cancelled = order.status === "CANCELLED";
  const current = STEPS.findIndex(([s]) => s === order.status);
  return (
    <section className="panel" aria-live="polite">
      <h2>Your order</h2>
      <p className="empty">
        {order.restaurant.name}, ₹{order.total}
        {!cancelled && order.status !== "DELIVERED" ? `, about ${order.minutes_remaining} min left` : ""}
      </p>
      {cancelled ? (
        <p className="error-text">Cancelled</p>
      ) : (
        <ol className="steps">
          {STEPS.map(([status, label], i) => (
            <li key={status} className={i < current ? "done" : i === current ? (status === "DELIVERED" ? "done" : "now") : ""}>
              {label}
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}
