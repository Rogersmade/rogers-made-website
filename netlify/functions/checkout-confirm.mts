// Public: called by the checkout page when the customer returns from Stripe after
// paying. Asks Stripe directly whether the session was paid and, if so, confirms the
// order exactly as the webhook would (mark paid, reduce stock once, send the order
// emails once). Stripe is the only source of truth: nothing the browser sends can
// mark an order paid. Needs the private order code from the customer's own return
// link. Safe to call more than once, and safe alongside the webhook.
// (Deploy previews never receive Stripe's webhook, so this is how previews confirm
// payments; on the live site it simply confirms sooner than the webhook.)
import type { Config } from "@netlify/functions";
import { timingSafeEqual } from "node:crypto";
import { eq } from "drizzle-orm";
import { db } from "../../db/index.js";
import { orders } from "../../db/schema.js";
import { json } from "../lib/shared.js";
import { markPaid, paymentMode, sameMode, stripe } from "../lib/orders.js";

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
  if (!paymentMode()) return json({ ok: false, status: "pending" }, 503);

  try {
    const session = await stripe("GET", `checkout/sessions/${encodeURIComponent(order.sessionId)}`);
    if (sameMode(session) && session?.payment_status === "paid") {
      await markPaid(session); // same path as the webhook: paid once, stock once, emails once
      return json({ ok: true, status: "paid" });
    }
    return json({ ok: true, status: "pending" }); // not paid yet: the webhook or 2-hour check will finish it
  } catch (err) {
    console.error(`Could not confirm payment for ${ref} with Stripe`, err);
    return json({ ok: false, status: "pending" }, 502);
  }
};

export const config: Config = { path: "/api/checkout/confirm", method: ["POST"] };
