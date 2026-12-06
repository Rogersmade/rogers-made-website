// Order state changes shared by checkout, cancel and the Stripe webhook.
// Every change is conditional on the order still being "pending", so duplicate or
// simultaneous events can only ever apply once: the database row lock makes the
// second caller wait, then it finds the order already changed and does nothing.
import { purgeCache } from "@netlify/cache";
import { and, asc, eq, inArray, isNull, or, sql } from "drizzle-orm";
import { db } from "../../db/index.js";
import { orders, products } from "../../db/schema.js";
import { queueRefundEmails, sendPaidOrderEmails, sendRefundEmails } from "./emails.js";
import { isLiveSite } from "./deploy.js";

// A pending order normally ends within ~30 minutes (the Stripe session expiry).
// If one is still pending after this long, Stripe is asked what happened before
// the reservation is released. It is never released without Stripe's answer.
export const STALE_AFTER_MS = 2 * 60 * 60 * 1000;
export const SESSION_MINUTES = 31; // Stripe requires at least 30 minutes

export const stripeKey = () => process.env.ROGERS_STRIPE_SECRET_KEY || "";
export const isTestKey = (key: string) => /^(rk|sk)_test_/.test(key);

// Payment mode comes from the Stripe key that's configured:
// - a test key (rk_test_/sk_test_) works everywhere and never takes real money;
// - a live key (rk_live_/sk_live_) works ONLY on the published live site. Deploy
//   previews, branch deploys and local development refuse it, so a preview can never
//   take a real payment even if a live key is accidentally made available to it.
// null means payments are unavailable (no key, unknown key, or live key off the live site).
export type PaymentMode = "test" | "live";
export const keyMode = (key: string): PaymentMode | null =>
  /^(rk|sk)_test_[A-Za-z0-9_]+$/.test(key) ? "test" : /^(rk|sk)_live_[A-Za-z0-9_]+$/.test(key) ? "live" : null;
export function paymentMode(): PaymentMode | null {
  const mode = keyMode(stripeKey());
  return mode === "live" && !isLiveSite() ? null : mode;
}
// Stripe objects (sessions, events) must be from the same mode as this site
export const sameMode = (obj: any) => { const m = paymentMode(); return !!m && Boolean(obj?.livemode) === (m === "live"); };

// Minimal Stripe API call (form-encoded; no SDK needed). Throws on any error.
export async function stripe(method: "GET" | "POST", path: string, form?: URLSearchParams) {
  const key = stripeKey();
  if (!paymentMode()) throw new Error("Stripe key missing or invalid, or a live key outside the live site");
  const res = await fetch(`https://api.stripe.com/v1/${path}`, {
    method,
    headers: { Authorization: `Bearer ${key}`, ...(form ? { "Content-Type": "application/x-www-form-urlencoded" } : {}) },
    body: form,
  });
  const body: any = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err: any = new Error(`Stripe ${method} ${path.split("?")[0]} failed: ${res.status} ${body?.error?.type || ""} ${body?.error?.message || ""}`);
    err.stripeStatus = res.status;
    throw err;
  }
  return body;
}

// Payment confirmed by Stripe: mark paid and reduce stock, exactly once.
export async function markPaid(session: any) {
  const ref = typeof session?.metadata?.order_ref === "string" ? session.metadata.order_ref : "";
  const paid = await db.transaction(async (tx) => {
    const [order] = await tx.update(orders)
      .set({ status: "paid", paidAt: new Date(), stripeSessionId: session.id, paymentIntentId: typeof session.payment_intent === "string" ? session.payment_intent : null })
      .where(and(
        eq(orders.status, "pending"),
        // Normally matched by session; the order reference covers the rare case where
        // the session id never got saved on the order (e.g. a crash straight after Stripe replied)
        ref ? or(eq(orders.stripeSessionId, session.id), and(isNull(orders.stripeSessionId), eq(orders.id, ref))) : eq(orders.stripeSessionId, session.id),
      ))
      .returning({ id: orders.id, items: orders.items, totalPence: orders.totalPence });
    if (!order) return null; // unknown session or already processed
    const qty = new Map<string, number>();
    for (const i of order.items) qty.set(i.id, (qty.get(i.id) || 0) + i.qty);
    let conflict = false;
    for (const id of [...qty.keys()].sort()) {
      const n = qty.get(id)!;
      const [ok] = await tx.update(products)
        .set({ stock: sql`${products.stock} - ${n}`, updatedAt: new Date() })
        .where(and(eq(products.id, id), sql`${products.stock} >= ${n}`))
        .returning({ id: products.id });
      if (!ok) {
        const [exists] = await tx.select({ stock: products.stock }).from(products).where(eq(products.id, id));
        if (exists) { conflict = true; console.error(`Order ${order.id}: paid but only ${exists.stock} of ${id} left (needed ${n}). Stock not reduced for this item.`); }
      }
    }
    if (conflict) await tx.update(orders).set({ stockConflict: true }).where(eq(orders.id, order.id));
    return order;
  });
  if (!paid) {
    const [known] = await db.select({ id: orders.id }).from(orders).where(eq(orders.stripeSessionId, session.id));
    if (!known) console.warn(`Paid Stripe session ${session.id} (ref ${ref || "?"}) has no matching order in this database`);
    return false; // already processed (or unknown): stock is never reduced twice
  }
  if (paid.totalPence !== session.amount_total) console.warn(`Order ${paid.id}: Stripe total ${session.amount_total} differs from order total ${paid.totalPence}`);
  console.log(`Order ${paid.id} paid; stock updated`);
  try { await purgeCache({ tags: ["shop"] }); } catch (err) { console.error("cache purge failed", err); }
  // Only here, right after this payment moved the order from pending to paid. Repeated
  // Stripe events for an already-paid order never start emails. Never throws, so email
  // problems can't affect the payment.
  // Stripe's confirmed amount is passed on so the owner copy can flag any mismatch.
  await sendPaidOrderEmails(paid.id, { pence: typeof session.amount_total === "number" ? session.amount_total : null, currency: session.currency });
  return true;
}

// Refund made in the Stripe dashboard (charge.refunded event). Records the refunded
// total; a full refund changes the payment status to "refunded". Stock is not changed.
//
// Stripe sends charge.refunded for every refund, full or partial, with the charge's
// running refunded total, and may send the same event more than once or out of order.
// The order row is locked, and a refund only counts as new if this event's total is
// higher than the total already recorded. Only then are the customer's refund email and
// the owner notification queued, in the same transaction, so each refund is emailed
// once: a repeated or older event changes nothing and sends nothing.
// Returns the amount this event newly recorded, in pence (0 if nothing new).
export async function recordRefund(charge: any) {
  const pi = typeof charge?.payment_intent === "string" ? charge.payment_intent : charge?.payment_intent?.id;
  const ref = typeof charge?.metadata?.order_ref === "string" ? charge.metadata.order_ref : "";
  if (!pi && !ref) return 0;
  const reported = Math.max(0, Math.floor(Number(charge.amount_refunded) || 0));
  const full = charge.refunded === true;
  const match = pi && ref ? or(eq(orders.paymentIntentId, pi), eq(orders.id, ref)) : pi ? eq(orders.paymentIntentId, pi) : eq(orders.id, ref);

  const result = await db.transaction(async (tx) => {
    const [order] = await tx.select({ id: orders.id, refundedPence: orders.refundedPence }).from(orders)
      .where(and(match, inArray(orders.status, ["paid", "refunded"]))).limit(1).for("update");
    if (!order) return null;
    const amount = reported - order.refundedPence;
    if (amount <= 0) {
      // Repeated or out-of-date event: the refund is already recorded. A full refund still
      // makes sure the status says so; nothing else changes and nothing is emailed.
      if (full) await tx.update(orders).set({ status: "refunded" }).where(eq(orders.id, order.id));
      return { id: order.id, amount: 0, total: order.refundedPence, emails: [] as string[] };
    }
    const now = new Date();
    await tx.update(orders)
      .set({ refundedPence: reported, refundedAt: now, ...(full ? { status: "refunded" } : {}) })
      .where(eq(orders.id, order.id));
    const emails = await queueRefundEmails(tx, order.id, { amountPence: amount, totalRefundedPence: reported, full, refundedAt: now.toISOString() });
    return { id: order.id, amount, total: reported, emails };
  });

  if (!result) { console.warn(`Refund for payment ${pi || ref} has no matching paid order`); return 0; }
  if (!result.amount) { console.log(`Order ${result.id}: refund already recorded (${result.total}p); nothing sent`); return 0; }
  console.log(`Order ${result.id}: ${full ? "fully" : "partly"} refunded (${result.amount}p, ${result.total}p in total)`);
  // Never throws, so an email problem can't affect the refund being recorded
  if (result.emails.length) await sendRefundEmails(result.id, result.emails);
  return result.amount;
}

// Checkout ended without payment: release the reservation. Stock is never touched.
export async function markUnpaid(sessionId: string, status: "expired" | "failed") {
  const rows = await db.update(orders).set({ status })
    .where(and(eq(orders.stripeSessionId, sessionId), eq(orders.status, "pending")))
    .returning({ id: orders.id });
  if (rows.length) console.log(`Order ${rows[0].id}: ${status}; reservation released`);
  return rows.length > 0;
}

// Close an open Stripe Checkout Session so it can no longer be paid. Returns the
// session as Stripe reports it afterwards (status "expired" on success).
export async function expireSession(sessionId: string) {
  try {
    return await stripe("POST", `checkout/sessions/${encodeURIComponent(sessionId)}/expire`);
  } catch (err: any) {
    // Stripe refuses if the session is no longer open (already paid or expired): read its real state
    if (err.stripeStatus === 400) return stripe("GET", `checkout/sessions/${encodeURIComponent(sessionId)}`);
    throw err;
  }
}

// The customer is retrying checkout and has proved (with the private order code) that
// an earlier pending checkout is theirs. Close that Stripe session and release its
// reservation, but only once Stripe confirms it ended unpaid. Returns:
// - "paid":     Stripe says it was paid; the order is confirmed and nothing is released
// - "released": the session is closed and its reservation released
// - "held":     anything else (still processing, other Stripe mode, unclear): keep holding
// Throws if Stripe can't be reached; the caller keeps the reservation in that case too.
export async function releaseOwnCheckout(sessionId: string): Promise<"paid" | "released" | "held"> {
  const session = await expireSession(sessionId);
  if (!sameMode(session)) return "held";
  if (session?.payment_status === "paid") { await markPaid(session); return "paid"; }
  if (session?.status === "expired") return (await markUnpaid(session.id, "expired")) ? "released" : "held";
  return "held";
}

// Apply Stripe's view of a session to its order. Returns true if the reservation was released.
async function applySession(session: any) {
  if (!sameMode(session)) return false; // never act on a session from the other mode
  if (session?.payment_status === "paid") { await markPaid(session); return false; }
  if (session?.status === "open") session = await expireSession(session.id);
  if (session?.status === "expired" && session?.payment_status !== "paid") return markUnpaid(session.id, "expired");
  return false; // e.g. complete but a delayed payment still processing: keep holding
}

// Safety net for reservations still pending after STALE_AFTER_MS (e.g. a missed
// Stripe "expired" event). Each one is checked with Stripe first; anything Stripe
// can't confirm as unpaid keeps holding its stock.
// Runs from the scheduled release-stale-reservations function (every 15 minutes) and,
// only where Netlify doesn't run scheduled functions (deploy previews, branch deploys,
// local development), at the start of a checkout. Returns how many orders it checked.
export async function resolveStaleReservations(limit = 10) {
  const cutoff = new Date(Date.now() - STALE_AFTER_MS);
  const stale = await db.select({ id: orders.id, stripeSessionId: orders.stripeSessionId, createdAt: orders.createdAt })
    .from(orders).where(and(eq(orders.status, "pending"), sql`${orders.createdAt} < ${cutoff}`))
    .orderBy(asc(orders.createdAt)).limit(limit);
  for (const o of stale) {
    try {
      if (o.stripeSessionId) {
        await applySession(await stripe("GET", `checkout/sessions/${encodeURIComponent(o.stripeSessionId)}`));
        continue;
      }
      // No session saved on the order: look for one Stripe created for this reference around that time
      const from = Math.floor(o.createdAt.getTime() / 1000) - 120;
      const list = await stripe("GET", `checkout/sessions?limit=100&created[gte]=${from}&created[lte]=${from + 900}`);
      const match = (list?.data || []).find((s: any) => s.client_reference_id === o.id);
      if (match) {
        await db.update(orders).set({ stripeSessionId: match.id }).where(and(eq(orders.id, o.id), isNull(orders.stripeSessionId)));
        await applySession(match);
      } else if (list?.has_more === false) {
        // Stripe confirms no checkout session exists for this order, so it can't have been paid
        await db.update(orders).set({ status: "failed" }).where(and(eq(orders.id, o.id), eq(orders.status, "pending"), isNull(orders.stripeSessionId)));
        console.log(`Order ${o.id}: no Stripe session found; reservation released`);
      }
    } catch (err) {
      console.error(`Could not check stale order ${o.id} with Stripe; keeping its reservation`, err);
    }
  }
  return stale.length;
}
