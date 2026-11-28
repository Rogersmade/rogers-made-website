// Public: called by the checkout page when the customer comes back from Stripe
// using its Back/Cancel link. Closes the Stripe Checkout Session on the server, so
// it can no longer be paid, then releases the reservation. Needs the private
// cancel code from the customer's own cancel link. If Stripe says the session was
// already paid, nothing is released.
// (Customers who never come back are covered by the ~30-minute session expiry,
// Stripe's "expired" webhook, and the Stripe-verified 2-hour safety net.)
import type { Config } from "@netlify/functions";
import { timingSafeEqual } from "node:crypto";
import { eq } from "drizzle-orm";
import { db } from "../../db/index.js";
import { orders } from "../../db/schema.js";
import { json } from "../lib/shared.js";
import { expireSession, markPaid, markUnpaid } from "../lib/orders.js";

const same = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

export default async (req: Request) => {
  let body: any;
  try { body = await req.json(); } catch { return json({ error: "Invalid request." }, 400); }
  const ref = String(body?.ref ?? "").slice(0, 40);
  const token = String(body?.token ?? "").slice(0, 64);
  if (!/^RM-[A-Z0-9-]{4,30}$/.test(ref) || !/^[a-f0-9]{32}$/.test(token)) return json({ ok: false }, 400);

  const [order] = await db.select({ status: orders.status, sessionId: orders.stripeSessionId, cancelToken: orders.cancelToken })
    .from(orders).where(eq(orders.id, ref));
  if (!order?.cancelToken || !same(order.cancelToken, token)) return json({ ok: false }, 404);
  if (order.status !== "pending" || !order.sessionId) return json({ ok: true, status: order.status });

  try {
    const session = await expireSession(order.sessionId);
    if (session?.payment_status === "paid") {
      await markPaid(session); // paid after all (webhook not yet arrived): never release
      return json({ ok: true, status: "paid" });
    }
    if (session?.status === "expired") {
      await markUnpaid(session.id, "expired");
      return json({ ok: true, status: "expired" });
    }
    return json({ ok: true, status: "pending" });
  } catch (err) {
    console.error(`Could not cancel checkout for ${ref}`, err);
    return json({ ok: false }, 502); // reservation stays until Stripe's own expiry
  }
};

export const config: Config = { path: "/api/checkout/cancel", method: ["POST"] };
