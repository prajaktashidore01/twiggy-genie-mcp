// POST /api/attack {id}: runs one of the six fixed attacks against the live MCP server and
// returns what it answered. The throwaway token stays on this server.
import { ATTACKS } from "@/lib/attack-list";
import { runAttack } from "@/lib/attacks";

export const runtime = "nodejs";
export const maxDuration = 60;

const API_URL = (process.env.NEXT_PUBLIC_API_URL ?? "http://localhost:4000").replace(/\/$/, "");

export async function POST(request: Request) {
  const body = (await request.json().catch(() => null)) as { id?: string } | null;
  const attack = ATTACKS.find((a) => a.id === body?.id);
  if (!attack) return Response.json({ error: "Unknown attack." }, { status: 400 });
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("timed out")), 50_000);
    });
    const running = runAttack(API_URL, attack.id, AbortSignal.timeout(50_000));
    running.catch(() => {}); // if the timeout wins, a late failure must not crash the process
    return Response.json(await Promise.race([running, timeout]));
  } catch (error) {
    console.error(`[attack] ${attack.id}: ${(error as Error).message}`);
    return Response.json({ error: "The Twiggy server didn't answer, so this proves nothing yet. It may be waking up: try again in a minute." }, { status: 502 });
  } finally {
    clearTimeout(timer);
  }
}
