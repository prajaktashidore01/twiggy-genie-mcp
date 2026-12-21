// The agent's own confirmation gate, on top of the server's confirmation id.
//
// The server already refuses place_order without a fresh confirmation id. This gate adds
// the other half: the agent may only *send* place_order when the user's latest message
// is an explicit yes, given after the preview was shown. For orders above ₹2,000 it needs
// two separate yeses after the preview (the "ask again" rule). A model that tries to skip
// the question gets a NEEDS_USER_YES result instead of an order.
import type { ChatMessage } from "./llm";

const NEGATIVE = /\b(no|nope|nah|not|don'?t|do not|wait|hold on|stop|cancel|change|swap|replace|remove|instead|but|add|make it|another|different|cheaper|less|more|nahi|mat|ruko)\b/i;
const AFFIRMATIVE =
  /\b(yes|yeah|yep|yup|ya|yea|sure|ok|okay|confirm|confirmed|go ahead|go for it|place (it|the order|my order)|order (it|now)|do it|sounds good|perfect|correct|haan|han|ha|ji|theek hai|thik hai|kar do|order kar do|chalega)\b/i;

/** True for a plain, unconditional yes like "yes", "Yes please, place it", "haan kar do". */
export function isExplicitYes(text: string): boolean {
  const t = text.trim().toLowerCase();
  if (!t || t.length > 80) return false;
  if (NEGATIVE.test(t)) return false;
  return AFFIRMATIVE.test(t);
}

/** True when the user is asking to cancel, e.g. "cancel my order", "please cancel it". */
export function asksToCancel(text: string): boolean {
  return /\bcancel\b/i.test(text) && !/\b(don'?t|do not|no need to|not)\s+cancel\b/i.test(text);
}

interface Preview {
  confirmationId: string;
  needsAck: string[];
  messageIndex: number;
}

/** The most recent successful preview_order result in the conversation. */
export function lastPreview(messages: ChatMessage[]): Preview | null {
  const names = new Map<string, string>();
  for (const m of messages) {
    if (m.role === "assistant") for (const call of m.tool_calls ?? []) names.set(call.id, call.function.name);
  }
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.role !== "tool") continue;
    const name = m.name ?? names.get(m.tool_call_id);
    if (name !== "preview_order") continue;
    try {
      const data = JSON.parse(m.content);
      if (data.confirmation_id) {
        return { confirmationId: data.confirmation_id, needsAck: data.needs_acknowledgement ?? [], messageIndex: i };
      }
    } catch {
      /* not JSON: ignore */
    }
  }
  return null;
}

export interface GateDecision {
  allowed: boolean;
  code?: "NEEDS_PREVIEW" | "NEEDS_USER_YES" | "WRONG_CONFIRMATION_ID" | "NEEDS_SECOND_YES" | "NEEDS_CANCEL_REQUEST";
  message?: string;
}

/** Decides whether the agent may send this tool call to the server right now. */
export function checkToolCall(name: string, args: Record<string, unknown>, messages: ChatMessage[]): GateDecision {
  const userMessages = messages.filter((m): m is Extract<ChatMessage, { role: "user" }> => m.role === "user");
  const latestUser = userMessages.at(-1)?.content ?? "";

  if (name === "cancel_order") {
    return asksToCancel(latestUser)
      ? { allowed: true }
      : { allowed: false, code: "NEEDS_CANCEL_REQUEST", message: "Only cancel when the user asks to. Ask them first." };
  }
  if (name !== "place_order") return { allowed: true };

  const preview = lastPreview(messages);
  if (!preview) {
    return { allowed: false, code: "NEEDS_PREVIEW", message: "Call preview_order, show the user the preview, and wait for their yes." };
  }
  if (args.confirmation_id !== preview.confirmationId) {
    return { allowed: false, code: "WRONG_CONFIRMATION_ID", message: "Use the confirmation_id from the latest preview_order." };
  }
  const yeses = messages
    .slice(preview.messageIndex + 1)
    .filter((m) => m.role === "user" && isExplicitYes(m.content)).length;
  if (!isExplicitYes(latestUser) || yeses === 0) {
    return {
      allowed: false,
      code: "NEEDS_USER_YES",
      message: "The user hasn't said yes to this preview. Show it to them and ask whether to place the order.",
    };
  }
  const acknowledged = Array.isArray(args.acknowledged) ? args.acknowledged : [];
  if (preview.needsAck.includes("HIGH_VALUE") && acknowledged.includes("HIGH_VALUE") && yeses < 2) {
    return {
      allowed: false,
      code: "NEEDS_SECOND_YES",
      message: "This order is above ₹2,000. Tell the user the total and ask them to confirm a second time before ordering.",
    };
  }
  return { allowed: true };
}
