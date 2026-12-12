import mongoose from "mongoose";
import { connectDB } from "@/lib/db";
import { getCurrentUser } from "@/lib/session";

// Receives short error reports from members' browsers (see lib/report-error) and keeps them
// for 30 days in the "clienterrors" collection, so phone-only problems can be diagnosed.
// No form contents are accepted: only the error text, page, browser and screen size.

const MAX_BODY = 8 * 1024;
const PER_MINUTE = 20; // per server instance — a guard against floods, not exact accounting
let windowStart = 0;
let windowCount = 0;
let indexReady = false;

const str = (v: unknown, max: number) => (typeof v === "string" ? v.slice(0, max) : undefined);

export async function POST(req: Request) {
  const now = Date.now();
  if (now - windowStart > 60_000) {
    windowStart = now;
    windowCount = 0;
  }
  if (++windowCount > PER_MINUTE) return new Response(null, { status: 204 });

  const raw = await req.text();
  if (raw.length > MAX_BODY) return new Response(null, { status: 413 });
  let b: Record<string, unknown>;
  try {
    b = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return new Response(null, { status: 400 });
  }

  try {
    await connectDB();
    const user = await getCurrentUser().catch(() => null);
    const col = mongoose.connection.collection("clienterrors");
    if (!indexReady) {
      await col.createIndex({ at: 1 }, { expireAfterSeconds: 30 * 24 * 60 * 60 });
      indexReady = true;
    }
    // Small key/value details only; anything bigger is dropped rather than cut mid-way.
    const extra = b.extra && typeof b.extra === "object" && JSON.stringify(b.extra).length <= 1000 ? b.extra : undefined;
    await col.insertOne({
      at: new Date(),
      kind: str(b.kind, 30),
      message: str(b.message, 500),
      name: str(b.name, 100),
      stack: str(b.stack, 2000),
      digest: str(b.digest, 100),
      path: str(b.path, 200),
      ua: str(b.ua, 400),
      screen: str(b.screen, 20),
      mem: typeof b.mem === "number" ? b.mem : undefined,
      extra,
      user: user?.id,
    });
  } catch (e) {
    console.error("[client-error] could not store report", e);
  }
  return new Response(null, { status: 204 });
}
