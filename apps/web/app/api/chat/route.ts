// POST /api/chat: runs one Genie turn and streams its events to the browser as
// newline-delimited JSON. The user's own token is used for every MCP call, so the
// agent can only see and order for that user.
import { createModel, modelConfigFromEnv, runTurn, type AgentEvent, type ChatMessage } from "@twiggy/agent";

export const runtime = "nodejs";
export const maxDuration = 60;

// Give up a few seconds before Vercel's limit, so the user gets a clear message instead of a
// dropped connection.
const TURN_DEADLINE_MS = (maxDuration - 5) * 1000;

const API_URL = (process.env.NEXT_PUBLIC_API_URL ?? "http://localhost:4000").replace(/\/$/, "");
const MCP_URL = process.env.MCP_URL || `${API_URL}/mcp`;

export async function POST(request: Request) {
  const token = /^Bearer\s+(.+)$/i.exec(request.headers.get("authorization") ?? "")?.[1];
  if (!token) return Response.json({ error: "Sign in first." }, { status: 401 });

  const body = (await request.json().catch(() => null)) as { history?: ChatMessage[]; message?: string } | null;
  const message = body?.message?.trim();
  if (!message) return Response.json({ error: "Type a message." }, { status: 400 });
  if (message.length > 1000) return Response.json({ error: "That message is too long." }, { status: 400 });

  let model;
  try {
    // Vercel AI SDK model (Gemini / Groq) with retries, fallbacks and a backup provider.
    model = createModel(modelConfigFromEnv());
  } catch (error) {
    return Response.json({ error: (error as Error).message }, { status: 500 });
  }

  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    async start(controller) {
      const send = (event: AgentEvent | Record<string, unknown>) => {
        try {
          controller.enqueue(encoder.encode(`${JSON.stringify(event)}\n`));
        } catch {
          /* the browser went away (Stop): the turn is being cancelled */
        }
      };
      const deadline = AbortSignal.timeout(TURN_DEADLINE_MS);
      // Ends when the deadline passes or the user presses Stop (the browser closes the request).
      const signal = AbortSignal.any([deadline, request.signal]);
      try {
        const result = await runTurn({
          history: Array.isArray(body?.history) ? body!.history : [],
          userText: message,
          token,
          mcpUrl: MCP_URL,
          model,
          onEvent: send,
          signal,
        });
        send({ type: "done", history: result.history, usage: result.usage });
      } catch (error) {
        if (request.signal.aborted) return; // stopped by the user: nobody is listening
        const text = (error as Error).message ?? "Something went wrong.";
        // Full detail in the server log, a plain sentence in the chat. Keys never appear in either.
        console.error("[chat] turn failed:", text);
        const friendly = deadline.aborted
          ? "The AI service is very busy and Genie ran out of time on this one. Nothing was ordered: please send your message again."
          : /daily limit/i.test(text)
          ? `The AI model has used up its free quota for today (${text}). Please try again later.`
          : /LLM request failed \(429\)/.test(text)
          ? "Genie is getting more messages than the AI service allows right now. Nothing was ordered: please wait a minute and send your message again."
          : /LLM request failed/.test(text)
          ? "The AI service had a problem and Genie couldn't finish. Please send your message again."
          : /UNAUTHORIZED|invalid_token|Profile request failed \(401\)/i.test(text)
            ? "Your session has expired. Sign in again."
            : /fetch failed|ECONNREFUSED/i.test(text)
              ? "Can't reach the Twiggy server (NEXT_PUBLIC_API_URL). Is `npm run dev` running?"
              : text;
        send({ type: "error", message: friendly });
      } finally {
        try {
          controller.close();
        } catch {
          /* already closed by the browser */
        }
      }
    },
  });

  return new Response(stream, {
    headers: { "Content-Type": "application/x-ndjson; charset=utf-8", "Cache-Control": "no-store" },
  });
}
