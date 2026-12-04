// Sends order emails through Resend, at most once each.
//
// Who can be emailed:
// - Only the published production deploy (the live site) emails customers.
// - Every other environment (deploy previews, branch deploys, unpublished or old
//   production deploys, local development, or an unknown context) sends every email
//   to TEST_RECIPIENT with [TEST] in the subject. This is decided on the server for
//   each send, and checked again right before the Resend call (assertSendAllowed).
//
// Which orders are emailed automatically:
// - A confirmation is started only at the moment Stripe's payment moves an order
//   from pending to paid (markPaid), and only if it was paid in the last hour.
// - Retries only resend emails that were already started that way and failed. They
//   never create new emails, so orders paid before emails existed (or paid orders
//   copied into a preview database) are never picked up.
//
// Duplicate protection: before sending, the email's row in order_emails is claimed
// (inserted, or re-claimed only if a previous attempt failed). A second caller,
// e.g. a repeated Stripe event, finds it already claimed or sent and does nothing.
// Every attempt for the same email uses the same Resend idempotency key; test and
// live sends use different keys so a test send can never block or replace a live one.
// A failed send is recorded and retried later; it never blocks a payment or an
// order status change.
import { randomUUID } from "node:crypto";
import { and, eq, gt, inArray, lt, or, sql } from "drizzle-orm";
import { db } from "../../db/index.js";
import { orderEmails, orders } from "../../db/schema.js";
import { stripe } from "./orders.js";
import {
  type DeployInfo, type Email, type EmailKind, type EmailOrder, type StripeAmount,
  OWNER_EMAIL, TEST_RECIPIENT, assertOwnerCopyRecipient, assertSendAllowed, dispatchNotice, isLiveDeploy, paidConfirmation, recipientFor, sampleDispatchOrder, sampleOrder,
} from "./email-templates.js";

export { OWNER_EMAIL, TEST_RECIPIENT };
export const FROM = "Rogers Made <orders@rogersmade.co.uk>";
export const MAX_ATTEMPTS = 5;
const RETRY_WINDOW_MS = 23 * 60 * 60 * 1000; // Resend keeps idempotency keys for 24 hours
const STALE_SENDING_MS = 10 * 60 * 1000; // a send interrupted mid-way can be retried after this
export const NEW_PAYMENT_WINDOW_MS = 60 * 60 * 1000; // confirmations only start for orders paid this recently

// OWNER_EMAIL (email-templates.ts) gets the private copy of every paid order and is the
// reply-to address on every email. It is fixed in code; no setting can change it.
const netlify = () => (globalThis as any).Netlify?.context;
const currentDeploy = (): DeployInfo => netlify()?.deploy;

// True only on the published live site. Read from the running request, never from settings.
export const isLive = () => isLiveDeploy(currentDeploy());

// For the admin dashboard banner
export const emailMode = () => ({ live: isLive(), testRecipient: TEST_RECIPIENT });

export type SendResult = "sent" | "already" | "failed" | "skipped";

async function sendWithResend(idempotencyKey: string, to: string, email: Email) {
  assertSendAllowed(isLive(), [to], email.subject);
  const key = process.env.RESEND_API_KEY || "";
  if (!key) throw new Error("RESEND_API_KEY is not set");
  const res = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json", "Idempotency-Key": idempotencyKey },
    body: JSON.stringify({ from: FROM, to: [to], reply_to: OWNER_EMAIL, subject: email.subject, html: email.html, text: email.text }),
    signal: AbortSignal.timeout(10000),
  });
  const body: any = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`Resend ${res.status} ${body?.name || ""} ${body?.message || ""}`.trim());
  return String(body?.id || "");
}

// Claims the right to send this email. Returns the claimed row, or null if it was
// already sent, is being sent right now, has used up its attempts, is too old to
// retry safely, or (when createIfMissing is false) was never started.
async function claim(orderId: string, kind: EmailKind, createIfMissing: boolean) {
  const now = new Date();
  const id = `${orderId}:${kind}`;
  const reclaimable = and(
    gt(orderEmails.createdAt, new Date(now.getTime() - RETRY_WINDOW_MS)),
    lt(orderEmails.attempts, MAX_ATTEMPTS),
    or(
      eq(orderEmails.status, "failed"),
      and(eq(orderEmails.status, "sending"), lt(orderEmails.updatedAt, new Date(now.getTime() - STALE_SENDING_MS))),
    ),
  );
  const set = { status: "sending", attempts: sql`${orderEmails.attempts} + 1`, updatedAt: now };
  const cols = { recipient: orderEmails.recipient, test: orderEmails.test, attempts: orderEmails.attempts };
  const rows = createIfMissing
    ? await db.insert(orderEmails)
        .values({ id, orderId, kind, recipient: "", test: !isLive(), status: "sending", attempts: 1 })
        .onConflictDoUpdate({ target: orderEmails.id, set, setWhere: reclaimable })
        .returning(cols)
    : await db.update(orderEmails).set(set).where(and(eq(orderEmails.id, id), reclaimable)).returning(cols);
  return rows[0] || null;
}

async function deliver(order: EmailOrder, kind: EmailKind, build: (test: boolean) => Email, createIfMissing: boolean): Promise<SendResult> {
  const id = `${order.id}:${kind}`;
  let claimed: Awaited<ReturnType<typeof claim>>;
  try {
    claimed = await claim(order.id, kind, createIfMissing);
    if (!claimed) return "already";
  } catch (err) {
    console.error(`Order ${order.id}: could not record ${kind} email`, err);
    return "failed";
  }
  // The recipient is worked out again for every attempt from where this code is
  // running now, never from what's stored. A row copied from the live database into
  // a preview is therefore still redirected to the test inbox, and an email first
  // tried in test mode is never re-sent to the customer by the live site.
  const live = isLive();
  const recipient = recipientFor(kind, live, order.email, claimed.test);
  if (!recipient) {
    await db.update(orderEmails).set({ status: "skipped", error: "No recipient (or first attempted in test mode)", updatedAt: new Date() })
      .where(eq(orderEmails.id, id)).catch(() => {});
    return "skipped";
  }
  const deployId = String((currentDeploy() as any)?.id || "local");
  const idempotencyKey = recipient.test ? `rogersmade-test-${deployId}-${id}-${claimed.attempts}` : `rogersmade-${id}`;
  try {
    await db.update(orderEmails).set({ recipient: recipient.to, test: recipient.test }).where(eq(orderEmails.id, id));
    if (kind === "owner_copy") assertOwnerCopyRecipient([recipient.to]);
    const resendId = await sendWithResend(idempotencyKey, recipient.to, build(recipient.test));
    await db.update(orderEmails).set({ status: "sent", resendId, error: "", sentAt: new Date(), updatedAt: new Date() }).where(eq(orderEmails.id, id));
    console.log(`Order ${order.id}: ${kind} email sent${recipient.test ? " (test, to the test inbox)" : ""}`);
    return "sent";
  } catch (err: any) {
    console.error(`Order ${order.id}: ${kind} email failed`, err?.message || err);
    await db.update(orderEmails).set({ status: "failed", error: String(err?.message || err).slice(0, 300), updatedAt: new Date() })
      .where(eq(orderEmails.id, id)).catch(() => {});
    return "failed";
  }
}

async function loadOrder(orderId: string) {
  const [o] = await db.select().from(orders).where(eq(orders.id, orderId));
  return o;
}

const confirmationBuilders = (o: EmailOrder, stripeAmount?: StripeAmount) => ({
  confirmation: (test: boolean) => paidConfirmation(o, { test }),
  owner_copy: (test: boolean) => paidConfirmation(o, { forOwner: true, test, stripeAmount }),
});

// The amount Stripe confirmed, for the owner copy's check against the order total.
// Normally passed in from the Stripe session that confirmed the payment. On a retry
// it's read back from Stripe (read-only). null if it can't be found out.
async function stripeAmountFor(o: { stripeSessionId: string | null }, given?: StripeAmount): Promise<StripeAmount> {
  if (given && typeof given.pence === "number") return given;
  if (!o.stripeSessionId) return null;
  try {
    const session = await stripe("GET", `checkout/sessions/${encodeURIComponent(o.stripeSessionId)}`);
    return typeof session?.amount_total === "number" ? { pence: session.amount_total, currency: session.currency } : null;
  } catch (err: any) {
    console.error(`Could not read the Stripe amount for the owner copy`, err?.message || err);
    return null;
  }
}

// Called only by markPaid, straight after Stripe's payment moved the order from
// pending to paid. Sends the confirmation and the owner copy. Orders paid longer ago
// than NEW_PAYMENT_WINDOW_MS are never started. Never throws.
export async function sendPaidOrderEmails(orderId: string, stripeAmount?: StripeAmount) {
  try {
    const o = await loadOrder(orderId);
    if (!o || o.status !== "paid" || !o.paidAt) return;
    if (Date.now() - o.paidAt.getTime() > NEW_PAYMENT_WINDOW_MS) {
      console.warn(`Order ${orderId}: paid ${o.paidAt.toISOString()}, too long ago to email automatically`);
      return;
    }
    const b = confirmationBuilders(o, await stripeAmountFor(o, stripeAmount));
    await deliver(o, "confirmation", b.confirmation, true);
    await deliver(o, "owner_copy", b.owner_copy, true);
  } catch (err) {
    console.error(`Order ${orderId}: paid order emails failed`, err);
  }
}

// Dispatch notification (with tracking details if added), when the owner marks a
// paid order Dispatched in the admin. Never throws.
export async function sendDispatchEmail(orderId: string): Promise<SendResult> {
  try {
    const o = await loadOrder(orderId);
    if (!o || o.status !== "paid" || !["dispatched", "completed"].includes(o.fulfilment)) return "skipped";
    // Off the live site the database is a copy of the live one, so it can hold real
    // customers' orders. Dispatch emails are only sent there for orders paid on this
    // copy: their payment confirmation was first recorded in test mode. Copied live
    // orders (confirmation recorded live, or no email record at all) are skipped
    // before anything is recorded or sent.
    if (!isLive()) {
      const [c] = await db.select({ test: orderEmails.test }).from(orderEmails)
        .where(and(eq(orderEmails.orderId, o.id), eq(orderEmails.kind, "confirmation")));
      if (c?.test !== true) {
        console.log(`Order ${o.id}: dispatch email skipped (order copied from the live site)`);
        return "skipped";
      }
    }
    return await deliver(o, "dispatch", (test) => dispatchNotice(o, { test }), true);
  } catch (err) {
    console.error(`Order ${orderId}: dispatch email failed`, err);
    return "failed";
  }
}

// Retries recent emails that failed or were interrupted. Used by the scheduled retry
// function (which only runs on the live site). Only existing email rows are retried;
// nothing new is ever created here.
export async function retryOrderEmails() {
  const now = Date.now();
  const due = await db.select({ orderId: orderEmails.orderId, kind: orderEmails.kind }).from(orderEmails)
    .where(and(
      inArray(orderEmails.status, ["failed", "sending"]),
      inArray(orderEmails.kind, ["confirmation", "owner_copy", "dispatch"]),
      lt(orderEmails.attempts, MAX_ATTEMPTS),
      gt(orderEmails.createdAt, new Date(now - RETRY_WINDOW_MS)),
      lt(orderEmails.updatedAt, new Date(now - 60 * 1000)),
    ))
    .limit(20);
  for (const e of due) {
    try {
      const o = await loadOrder(e.orderId);
      if (!o || o.status !== "paid") continue;
      const kind = e.kind as EmailKind;
      if (kind === "dispatch") {
        if (!["dispatched", "completed"].includes(o.fulfilment)) continue;
        await deliver(o, kind, (test) => dispatchNotice(o, { test }), false);
      } else {
        await deliver(o, kind, confirmationBuilders(o, kind === "owner_copy" ? await stripeAmountFor(o) : null)[kind], false);
      }
    } catch (err) {
      console.error(`Order ${e.orderId}: ${e.kind} email retry failed`, err);
    }
  }
  return due.length;
}

// "Send test email" in the admin: a sample confirmation for a made-up order, always
// to TEST_RECIPIENT with [TEST] in the subject, on every site including the live one.
// Reads and writes nothing in the database.
export async function sendSampleConfirmation() {
  const email = paidConfirmation(sampleOrder(), { test: true });
  assertSendAllowed(false, [TEST_RECIPIENT], email.subject); // treated as test mode even on the live site
  const id = await sendWithResend(`rogersmade-sample-${randomUUID()}`, TEST_RECIPIENT, email);
  return { to: TEST_RECIPIENT, subject: email.subject, resendId: id };
}

// "Send test dispatch email" in the admin: a sample dispatch notification (with a
// sample carrier and tracking number) for the same made-up order, always to
// TEST_RECIPIENT with [TEST] in the subject. Reads and writes nothing in the database.
export async function sendSampleDispatch() {
  const email = dispatchNotice(sampleDispatchOrder(), { test: true });
  assertSendAllowed(false, [TEST_RECIPIENT], email.subject); // treated as test mode even on the live site
  const id = await sendWithResend(`rogersmade-sample-dispatch-${randomUUID()}`, TEST_RECIPIENT, email);
  return { to: TEST_RECIPIENT, subject: email.subject, resendId: id };
}

// Email status per order, for the admin Orders tab
export async function emailStatus(orderIds: string[]) {
  const map = new Map<string, Record<string, { status: string; to: string; test: boolean; sentAt: Date | null; error: string }>>();
  if (!orderIds.length) return map;
  const rows = await db.select().from(orderEmails).where(inArray(orderEmails.orderId, orderIds));
  for (const r of rows) {
    if (!map.has(r.orderId)) map.set(r.orderId, {});
    map.get(r.orderId)![r.kind] = { status: r.status, to: r.recipient, test: r.test, sentAt: r.sentAt, error: r.error };
  }
  return map;
}
