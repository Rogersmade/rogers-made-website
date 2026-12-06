// Stripe webhook: confirms payments (marks the order "paid" and reduces stock once),
// releases reservations for checkouts that ended unpaid, and records refunds (emailing
// the customer and Rogers Made once per refund).
// Every request is verified with the webhook signing secret, so nobody can fake
// a payment by calling this URL. Safe to receive the same event more than once.
import type { Config } from "@netlify/functions";
import { createHmac, timingSafeEqual } from "node:crypto";
import { markPaid, markUnpaid, paymentMode, recordRefund, sameMode } from "../lib/orders.js";

const TOLERANCE_SECONDS = 300;

function verify(raw: string, header: string, secret: string) {
  const parts = header.split(",").map((p) => p.split("="));
  const t = parts.find(([k]) => k === "t")?.[1];
  const sigs = parts.filter(([k]) => k === "v1").map(([, v]) => v);
  if (!t || !sigs.length || Math.abs(Date.now() / 1000 - Number(t)) > TOLERANCE_SECONDS) return false;
  const expected = Buffer.from(createHmac("sha256", secret).update(`${t}.${raw}`).digest("hex"));
  return sigs.some((s) => { const b = Buffer.from(s); return b.length === expected.length && timingSafeEqual(b, expected); });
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
  // Full or partial refund made in Stripe: recorded, and emailed once per refund
  else if (event.type === "charge.refunded") await recordRefund(session);
  return new Response("ok");
};

export const config: Config = { path: "/api/stripe-webhook", method: ["POST"] };
