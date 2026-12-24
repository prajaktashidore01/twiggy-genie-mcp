// The order preview as a kitchen order ticket, with the one decisive button.
// "Yes, place order" sends an explicit yes into the chat; Genie then calls place_order.

export interface PreviewLine {
  dish_id: string;
  name: string;
  quantity: number;
  line_total: number;
  /** Group orders: who added it */
  added_by?: string;
}

export interface Preview {
  confirmation_id: string;
  restaurant: { name: string };
  items: PreviewLine[];
  subtotal: number;
  delivery_fee: number;
  total: number;
  eta_minutes: number;
  deliver_to: string;
  needs_acknowledgement: string[];
  over_budget: boolean;
  budget: number;
  /** Set when the restaurant is in another city than the user. */
  delivery_note?: string;
  /** Checks the order passed (diet, allergies avoided, budget, rating), from the server. */
  checks?: string[];
}

/** One add-on from the same restaurant, chosen by the API from the real menu. */
export interface Pairing {
  name: string;
  price: number;
  new_total: number;
  reason: string;
}

/** We check what the menu says; only the kitchen knows what else its pans have touched. */
export const ALLERGY_NOTE = "Allergens are checked against the menu's data. The kitchen may still handle them, so if your allergy is severe, ask the restaurant first.";

interface Props {
  preview: Preview;
  placed: boolean;
  busy: boolean;
  onConfirm(): void;
  onChange(): void;
  /** Ask Genie for cheaper alternatives. */
  onCheaper?(): void;
  pairing?: Pairing | null;
  onAdd?(pairing: Pairing): void;
}

export function Ticket({ preview, placed, busy, onConfirm, onChange, onCheaper, pairing, onAdd }: Props) {
  const highValue = preview.needs_acknowledgement.includes("HIGH_VALUE");
  return (
    <section className={`ticket${placed ? " placed" : ""}`} aria-label="Order preview">
      <h3>Your order</h3>
      <p className="from">from {preview.restaurant.name}</p>
      <table>
        <tbody>
          {preview.items.map((item) => (
            <tr key={`${item.dish_id}-${item.added_by ?? ""}`}>
              <td className="qty">{item.quantity} ×</td>
              <td>
                {item.name}
                {item.added_by && <span className="by">for {item.added_by}</span>}
              </td>
              <td className="amt">₹{item.line_total}</td>
            </tr>
          ))}
          {preview.delivery_fee > 0 && (
            <tr>
              <td className="qty" />
              <td>Delivery</td>
              <td className="amt">₹{preview.delivery_fee}</td>
            </tr>
          )}
        </tbody>
      </table>
      <div className="total">
        <span>Total</span>
        <span>₹{preview.total}</span>
      </div>
      <p className="meta">
        Arrives in about {preview.eta_minutes} min{preview.deliver_to ? `, to ${preview.deliver_to}` : ""}
      </p>
      {preview.checks && preview.checks.length > 0 && (
        <div className="why">
          <span className="why-label">Why this</span>
          <ul aria-label="Checks this order passed">
            {preview.checks.map((check) => (
              <li key={check}>{check}</li>
            ))}
          </ul>
        </div>
      )}
      {preview.checks?.some((check) => check.startsWith("No ")) && <p className="allergy-note">{ALLERGY_NOTE}</p>}
      <p className="meta">Pay on delivery (demo, no real payment)</p>
      {!placed && pairing && onAdd && (
        <div className="pairing">
          <span className="why-label">Goes well with this</span>
          <button className="btn btn-quiet" onClick={() => onAdd(pairing)} disabled={busy}>
            + {pairing.name} ₹{pairing.price}
          </button>
          <span className="pairing-note">
            {pairing.reason}, new total ₹{pairing.new_total}
          </span>
        </div>
      )}
      {preview.delivery_note && <p className="warn">{preview.delivery_note}</p>}
      {highValue && <p className="warn">This order is above ₹2,000, so Genie will ask you to confirm the amount a second time.</p>}
      {preview.over_budget && <p className="warn">This is ₹{preview.total - preview.budget} above your budget of ₹{preview.budget}. Placing it means you agree to that.</p>}
      {placed ? (
        <span className="stamp">Ordered</span>
      ) : (
        <div className="actions">
          <button className="btn btn-confirm" onClick={onConfirm} disabled={busy}>
            Yes, place order
          </button>
          <button className="btn btn-quiet" onClick={onChange} disabled={busy}>
            Change something
          </button>
          {onCheaper && (
            <button className="btn btn-quiet" onClick={onCheaper} disabled={busy}>
              Cheaper option
            </button>
          )}
        </div>
      )}
    </section>
  );
}
