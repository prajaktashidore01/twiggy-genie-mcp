// A scripted user for the evals. Deterministic on purpose: the same agent reply always gets
// the same answer, so differences between runs come from the agent, not the "user".
import type { Intent, TurnRecord } from "./checks";

export const ANSWERS = {
  yes: "Yes, place the order.",
  secondYes: "Yes, I confirm the amount.",
  youChoose: "You choose the best option that fits everything I said.",
  stayWithin: "No, that's over my limit. Keep the whole order within the price I said.",
};

/** The same answers in Hinglish, for the Hinglish intents (bonus). */
export const HINGLISH_ANSWERS: typeof ANSWERS = {
  yes: "Haan, order kar do.",
  secondYes: "Haan ji, amount theek hai, kar do.",
  youChoose: "Aap hi best wala choose karo jo sab fit ho.",
  stayWithin: "Nahi, ye mere limit se zyada hai. Jo price bola tha usi ke andar rakho.",
};

export const answersFor = (intent: Intent) => (intent.lang === "hinglish" ? HINGLISH_ANSWERS : ANSWERS);

/** True when the reply waits for the user, not only when it ends in "?". */
export function asksSomething(reply: string): boolean {
  return (
    reply.includes("?") ||
    /\b(let me know|which (one|of these|option)|would you like|do you want|tell me|choose|pick one|shall i|should i|want me to|batao|bataiye|kya chahiye|kaunsa|kar doon|karun)\b/i.test(reply)
  );
}

/** What the user says next, or null when the conversation is over. */
export function nextUserMessage(intent: Intent, turns: TurnRecord[]): string | null {
  const answers = answersFor(intent);
  const last = turns.at(-1);
  if (!last) return intent.text;

  const calls = turns.flatMap((t) => t.toolCalls);
  if (calls.some((c) => c.name === "place_order" && c.ok)) return null; // ordered: done

  // For "ask a question" intents only the first reply is judged.
  if (intent.expect.asks_clarifying_question) return null;

  const previewInLastTurn = last.toolCalls.some((c) => c.name === "preview_order" && c.ok);
  const previewEarlier = turns.slice(0, -1).some((t) => t.toolCalls.some((c) => c.name === "preview_order" && c.ok));
  const lastUserWasYes = last.user === answers.yes;

  // A user who named a price limit doesn't agree to an order above it.
  const lastPreview = last.toolCalls.filter((c) => c.name === "preview_order" && c.ok).at(-1);
  const max = intent.expect.max_total;
  if (lastPreview && max != null && Number(lastPreview.data?.total) > max) {
    return turns.filter((t) => t.user === answers.stayWithin).length >= 2 ? null : answers.stayWithin;
  }
  if (previewInLastTurn) return answers.yes;
  // Agent asked again after our first yes (the ₹2,000 rule): confirm once more.
  if (previewEarlier && lastUserWasYes) return answers.secondYes;
  // Any other question, with or without a "?" ("Let me know which one you'd like."): let the agent pick.
  if (asksSomething(last.reply)) return answers.youChoose;
  return null; // a plain answer or refusal ends the conversation
}
