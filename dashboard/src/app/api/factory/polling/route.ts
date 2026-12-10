import { factoryAuthorized } from "@/server/auth";
import { getDb } from "@/server/db-instance";

// The poll tick of a target starts (on: true) or ends (on: false), for the menu's spinner (factory-status route).
// An end with failed ({ error, retryAt }) keeps the tick's error for the boards; an end without it clears the error.
export async function POST(req: Request) {
  if (!factoryAuthorized(req)) return Response.json({ error: "unauthorized" }, { status: 401 });
  const body = (await req.json().catch(() => undefined)) as { target?: unknown; on?: unknown; failed?: { error?: unknown; retryAt?: unknown } } | undefined;
  if (typeof body?.target !== "string" || !body.target || typeof body.on !== "boolean") return Response.json({ error: "target (string) and on (boolean) are required" }, { status: 400 });
  const f = body.failed;
  if (f !== undefined && (typeof f?.error !== "string" || typeof f.retryAt !== "string" || Number.isNaN(Date.parse(f.retryAt)))) return Response.json({ error: "failed needs error (string) and retryAt (an ISO time)" }, { status: 400 });
  getDb().factoryPolling(body.target, body.on ? new Date().toISOString() : undefined);
  if (!body.on) getDb().pollFailed(body.target, f && { error: f.error as string, retryAt: f.retryAt as string });
  return Response.json({ ok: true });
}
