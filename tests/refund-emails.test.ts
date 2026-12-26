// Refund emails: the customer's refund confirmation and the owner's refund notification,
// for full and partial Stripe refunds, run through the real signed webhook handler with
// an in-process Postgres built from the real migrations (see tests/support).
// Resend is never called: fetch is replaced and every email is recorded instead.
// Run with: npm test
import { after, afterEach, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { eq } from "drizzle-orm";
import { client, db } from "./support/test-db.ts";
import { orderEmails, orders, products } from "../db/schema.ts";
import { markPaid, recordRefund } from "../netlify/lib/orders.ts";
import { emailStatus, queueRefundEmails, retryOrderEmails } from "../netlify/lib/emails.ts";
import { OWNER_EMAIL, TEST_RECIPIENT, recipientFor, refundNotice, type EmailOrder } from "../netlify/lib/email-templates.ts";
import stripeWebhook from "../netlify/functions/stripe-webhook.mts";

const CUSTOMER = "real.customer@example.com";
const CUSTOMER_NAME = "Rita Customer";
const PHONE = "07123 456789";
const PRODUCT = "christmas-led-lamp";
const SECRET = "whsec_test_only_not_the_real_secret";
const LIVE = { context: "production", published: true, id: "live-deploy" };
const PREVIEW = { context: "deploy-preview", published: false, id: "preview-deploy" };
const runAs = (deploy: unknown) => { (globalThis as any).Netlify = { context: { deploy } }; };

/* ---------- Resend stand-in ---------- */

type Sent = { to: string[]; subject: string; html: string; text: string; key: string; replyTo: string };
let sent: Sent[] = [];
let resendFails = false;
const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: any, init: any = {}) => {
  const url = String(input?.url || input);
  if (url === "https://api.resend.com/emails") {
    if (resendFails) return new Response(JSON.stringify({ name: "server_error", message: "down" }), { status: 500 });
    const body = JSON.parse(init.body);
    sent.push({ to: body.to, subject: body.subject, html: body.html, text: body.text, key: init.headers["Idempotency-Key"], replyTo: body.reply_to });
    return new Response(JSON.stringify({ id: `email_${sent.length}` }), { status: 200 });
  }
  // Owner copy of the payment confirmation reads Stripe's amount back if not given
  if (url.startsWith("https://api.stripe.com/")) return new Response(JSON.stringify({ error: { type: "invalid_request_error" } }), { status: 404 });
  throw new Error(`Unexpected network call in a test: ${url}`);
}) as typeof fetch;
process.env.RESEND_API_KEY = "re_test_not_a_real_key";

/* ---------- Helpers ---------- */

const initialStock = await db.select({ id: products.id, stock: products.stock }).from(products);
const stockOf = async (id: string) => (await client.query<{ stock: number }>("select stock from products where id = $1", [id])).rows[0].stock;
const orderRow = async (id: string) => (await db.select().from(orders).where(eq(orders.id, id)))[0];
const refundRows = async () => (await client.query("select * from order_emails where kind in ('refund', 'refund_owner') order by id")).rows;

let n = 0;
// A £29.95 order (£25.00 lamp + £4.95 delivery) paid through markPaid, as at checkout.
// Its payment emails are sent and then cleared, so each test sees only refund emails.
async function paidOrder() {
  n++;
  const id = `RM-REFUND-${String(n).padStart(4, "0")}`;
  const pi = `pi_3RefundTest${String(n).padStart(4, "0")}`;
  await db.insert(orders).values({
    id, stripeSessionId: `cs_test_r${n}`, status: "pending",
    items: [{ id: PRODUCT, name: "Christmas LED Lamp", qty: 1, unitPence: 2500, note: "For Gran" }],
    subtotalPence: 2500, deliveryPence: 495, totalPence: 2995,
    customerName: CUSTOMER_NAME, email: CUSTOMER, phone: PHONE, notes: "Private delivery note",
    address: { line1: "1 Real Street", town: "Swindon", postcode: "SN1 1AA", country: "United Kingdom" },
  });
  assert.equal(await markPaid({ id: `cs_test_r${n}`, metadata: { order_ref: id }, payment_intent: pi, amount_total: 2995, currency: "gbp", payment_status: "paid" }), true);
  sent = [];
  return { id, pi };
}

// A Stripe charge as sent in charge.refunded: amount_refunded is the running total
const charge = (o: { id: string; pi: string }, amountRefunded: number, full = amountRefunded >= 2995) =>
  ({ id: `ch_${o.pi}`, object: "charge", payment_intent: o.pi, metadata: { order_ref: o.id }, amount: 2995, amount_refunded: amountRefunded, refunded: full, livemode: false });

function signedRefund(chargeObj: any) {
  const raw = JSON.stringify({ id: `evt_${Math.random().toString(36).slice(2)}`, type: "charge.refunded", livemode: false, data: { object: chargeObj } });
  const t = Math.floor(Date.now() / 1000);
  const sig = createHmac("sha256", SECRET).update(`${t}.${raw}`).digest("hex");
  return new Request("https://rogersmade.co.uk/api/stripe-webhook", { method: "POST", headers: { "stripe-signature": `t=${t},v1=${sig}` }, body: raw });
}
async function refundWebhook(chargeObj: any) {
  const res = await stripeWebhook(signedRefund(chargeObj));
  assert.equal(res.status, 200);
}

beforeEach(() => {
  sent = []; resendFails = false;
  process.env.ROGERS_STRIPE_WEBHOOK_SECRET = SECRET;
  process.env.ROGERS_STRIPE_SECRET_KEY = "rk_test_notarealkey";
});
afterEach(async () => {
  await client.exec("truncate order_emails, qr_codes, orders");
  for (const p of initialStock) await client.query("update products set stock = $1 where id = $2", [p.stock, p.id]);
  delete process.env.ROGERS_STRIPE_WEBHOOK_SECRET;
  delete process.env.ROGERS_STRIPE_SECRET_KEY;
});
after(() => { globalThis.fetch = realFetch; });

/* ---------- Live site ---------- */

describe("published live site", () => {
  test("a full refund emails the customer and the owner once, however often Stripe repeats the event", async () => {
    runAs(LIVE);
    const o = await paidOrder();
    const stock = await stockOf(PRODUCT);

    await refundWebhook(charge(o, 2995));
    const row = await orderRow(o.id);
    assert.equal(row.status, "refunded");
    assert.equal(row.refundedPence, 2995);
    assert.equal(sent.length, 2);

    const customer = sent.find((e) => e.to[0] === CUSTOMER)!;
    const owner = sent.find((e) => e.to[0] === OWNER_EMAIL)!;
    assert.ok(customer && owner, "one to the customer, one to the owner");
    for (const e of sent) { assert.equal(e.to.length, 1); assert.equal(e.replyTo, OWNER_EMAIL); assert.ok(!e.subject.startsWith("[TEST]")); }

    assert.equal(customer.subject, `Your Rogers Made order ${o.id} has been refunded`);
    for (const body of [customer.html, customer.text]) {
      assert.ok(body.includes(o.id));
      assert.match(body, /Full refund/);
      assert.match(body, /£29\.95/);
      assert.match(body, /Christmas LED Lamp/);
      assert.match(body, /5(&ndash;|-)10 working days/);
      assert.match(body, /depending on your bank or payment provider/);
    }
    assert.ok(customer.html.includes("rogers-made-logo"), "Rogers Made branding");
    // Nothing private or owner-only in the customer's email
    for (const secret of [o.pi, PHONE, "dashboard.stripe.com", "Private delivery note", "/admin/", "Stock isn"]) {
      assert.ok(!(customer.html + customer.text + customer.subject).includes(secret), `customer email must not include ${secret}`);
    }

    assert.equal(owner.subject, `Full refund £29.95 · order ${o.id} · ${CUSTOMER_NAME}`);
    for (const body of [owner.html, owner.text]) {
      assert.ok(body.includes(o.id));
      assert.ok(body.includes(CUSTOMER_NAME));
      assert.ok(body.includes(CUSTOMER));
      assert.ok(body.includes(PHONE));
      assert.ok(body.includes(o.pi));
    }
    assert.match(owner.text, /Total refunded so far: £29\.95 of £29\.95/);
    assert.match(owner.html, /Total refunded so far<\/td><td[^>]*>£29\.95 of £29\.95/);
    assert.ok(owner.html.includes(`https://dashboard.stripe.com/test/payments/${o.pi}`));

    // Stripe delivers the same event twice more: nothing new is recorded or sent
    await refundWebhook(charge(o, 2995));
    await refundWebhook(charge(o, 2995));
    assert.equal(sent.length, 2);
    assert.equal((await refundRows()).length, 2);
    assert.equal(await stockOf(PRODUCT), stock, "refunds never change stock");
  });

  test("each partial refund gets its own pair of emails, with the running total", async () => {
    runAs(LIVE);
    const o = await paidOrder();

    await refundWebhook(charge(o, 1000));
    let row = await orderRow(o.id);
    assert.equal(row.status, "paid", "a partial refund leaves the order paid");
    assert.equal(row.refundedPence, 1000);
    assert.equal(sent.length, 2);
    const first = sent.find((e) => e.to[0] === CUSTOMER)!;
    assert.equal(first.subject, `Partial refund for your Rogers Made order ${o.id}`);
    assert.match(first.text, /Refund: Partial refund/);
    assert.match(first.text, /Amount refunded: £10\.00/);
    assert.match(first.text, /Total refunded so far: £10\.00 of £29\.95/);
    const firstOwner = sent.find((e) => e.to[0] === OWNER_EMAIL)!;
    assert.equal(firstOwner.subject, `Partial refund £10.00 · order ${o.id} · ${CUSTOMER_NAME}`);
    assert.match(firstOwner.text, /This refund: £10\.00/);
    assert.match(firstOwner.text, /Total refunded so far: £10\.00 of £29\.95/);

    // Repeat of the first partial refund: nothing
    await refundWebhook(charge(o, 1000));
    assert.equal(sent.length, 2);

    // Second partial refund of £5.00
    await refundWebhook(charge(o, 1500));
    assert.equal(sent.length, 4);
    const second = sent.slice(2).find((e) => e.to[0] === CUSTOMER)!;
    assert.match(second.text, /Amount refunded: £5\.00/);
    assert.match(second.text, /Total refunded so far: £15\.00 of £29\.95/);
    const secondOwner = sent.slice(2).find((e) => e.to[0] === OWNER_EMAIL)!;
    assert.match(secondOwner.text, /This refund: £5\.00/);
    assert.match(secondOwner.text, /Total refunded so far: £15\.00 of £29\.95/);

    // The rest, which makes it a full refund
    await refundWebhook(charge(o, 2995));
    assert.equal(sent.length, 6);
    row = await orderRow(o.id);
    assert.equal(row.status, "refunded");
    assert.equal(row.refundedPence, 2995);
    const last = sent.slice(4).find((e) => e.to[0] === CUSTOMER)!;
    assert.equal(last.subject, `Your Rogers Made order ${o.id} has been refunded`);
    assert.match(last.text, /Refund: Full refund/);
    assert.match(last.text, /Amount refunded: £14\.95/);
    assert.match(last.text, /Total refunded so far: £29\.95 of £29\.95/);

    // Every email used its own Resend idempotency key
    assert.equal(new Set(sent.map((e) => e.key)).size, 6);
    assert.equal((await refundRows()).length, 6);
  });

  test("an older event arriving late (out of order) sends nothing and doesn't lower the total", async () => {
    runAs(LIVE);
    const o = await paidOrder();
    await refundWebhook(charge(o, 1500)); // Stripe's later event arrives first
    assert.equal(sent.length, 2);
    await refundWebhook(charge(o, 500)); // then the earlier one
    assert.equal(sent.length, 2);
    assert.equal((await orderRow(o.id)).refundedPence, 1500);
  });

  test("two deliveries of the same event at the same moment send one pair of emails", async () => {
    runAs(LIVE);
    const o = await paidOrder();
    await Promise.all([refundWebhook(charge(o, 2995)), refundWebhook(charge(o, 2995)), recordRefund(charge(o, 2995))]);
    assert.equal(sent.length, 2);
    assert.deepEqual(sent.map((e) => e.to[0]).sort(), [CUSTOMER, OWNER_EMAIL].sort());
  });

  test("a refund email that fails is retried by the retry job, once, and the refund is still recorded", async () => {
    runAs(LIVE);
    const o = await paidOrder();
    resendFails = true;
    await refundWebhook(charge(o, 2995));
    assert.equal((await orderRow(o.id)).status, "refunded", "an email problem never affects the refund");
    assert.equal(sent.length, 0);
    assert.deepEqual((await refundRows()).map((r) => r.status), ["failed", "failed"]);

    resendFails = false;
    await client.query("update order_emails set updated_at = now() - interval '2 minutes'");
    await retryOrderEmails();
    assert.equal(sent.length, 2);
    assert.deepEqual(sent.map((e) => e.to[0]).sort(), [CUSTOMER, OWNER_EMAIL].sort());
    assert.ok(sent.every((e) => e.key.startsWith(`rogersmade-${o.id}:refund`)), "same idempotency key as the first attempt");

    await client.query("update order_emails set updated_at = now() - interval '2 minutes'");
    await retryOrderEmails();
    assert.equal(sent.length, 2, "never sent twice");
  });

  test("refund emails queued but never attempted (e.g. interrupted) are sent by the retry job", async () => {
    runAs(LIVE);
    const o = await paidOrder();
    await db.transaction((tx) => queueRefundEmails(tx, o.id, { amountPence: 2995, totalRefundedPence: 2995, full: true, refundedAt: new Date().toISOString() }));
    assert.equal(sent.length, 0);
    await client.query("update order_emails set updated_at = now() - interval '2 minutes'");
    await retryOrderEmails();
    assert.equal(sent.length, 2);
  });

  test("a refund for an unknown payment returns 200, records nothing and sends nothing", async () => {
    runAs(LIVE);
    await refundWebhook(charge({ id: "RM-NOT-REAL", pi: "pi_3NotARealPayment" }, 2995));
    assert.equal(sent.length, 0);
    assert.deepEqual(await refundRows(), []);
  });

  test("the admin Orders data lists each refund email with its amount", async () => {
    runAs(LIVE);
    const o = await paidOrder();
    await refundWebhook(charge(o, 1000));
    await refundWebhook(charge(o, 2995));
    const emails = (await emailStatus([o.id])).get(o.id)!;
    assert.deepEqual(emails["refund:1000"].refund, { amount: 10, total: 10, full: false });
    assert.deepEqual(emails["refund_owner:2995"].refund, { amount: 19.95, total: 29.95, full: true });
    assert.equal(emails["refund:2995"].status, "sent");
    assert.equal(emails["refund:2995"].kind, "refund");
    assert.equal(emails.confirmation.status, "sent", "payment emails are still listed as before");
  });
});

/* ---------- Previews ---------- */

describe("deploy preview", () => {
  test("an order paid on this preview: both refund emails go only to the test inbox with [TEST]", async () => {
    runAs(PREVIEW);
    const o = await paidOrder();
    await refundWebhook(charge(o, 1000));
    assert.equal(sent.length, 2);
    for (const e of sent) { assert.deepEqual(e.to, [TEST_RECIPIENT]); assert.match(e.subject, /^\[TEST\] /); assert.match(e.html, /TEST EMAIL/); }
    assert.ok(!JSON.stringify(sent.map((e) => e.to)).includes(CUSTOMER));
  });

  for (const history of ["no email history", "a confirmation sent by the live site"]) {
    test(`an order copied from the live site (${history}): the refund is recorded but nobody is emailed`, async () => {
      runAs(LIVE);
      const o = await paidOrder();
      if (history === "no email history") await db.delete(orderEmails);
      runAs(PREVIEW);
      await refundWebhook(charge(o, 2995));
      assert.equal((await orderRow(o.id)).status, "refunded");
      assert.equal(sent.length, 0);
      assert.deepEqual(await refundRows(), []);
    });
  }
});

/* ---------- Recipients and content ---------- */

test("the owner refund notification can only ever go to the Rogers Made inbox", () => {
  assert.deepEqual(recipientFor("refund_owner", true, CUSTOMER), { to: OWNER_EMAIL, test: false });
  assert.deepEqual(recipientFor("refund", true, CUSTOMER), { to: CUSTOMER, test: false });
  assert.deepEqual(recipientFor("refund_owner", false, CUSTOMER), { to: TEST_RECIPIENT, test: true });
  assert.deepEqual(recipientFor("refund", false, CUSTOMER), { to: TEST_RECIPIENT, test: true });
});

test("refund emails escape customer input", () => {
  const o: EmailOrder = {
    id: "RM-261206-ESC001", customerName: "Jane <b>Smith</b>", email: "jane@example.com", phone: "", address: {}, notes: "",
    items: [{ name: "Oak <script>", qty: 1, unitPence: 1350 }], subtotalPence: 1350, deliveryPence: 0, totalPence: 1350,
    paidAt: new Date(), stockConflict: false, trackingCarrier: "", trackingNumber: "", trackingUrl: "",
  };
  for (const forOwner of [false, true]) {
    const e = refundNotice(o, { amountPence: 1350, totalRefundedPence: 1350, full: true, refundedAt: new Date() }, { forOwner });
    assert.ok(!e.html.includes("<b>Smith</b>") && !e.html.includes("<script>"));
    assert.match(e.html, /£13\.50/);
  }
});
