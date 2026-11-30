// Stripe webhook: confirms payments (marks the order "paid" and reduces stock once)
// and releases reservations for checkouts that ended unpaid.
// Every request is verified with the webhook signing secret, so nobody can fake
// a payment by calling this URL. Safe to receive the same event more than once.
import type { Config } from "@netlify/functions";
import { createHmac, timingSafeEqual } from "node:crypto";
import { and, eq, inArray, or, sql } from "drizzle-orm";
import { db } from "../../db/index.js";
import { orders } from "../../db/schema.js";
import { markPaid, markUnpaid, paymentMode, sameMode } from "../lib/orders.js";

const TOLERANCE_SECONDS = 300;

function verify(raw: string, header: string, secret: string) {
  const parts = header.split(",").map((p) => p.split("="));
  const t = parts.find(([k]) => k === "t")?.[1];
  const sigs = parts.filter(([k]) => k === "v1").map(([, v]) => v);
  if (!t || !sigs.length || Math.abs(Date.now() / 1000 - Number(t)) > TOLERANCE_SECONDS) return false;
  const expected = Buffer.from(createHmac("sha256", secret).update(`${t}.${raw}`).digest("hex"));
  return sigs.some((s) => { const b = Buffer.from(s); return b.length === expected.length && timingSafeEqual(b, expected); });
}

// Refund made in the Stripe dashboard. Records the refunded amount; a full refund
// changes the payment status to "refunded". Stock is not changed automatically.
async function markRefunded(charge: any) {
  const pi = typeof charge?.payment_intent === "string" ? charge.payment_intent : charge?.payment_intent?.id;
  const ref = charge?.metadata?.order_ref;
  if (!pi && !ref) return;
  const refunded = Math.max(0, Math.floor(Number(charge.amount_refunded) || 0));
  const full = charge.refunded === true;
  const match = pi && ref ? or(eq(orders.paymentIntentId, pi), eq(orders.id, ref)) : pi ? eq(orders.paymentIntentId, pi) : eq(orders.id, ref);
  const [order] = await db.update(orders)
    .set({ refundedPence: sql`GREATEST(${orders.refundedPence}, ${refunded})`, refundedAt: new Date(), ...(full ? { status: "refunded" } : {}) })
    .where(and(match, inArray(orders.status, ["paid", "refunded"])))
    .returning({ id: orders.id });
  if (order) console.log(`Order ${order.id}: ${full ? "fully" : "partly"} refunded (${refunded}p)`);
  else console.warn(`Refund for payment ${pi || ref} has no matching paid order`);
}

export default async (req: Request) => {
  const secret = process.env.ROGERS_STRIPE_WEBHOOK_SECRET || "";
  if (!secret) { console.error("Stripe webhook secret not set"); return new Response("Not configured", { status: 500 }); }

  const raw = await req.text();
  if (!verify(raw, req.headers.get("stripe-signature") || "", secret)) return new Response("Invalid signature", { status: 400 });

  const event = JSON.parse(raw);
  // A verified event from the other Stripe mode means the keys don't match (e.g. a live
  // webhook secret but still a test key). Refuse it with an error so Stripe keeps
  // retrying for up to 3 days, and the payment is picked up once the keys are fixed.
  if (!sameMode(event)) {
    console.error(`Stripe ${event.livemode ? "live" : "test"}-mode event refused: this site's payment mode is ${paymentMode() || "unavailable"}. Check the Stripe key and webhook secret match.`);
    return new Response("Payment mode mismatch", { status: 503 });
  }
  const session = event.data?.object;

  if (event.type === "checkout.session.completed" && session?.payment_status === "paid") await markPaid(session);
  else if (event.type === "checkout.session.async_payment_succeeded") await markPaid(session);
  // Abandoned checkout / declined delayed payment: no payment taken, reservation released, stock untouched
  else if (event.type === "checkout.session.expired") await markUnpaid(session.id, "expired");
  else if (event.type === "checkout.session.async_payment_failed") await markUnpaid(session.id, "failed");
  else if (event.type === "charge.refunded") await markRefunded(session);
  return new Response("ok");
};

export const config: Config = { path: "/api/stripe-webhook", method: ["POST"] };
