// Stripe webhook: the only place an order is marked "paid" and stock reduced.
// Every request is verified with the webhook signing secret, so nobody can fake
// a payment by calling this URL. Safe to receive the same event more than once.
import type { Config } from "@netlify/functions";
import { createHmac, timingSafeEqual } from "node:crypto";
import { purgeCache } from "@netlify/cache";
import { and, eq, sql } from "drizzle-orm";
import { db } from "../../db/index.js";
import { orders, products } from "../../db/schema.js";

const TOLERANCE_SECONDS = 300;

function verify(raw: string, header: string, secret: string) {
  const parts = header.split(",").map((p) => p.split("="));
  const t = parts.find(([k]) => k === "t")?.[1];
  const sigs = parts.filter(([k]) => k === "v1").map(([, v]) => v);
  if (!t || !sigs.length || Math.abs(Date.now() / 1000 - Number(t)) > TOLERANCE_SECONDS) return false;
  const expected = Buffer.from(createHmac("sha256", secret).update(`${t}.${raw}`).digest("hex"));
  return sigs.some((s) => { const b = Buffer.from(s); return b.length === expected.length && timingSafeEqual(b, expected); });
}

async function markPaid(session: any) {
  const paid = await db.transaction(async (tx) => {
    const [order] = await tx.update(orders)
      .set({ status: "paid", paidAt: new Date(), paymentIntentId: typeof session.payment_intent === "string" ? session.payment_intent : null })
      .where(and(eq(orders.stripeSessionId, session.id), eq(orders.status, "pending")))
      .returning();
    if (!order) return null; // unknown session or already processed
    const qty = new Map<string, number>();
    for (const i of order.items) qty.set(i.id, (qty.get(i.id) || 0) + i.qty);
    for (const [id, n] of qty) {
      await tx.update(products)
        .set({ stock: sql`GREATEST(${products.stock} - ${n}, 0)`, updatedAt: new Date() })
        .where(eq(products.id, id));
    }
    return order;
  });
  if (!paid) return;
  if (paid.totalPence !== session.amount_total) console.warn(`Order ${paid.id}: Stripe total ${session.amount_total} differs from order total ${paid.totalPence}`);
  console.log(`Order ${paid.id} paid; stock updated`);
  try { await purgeCache({ tags: ["shop"] }); } catch (err) { console.error("cache purge failed", err); }
}

export default async (req: Request) => {
  const secret = process.env.ROGERS_STRIPE_WEBHOOK_SECRET || "";
  if (!secret) { console.error("Stripe webhook secret not set"); return new Response("Not configured", { status: 500 }); }

  const raw = await req.text();
  if (!verify(raw, req.headers.get("stripe-signature") || "", secret)) return new Response("Invalid signature", { status: 400 });

  const event = JSON.parse(raw);
  if (event.livemode) { console.warn("Ignoring live-mode Stripe event (test mode only)"); return new Response("ok"); }
  const session = event.data?.object;

  if (event.type === "checkout.session.completed" && session?.payment_status === "paid") await markPaid(session);
  else if (event.type === "checkout.session.async_payment_succeeded") await markPaid(session);
  else if (event.type === "checkout.session.expired" || event.type === "checkout.session.async_payment_failed") {
    await db.update(orders).set({ status: "expired" }).where(and(eq(orders.stripeSessionId, session.id), eq(orders.status, "pending")));
  }
  return new Response("ok");
};

export const config: Config = { path: "/api/stripe-webhook", method: ["POST"] };
