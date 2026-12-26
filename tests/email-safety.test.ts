// Safety tests for order emails, run against the real server code with an
// in-process Postgres built from the real migrations (see tests/support).
// Resend is never called: fetch is replaced, and every email that *would* have been
// sent is recorded so the tests can check exactly who it was addressed to.
// Run with: npm test
import { after, afterEach, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { eq as sqlEq } from "drizzle-orm";
import { client, db } from "./support/test-db.ts";
import { orderEmails, orders, products } from "../db/schema.ts";
import { markPaid } from "../netlify/lib/orders.ts";
import { retryOrderEmails, sendDispatchEmail, sendPaidOrderEmails, sendSampleConfirmation, sendSampleDispatch } from "../netlify/lib/emails.ts";
import { OWNER_EMAIL, TEST_RECIPIENT, assertSendAllowed, isLiveDeploy } from "../netlify/lib/email-templates.ts";
import adminApi from "../netlify/functions/admin-api.mts";
import stripeWebhook from "../netlify/functions/stripe-webhook.mts";
import { createHmac } from "node:crypto";

const CUSTOMER = "real.customer@example.com";
const CUSTOMER_NAME = "Rita Customer";
const PRODUCT = "christmas-led-lamp";
const HOUR = 60 * 60 * 1000;

/* ---------- Environments ---------- */

const LIVE = { context: "production", published: true, id: "live-deploy" };
const NOT_LIVE: Record<string, unknown> = {
  "deploy preview": { context: "deploy-preview", published: false, id: "preview-deploy" },
  "branch deploy": { context: "branch-deploy", published: false, id: "branch-deploy" },
  "local development": { context: "dev", published: false, id: "" },
  "unpublished production deploy": { context: "production", published: false, id: "old-prod-deploy" },
  "production without a published flag": { context: "production", id: "odd-deploy" },
  "unknown context": {},
  "no Netlify context at all": null,
};
function runAs(deploy: unknown) {
  (globalThis as any).Netlify = deploy === null ? undefined : { context: { deploy, site: { url: "https://rogers-made-website.netlify.app" } } };
}

/* ---------- Resend stand-in ---------- */

type Sent = { to: string[]; subject: string; html: string; text: string; key: string; replyTo: string };
let sent: Sent[] = [];
let resendFails = false;
const stripeSessions = new Map<string, any>();
const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: any, init: any = {}) => {
  const url = String(input?.url || input);
  if (url === "https://api.resend.com/emails") {
    if (resendFails) return new Response(JSON.stringify({ name: "server_error", message: "down" }), { status: 500 });
    const body = JSON.parse(init.body);
    sent.push({ to: body.to, subject: body.subject, html: body.html, text: body.text, key: init.headers["Idempotency-Key"], replyTo: body.reply_to });
    return new Response(JSON.stringify({ id: `email_${sent.length}` }), { status: 200 });
  }
  // Read-only Stripe lookup used when an owner copy is retried
  const m = /^https:\/\/api\.stripe\.com\/v1\/checkout\/sessions\/([^/?]+)$/.exec(url);
  if (m && (init.method || "GET") === "GET") {
    const session = stripeSessions.get(decodeURIComponent(m[1]));
    return session ? new Response(JSON.stringify(session), { status: 200 }) : new Response(JSON.stringify({ error: { type: "invalid_request_error" } }), { status: 404 });
  }
  if (url.endsWith("/.netlify/identity/user")) {
    return new Response(JSON.stringify({ id: "admin-1", email: "owner@example.com", app_metadata: { roles: ["admin"] } }), { status: 200 });
  }
  throw new Error(`Unexpected network call in a test: ${url}`);
}) as typeof fetch;
process.env.RESEND_API_KEY = "re_test_not_a_real_key";

/* ---------- Database helpers ---------- */

const initialStock = await db.select({ id: products.id, stock: products.stock }).from(products);
const stockOf = async (id: string) => (await client.query<{ stock: number }>("select stock from products where id = $1", [id])).rows[0].stock;
const emailRows = async () => (await client.query("select * from order_emails order by id")).rows;
const snapshot = async () => JSON.stringify([
  (await client.query("select * from orders order by id")).rows,
  await emailRows(),
  (await client.query("select id, stock, updated_at from products order by id")).rows,
]);

let n = 0;
async function pendingOrder() {
  n++;
  const id = `RM-TEST-${String(n).padStart(4, "0")}`;
  await db.insert(orders).values({
    id, stripeSessionId: `cs_test_${n}`, status: "pending",
    items: [{ id: PRODUCT, name: "Christmas LED Lamp", qty: 1, unitPence: 2500 }],
    subtotalPence: 2500, deliveryPence: 495, totalPence: 2995,
    customerName: CUSTOMER_NAME, email: CUSTOMER, address: { line1: "1 Real Street", town: "Swindon", postcode: "SN1 1AA", country: "United Kingdom" },
  });
  return { id, session: { id: `cs_test_${n}`, metadata: { order_ref: id }, payment_intent: `pi_test_${n}`, amount_total: 2995, payment_status: "paid" } };
}
// A paid order that already existed before emails were added (no email rows at all)
async function existingPaidOrder(paidAgoMs: number) {
  const o = await pendingOrder();
  await db.update(orders).set({ status: "paid", paidAt: new Date(Date.now() - paidAgoMs) }).where(sqlEq(orders.id, o.id));
  return o;
}

beforeEach(() => { sent = []; resendFails = false; stripeSessions.clear(); delete process.env.ROGERS_ORDER_EMAIL; delete process.env.ROGERS_STRIPE_SECRET_KEY; });
afterEach(async () => {
  await client.exec("truncate order_emails, qr_codes, orders");
  for (const p of initialStock) await client.query("update products set stock = $1 where id = $2", [p.stock, p.id]);
});
after(() => { globalThis.fetch = realFetch; });

/* ---------- Which deploys count as live ---------- */

test("only the published production deploy counts as the live site", () => {
  assert.equal(isLiveDeploy(LIVE), true);
  for (const [name, deploy] of Object.entries(NOT_LIVE)) assert.equal(isLiveDeploy(deploy as any), false, name);
});

/* ---------- Preview / local: customers can never be emailed ---------- */

describe("outside the live site, every email goes only to the test inbox", () => {
  for (const [name, deploy] of Object.entries(NOT_LIVE)) {
    test(`${name}: a new paid order's emails are redirected and marked [TEST]`, async () => {
      runAs(deploy);
      process.env.ROGERS_ORDER_EMAIL = CUSTOMER; // even a setting pointing at a customer can't redirect test emails
      const o = await pendingOrder();
      assert.equal(await markPaid(o.session), true);

      assert.equal(sent.length, 2, "confirmation and owner copy");
      for (const e of sent) {
        assert.deepEqual(e.to, [TEST_RECIPIENT]);
        assert.match(e.subject, /^\[TEST\] /);
        // Links use the public domain even though this deploy reports a netlify.app address
        assert.ok(!/netlify\.app/.test(e.html + e.text), "no Netlify address in the email");
        assert.ok(e.html.includes('href="https://rogersmade.co.uk/shop"'));
        assert.match(e.html, /TEST EMAIL/);
        assert.match(e.text, /TEST EMAIL/);
      }
      const confirmation = sent.find((e) => e.subject.includes("is confirmed"))!;
      assert.ok(confirmation.html.includes(`Intended recipient on the live site: ${CUSTOMER_NAME} &lt;${CUSTOMER}&gt;`));
      assert.ok(confirmation.text.includes(`Intended recipient on the live site: ${CUSTOMER_NAME} <${CUSTOMER}>`));
      for (const r of await emailRows()) { assert.equal(r.recipient, TEST_RECIPIENT); assert.equal(r.test, true); }
    });
  }

  test("deploy preview: an order paid in this preview gets its dispatch email, redirected to the test inbox", async () => {
    runAs(NOT_LIVE["deploy preview"]);
    const o = await pendingOrder();
    assert.equal(await markPaid(o.session), true);
    sent = [];
    await db.update(orders).set({ fulfilment: "dispatched" }).where(sqlEq(orders.id, o.id));
    assert.equal(await sendDispatchEmail(o.id), "sent");
    assert.deepEqual(sent.map((e) => e.to), [[TEST_RECIPIENT]]);
    assert.match(sent[0].subject, /^\[TEST\] /);
    const row = (await emailRows()).find((r) => r.kind === "dispatch");
    assert.equal(row.test, true);
    assert.equal(row.recipient, TEST_RECIPIENT);
  });

  // Orders copied from the live database: never emailed from a non-live deploy
  for (const [name, deploy] of Object.entries(NOT_LIVE)) {
    test(`${name}: a copied paid order with no email history gets no dispatch email and nothing is recorded`, async () => {
      const o = await existingPaidOrder(5 * 24 * HOUR);
      await db.update(orders).set({ fulfilment: "dispatched" }).where(sqlEq(orders.id, o.id));
      runAs(deploy);
      const before = await snapshot();
      assert.equal(await sendDispatchEmail(o.id), "skipped");
      assert.equal(sent.length, 0);
      assert.equal(await snapshot(), before, "no email record created, nothing changed");
    });
  }

  for (const status of ["sent", "failed"]) {
    test(`deploy preview: a copied order whose confirmation was ${status} by the live site gets no dispatch email`, async () => {
      const o = await existingPaidOrder(2 * HOUR);
      await db.update(orders).set({ fulfilment: "dispatched" }).where(sqlEq(orders.id, o.id));
      // As if the live site had emailed (or tried to email) the customer, then the database was copied into a preview
      await db.insert(orderEmails).values({
        id: `${o.id}:confirmation`, orderId: o.id, kind: "confirmation", recipient: CUSTOMER, test: false, status, attempts: 1,
        updatedAt: new Date(Date.now() - HOUR), ...(status === "sent" ? { sentAt: new Date(Date.now() - HOUR) } : {}),
      });
      runAs(NOT_LIVE["deploy preview"]);
      const before = await snapshot();
      assert.equal(await sendDispatchEmail(o.id), "skipped");
      assert.equal(sent.length, 0);
      assert.equal(await snapshot(), before, "no dispatch record created");
    });
  }

  test("admin API: marking a copied order Dispatched in a preview saves the status but sends no email", async () => {
    const o = await existingPaidOrder(5 * 24 * HOUR);
    runAs(NOT_LIVE["deploy preview"]);
    const res = await adminApi(new Request(`https://preview.example/api/admin/orders/${o.id}`, {
      method: "PUT", headers: { Authorization: "Bearer test.token", "Content-Type": "application/json" },
      body: JSON.stringify({ fulfilment: "dispatched", tracking: { carrier: "Royal Mail", number: "AB123456789GB", url: "" } }),
    }), { deploy: (globalThis as any).Netlify.context.deploy } as any);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.dispatchEmail, "skipped");
    assert.equal(body.order.fulfilment, "dispatched");
    assert.equal(body.order.customerHidden, true);
    assert.equal(sent.length, 0);
    assert.deepEqual(await emailRows(), []);
    const [saved] = await db.select().from(orders).where(sqlEq(orders.id, o.id));
    assert.equal(saved.fulfilment, "dispatched");
    assert.equal(saved.trackingNumber, "AB123456789GB");
  });

  test("deploy preview: a failed live email copied from the production database is still redirected", async () => {
    const o = await existingPaidOrder(30 * 60 * 1000);
    await db.update(orders).set({ fulfilment: "dispatched" }).where(sqlEq(orders.id, o.id));
    // As if the live site had tried to email the customer and failed, then the database was copied into a preview
    await db.insert(orderEmails).values([
      { id: `${o.id}:confirmation`, orderId: o.id, kind: "confirmation", recipient: CUSTOMER, test: false, status: "failed", attempts: 1, updatedAt: new Date(Date.now() - HOUR) },
      { id: `${o.id}:dispatch`, orderId: o.id, kind: "dispatch", recipient: CUSTOMER, test: false, status: "failed", attempts: 1, updatedAt: new Date(Date.now() - HOUR) },
    ]);
    runAs(NOT_LIVE["deploy preview"]);
    await retryOrderEmails();
    assert.equal(sent.length, 2);
    for (const e of sent) { assert.deepEqual(e.to, [TEST_RECIPIENT]); assert.match(e.subject, /^\[TEST\] /); }
  });

  test("test sends never reuse the live site's Resend idempotency keys", async () => {
    runAs(NOT_LIVE["deploy preview"]);
    const o = await pendingOrder();
    await markPaid(o.session);
    for (const e of sent) assert.match(e.key, /^rogersmade-test-preview-deploy-/);
  });

  test("the final check before Resend refuses customer addresses and missing [TEST] in test mode", () => {
    assert.throws(() => assertSendAllowed(false, [CUSTOMER], "[TEST] Hello"), /Blocked/);
    assert.throws(() => assertSendAllowed(false, [TEST_RECIPIENT, CUSTOMER], "[TEST] Hello"), /Blocked/);
    assert.throws(() => assertSendAllowed(false, [TEST_RECIPIENT], "Hello"), /Blocked/);
    assert.doesNotThrow(() => assertSendAllowed(false, [TEST_RECIPIENT], "[TEST] Hello"));
  });
});

/* ---------- Live site behaviour (unchanged for new orders) ---------- */

describe("published live site", () => {
  test("a new paid order emails the customer and the owner once, and stock goes down once", async () => {
    runAs(LIVE);
    const before = await stockOf(PRODUCT);
    const o = await pendingOrder();
    assert.equal(await markPaid(o.session), true);
    assert.deepEqual(sent.map((e) => e.to[0]).sort(), [CUSTOMER, "rogersrestore43@outlook.com"].sort());
    for (const e of sent) assert.ok(!e.subject.startsWith("[TEST]"));
    assert.equal(await stockOf(PRODUCT), before - 1);

    // Stripe sends the same event again: no second payment, no stock change, no emails
    assert.equal(await markPaid(o.session), false);
    assert.equal(sent.length, 2);
    assert.equal(await stockOf(PRODUCT), before - 1);
  });

  test("a failed confirmation started at payment is retried, once, to the customer", async () => {
    runAs(LIVE);
    resendFails = true;
    const o = await pendingOrder();
    await markPaid(o.session);
    assert.equal(sent.length, 0);
    assert.deepEqual((await emailRows()).map((r) => r.status), ["failed", "failed"]);

    resendFails = false;
    await client.query("update order_emails set updated_at = now() - interval '5 minutes'");
    await retryOrderEmails();
    assert.deepEqual(sent.map((e) => e.to[0]).sort(), [CUSTOMER, "rogersrestore43@outlook.com"].sort());
    await client.query("update order_emails set updated_at = now() - interval '5 minutes'");
    await retryOrderEmails();
    assert.equal(sent.length, 2, "nothing is sent twice");
  });

  test("dispatch emails still go to the customer, including for orders paid before emails existed", async () => {
    const o = await existingPaidOrder(5 * 24 * HOUR);
    await db.update(orders).set({ fulfilment: "dispatched" }).where(sqlEq(orders.id, o.id));
    runAs(LIVE);
    assert.equal(await sendDispatchEmail(o.id), "sent");
    assert.deepEqual(sent.map((e) => e.to), [[CUSTOMER]]);
    assert.ok(!sent[0].subject.startsWith("[TEST]"));
    assert.match(sent[0].subject, /is on its way$/);
    const row = (await emailRows()).find((r) => r.kind === "dispatch");
    assert.equal(row.test, false);
    assert.equal(row.recipient, CUSTOMER);
    // Marking it dispatched again never sends a second email
    assert.equal(await sendDispatchEmail(o.id), "already");
    assert.equal(sent.length, 1);
  });

  test("admin API: marking an order Dispatched on the live site emails the customer", async () => {
    const o = await existingPaidOrder(2 * HOUR);
    runAs(LIVE);
    const res = await adminApi(new Request(`https://rogersmade.co.uk/api/admin/orders/${o.id}`, {
      method: "PUT", headers: { Authorization: "Bearer test.token", "Content-Type": "application/json" },
      body: JSON.stringify({ fulfilment: "dispatched" }),
    }), { deploy: LIVE } as any);
    assert.equal(res.status, 200);
    assert.equal((await res.json()).dispatchEmail, "sent");
    assert.deepEqual(sent.map((e) => e.to), [[CUSTOMER]]);
  });

  test("an email first tried in test mode is never re-sent to the customer by the live site", async () => {
    const o = await existingPaidOrder(10 * 60 * 1000);
    await db.insert(orderEmails).values({ id: `${o.id}:confirmation`, orderId: o.id, kind: "confirmation", recipient: TEST_RECIPIENT, test: true, status: "failed", attempts: 1, updatedAt: new Date(Date.now() - HOUR) });
    runAs(LIVE);
    await retryOrderEmails();
    assert.equal(sent.length, 0);
    assert.equal((await emailRows())[0].status, "skipped");
  });
});

/* ---------- Owner copy: fixed recipient, Stripe ID and amount check ---------- */

describe("owner copy on the published live site", () => {
  const ownerCopy = () => sent.find((e) => e.subject.includes("New paid order"))!;
  const customerCopy = () => sent.find((e) => e.subject.includes("is confirmed"))!;

  test("no environment variable can redirect the owner copy or the reply-to address", async () => {
    runAs(LIVE);
    process.env.ROGERS_ORDER_EMAIL = "someone.else@example.com";
    const o = await pendingOrder();
    await markPaid(o.session);
    assert.deepEqual(ownerCopy().to, [OWNER_EMAIL]);
    assert.deepEqual(customerCopy().to, [CUSTOMER]);
    for (const e of sent) assert.equal(e.replyTo, OWNER_EMAIL);
    assert.ok(!JSON.stringify(sent).includes("someone.else@example.com"));
  });

  test("includes the PaymentIntent ID with a Stripe link, and confirms the amount matches", async () => {
    runAs(LIVE);
    const o = await pendingOrder();
    await markPaid({ ...o.session, payment_intent: "pi_3LiveTestAbc123", currency: "gbp" });
    const e = ownerCopy();
    assert.ok(e.html.includes("pi_3LiveTestAbc123"));
    assert.ok(e.html.includes('href="https://dashboard.stripe.com/test/payments/pi_3LiveTestAbc123"'));
    assert.match(e.text, /Stripe confirmed: £29\.95 \(matches the order total\)/);
    assert.ok(!e.subject.includes("CHECK PAYMENT"));
    assert.ok(!/pi_3LiveTestAbc123|Stripe confirmed/.test(customerCopy().html + customerCopy().text), "customer email has no Stripe details");
  });

  test("a Stripe amount different from the order total puts a warning in the owner copy; payment handling is unchanged", async () => {
    runAs(LIVE);
    const before = await stockOf(PRODUCT);
    const o = await pendingOrder();
    assert.equal(await markPaid({ ...o.session, amount_total: 1999, currency: "gbp" }), true);
    const e = ownerCopy();
    assert.match(e.subject, /^CHECK PAYMENT: New paid order/);
    assert.match(e.html, /Payment amount mismatch:<\/strong> Stripe confirmed £19\.99, but the order total is £29\.95/);
    assert.ok(!/mismatch|CHECK PAYMENT/i.test(customerCopy().subject + customerCopy().html), "customer email is unaffected");
    const [row] = (await client.query("select status from orders where id = $1", [o.id])).rows;
    assert.equal(row.status, "paid");
    assert.equal(await stockOf(PRODUCT), before - 1);
  });

  test("a retried owner copy reads Stripe's amount back (read-only) and still flags a mismatch", async () => {
    runAs(LIVE);
    process.env.ROGERS_STRIPE_SECRET_KEY = "rk_test_not_a_real_key";
    resendFails = true;
    const o = await pendingOrder();
    await markPaid({ ...o.session, amount_total: 2995 });
    resendFails = false;
    stripeSessions.set(o.session.id, { id: o.session.id, amount_total: 2500, currency: "gbp" });
    await client.query("update order_emails set updated_at = now() - interval '5 minutes'");
    await retryOrderEmails();
    const e = ownerCopy();
    assert.deepEqual(e.to, [OWNER_EMAIL]);
    assert.match(e.subject, /^CHECK PAYMENT: /);
    assert.match(e.text, /Stripe confirmed £25\.00, but the order total is £29\.95/);
  });

  test("if Stripe can't be reached on a retry, the owner copy still sends and says the amount wasn't checked", async () => {
    runAs(LIVE);
    resendFails = true;
    const o = await pendingOrder();
    await markPaid(o.session);
    resendFails = false;
    await client.query("update order_emails set updated_at = now() - interval '5 minutes'");
    await retryOrderEmails();
    const e = ownerCopy();
    assert.deepEqual(e.to, [OWNER_EMAIL]);
    assert.match(e.text, /Stripe amount: not checked automatically/);
  });
});

/* ---------- Full path through the real Stripe webhook handler ---------- */

describe("signed Stripe webhook → payment confirmed → owner notification", () => {
  const SECRET = "whsec_test_only_not_the_real_secret";
  function signedEvent(session: any, secret = SECRET) {
    const raw = JSON.stringify({ id: "evt_test_1", type: "checkout.session.completed", livemode: false, data: { object: session } });
    const t = Math.floor(Date.now() / 1000);
    const sig = createHmac("sha256", secret).update(`${t}.${raw}`).digest("hex");
    return new Request("https://preview.example/api/stripe-webhook", { method: "POST", headers: { "stripe-signature": `t=${t},v1=${sig}` }, body: raw });
  }
  beforeEach(() => { process.env.ROGERS_STRIPE_WEBHOOK_SECRET = SECRET; process.env.ROGERS_STRIPE_SECRET_KEY = "rk_test_notarealkey"; });
  afterEach(() => { delete process.env.ROGERS_STRIPE_WEBHOOK_SECRET; });

  test("preview: a verified event marks the order paid once and sends the owner notification only to the owner inbox", async () => {
    runAs(NOT_LIVE["deploy preview"]);
    const before = await stockOf(PRODUCT);
    const o = await pendingOrder();
    const session = { ...o.session, payment_intent: "pi_3WebhookSim12345", currency: "gbp", livemode: false };
    const res = await stripeWebhook(signedEvent(session));
    assert.equal(res.status, 200);

    const [row] = (await client.query("select status, payment_intent_id from orders where id = $1", [o.id])).rows;
    assert.equal(row.status, "paid");
    assert.equal(row.payment_intent_id, "pi_3WebhookSim12345");
    assert.equal(await stockOf(PRODUCT), before - 1);

    assert.equal(sent.length, 2);
    for (const e of sent) { assert.deepEqual(e.to, [OWNER_EMAIL]); assert.match(e.subject, /^\[TEST\] /); assert.equal(e.replyTo, OWNER_EMAIL); }
    const owner = sent.find((e) => e.subject.includes("New paid order"))!;
    assert.equal(owner.subject, `[TEST] New paid order ${o.id} · £29.95 · ${CUSTOMER_NAME}`);
    assert.ok(owner.html.includes('href="https://dashboard.stripe.com/test/payments/pi_3WebhookSim12345"'));
    assert.match(owner.text, /Stripe payment ID: pi_3WebhookSim12345/);
    assert.match(owner.text, /Stripe confirmed: £29\.95 \(matches the order total\)/);
    assert.ok(!JSON.stringify(sent.map((e) => e.to)).includes(CUSTOMER));

    // Stripe sends the same event again: nothing changes and nothing is sent
    await stripeWebhook(signedEvent(session));
    assert.equal(sent.length, 2);
    assert.equal(await stockOf(PRODUCT), before - 1);
  });

  test("an event signed with the wrong secret is rejected: no payment, no stock change, no email", async () => {
    runAs(NOT_LIVE["deploy preview"]);
    const before = await stockOf(PRODUCT);
    const o = await pendingOrder();
    const res = await stripeWebhook(signedEvent(o.session, "whsec_wrong"));
    assert.equal(res.status, 400);
    assert.equal((await client.query("select status from orders where id = $1", [o.id])).rows[0].status, "pending");
    assert.equal(await stockOf(PRODUCT), before);
    assert.equal(sent.length, 0);
  });
});

describe("owner copy on a deploy preview", () => {
  test("goes only to the owner inbox with [TEST], with the Stripe ID and mismatch warning, even if a setting points elsewhere", async () => {
    runAs(NOT_LIVE["deploy preview"]);
    process.env.ROGERS_ORDER_EMAIL = CUSTOMER;
    const o = await pendingOrder();
    await markPaid({ ...o.session, payment_intent: "pi_3PreviewAbc123", amount_total: 1000, currency: "gbp" });
    const e = sent.find((x) => x.subject.includes("New paid order"))!;
    assert.deepEqual(e.to, [OWNER_EMAIL]);
    assert.match(e.subject, /^\[TEST\] CHECK PAYMENT: New paid order/);
    assert.ok(e.html.includes("pi_3PreviewAbc123"));
    for (const x of sent) { assert.deepEqual(x.to, [TEST_RECIPIENT]); assert.equal(x.replyTo, OWNER_EMAIL); }
  });
});

/* ---------- Existing paid orders are never emailed automatically ---------- */

describe("existing paid orders are never emailed automatically", () => {
  for (const [label, ago] of [["paid 3 days ago", 72 * HOUR], ["paid 2 hours ago", 2 * HOUR], ["paid 5 minutes ago", 5 * 60 * 1000]] as const) {
    test(`${label}, no email started: the retry job sends nothing and creates nothing`, async () => {
      runAs(LIVE);
      await existingPaidOrder(ago);
      assert.equal(await retryOrderEmails(), 0);
      assert.equal(sent.length, 0);
      assert.equal((await emailRows()).length, 0);
    });

    test(`${label}: a repeated Stripe payment event sends nothing and creates nothing`, async () => {
      runAs(LIVE);
      const before = await stockOf(PRODUCT);
      const o = await existingPaidOrder(ago);
      assert.equal(await markPaid(o.session), false);
      assert.equal(sent.length, 0);
      assert.equal((await emailRows()).length, 0);
      assert.equal(await stockOf(PRODUCT), before);
    });
  }

  test("a confirmation can't be started for an order paid more than an hour ago, even if asked directly", async () => {
    runAs(LIVE);
    const o = await existingPaidOrder(2 * HOUR);
    await sendPaidOrderEmails(o.id);
    assert.equal(sent.length, 0);
    assert.equal((await emailRows()).length, 0);
  });

  test("the retry job ignores old email rows and rows that are already sent", async () => {
    runAs(LIVE);
    const a = await existingPaidOrder(3 * 24 * HOUR);
    const b = await existingPaidOrder(30 * 60 * 1000);
    await db.insert(orderEmails).values([
      { id: `${a.id}:confirmation`, orderId: a.id, kind: "confirmation", recipient: CUSTOMER, status: "failed", attempts: 1, createdAt: new Date(Date.now() - 3 * 24 * HOUR), updatedAt: new Date(Date.now() - 3 * 24 * HOUR) },
      { id: `${b.id}:confirmation`, orderId: b.id, kind: "confirmation", recipient: CUSTOMER, status: "sent", attempts: 1, updatedAt: new Date(Date.now() - HOUR) },
    ]);
    assert.equal(await retryOrderEmails(), 0);
    assert.equal(sent.length, 0);
  });
});

/* ---------- "Send test email" ---------- */

describe("Send test email", () => {
  for (const [name, deploy] of [["deploy preview", NOT_LIVE["deploy preview"]], ["live site", LIVE]] as const) {
    test(`${name}: sends a [TEST] sample to the test inbox and changes nothing in the database`, async () => {
      runAs(deploy);
      const o = await existingPaidOrder(HOUR);
      await db.update(orders).set({ fulfilment: "processing" }).where(sqlEq(orders.id, o.id));
      const before = await snapshot();

      const r = await sendSampleConfirmation();
      assert.equal(r.to, TEST_RECIPIENT);
      assert.equal(sent.length, 1);
      assert.deepEqual(sent[0].to, [TEST_RECIPIENT]);
      assert.match(sent[0].subject, /^\[TEST\] /);
      assert.ok(sent[0].html.includes("sample.customer@example.com"));
      assert.ok(!sent[0].html.includes(CUSTOMER), "no real order's details are used");
      assert.equal(await snapshot(), before, "orders, payments, stock, statuses and email records unchanged");
    });
  }

  test("admin API: the button's endpoint and the Orders list report test mode on a preview", async () => {
    runAs(NOT_LIVE["deploy preview"]);
    await existingPaidOrder(HOUR);
    const before = await snapshot();
    const call = (method: string, path: string) =>
      adminApi(new Request(`https://preview.example/api/admin/${path}`, { method, headers: { Authorization: "Bearer test.token", "Content-Type": "application/json" }, body: method === "GET" ? undefined : "{}" }), { deploy: (globalThis as any).Netlify.context.deploy } as any);

    const list = await (await call("GET", "orders")).json();
    assert.equal(list.emailMode.live, false);
    assert.equal(list.emailMode.testRecipient, TEST_RECIPIENT);

    const res = await call("POST", "emails/test");
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.to, TEST_RECIPIENT);
    assert.deepEqual(sent.map((e) => e.to), [[TEST_RECIPIENT]]);
    assert.equal(await snapshot(), before);
  });

  for (const [name, deploy] of [["deploy preview", NOT_LIVE["deploy preview"]], ["live site", LIVE]] as const) {
    test(`${name}: Send test dispatch email sends a [TEST] sample dispatch with carrier and tracking number, changing nothing`, async () => {
      runAs(deploy);
      const o = await existingPaidOrder(HOUR);
      await db.update(orders).set({ fulfilment: "processing" }).where(sqlEq(orders.id, o.id));
      const before = await snapshot();
      const stockBefore = await stockOf(PRODUCT);

      const r = await sendSampleDispatch();
      assert.equal(r.to, TEST_RECIPIENT);
      assert.equal(sent.length, 1);
      const e = sent[0];
      assert.deepEqual(e.to, [TEST_RECIPIENT]);
      assert.equal(e.subject, "[TEST] Your Rogers Made order RM-SAMPLE-TEST is on its way");
      for (const part of [e.html, e.text]) {
        assert.ok(part.includes("Royal Mail"), "sample carrier");
        assert.ok(part.includes("SAMPLE123456789GB"), "sample tracking number");
        assert.ok(part.includes("TEST EMAIL"));
        assert.ok(part.includes("sample.customer@example.com"), "names the fictional intended customer");
        assert.ok(!part.includes(CUSTOMER) && !part.includes(o.id), "no real order's details are used");
      }
      assert.match(e.key, /^rogersmade-sample-dispatch-/);
      assert.equal(await snapshot(), before, "orders, payments, stock, statuses and email records unchanged");
      assert.equal(await stockOf(PRODUCT), stockBefore);
    });
  }

  test("admin API: Send test dispatch email endpoint sends only to the test inbox and changes nothing", async () => {
    runAs(NOT_LIVE["deploy preview"]);
    await existingPaidOrder(HOUR);
    const before = await snapshot();
    const res = await adminApi(new Request("https://preview.example/api/admin/emails/test-dispatch", { method: "POST", headers: { Authorization: "Bearer test.token", "Content-Type": "application/json" }, body: "{}" }), { deploy: (globalThis as any).Netlify.context.deploy } as any);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.ok, true);
    assert.equal(body.to, TEST_RECIPIENT);
    assert.match(body.subject, /^\[TEST\] .*is on its way$/);
    assert.equal(body.emailMode.live, false);
    assert.deepEqual(sent.map((e) => e.to), [[TEST_RECIPIENT]]);
    assert.equal(await snapshot(), before);
  });

  test("admin API: if Resend refuses the test dispatch email, the admin is told and nothing changes", async () => {
    runAs(NOT_LIVE["deploy preview"]);
    resendFails = true;
    const before = await snapshot();
    const res = await adminApi(new Request("https://preview.example/api/admin/emails/test-dispatch", { method: "POST", headers: { Authorization: "Bearer test.token", "Content-Type": "application/json" }, body: "{}" }), { deploy: (globalThis as any).Netlify.context.deploy } as any);
    assert.equal(res.status, 502);
    assert.match((await res.json()).error, /test dispatch email couldn't be sent/);
    assert.equal(await snapshot(), before);
  });

  test("admin API: the live site reports live mode, so the TEST MODE banner is hidden there only", async () => {
    runAs(LIVE);
    const res = await adminApi(new Request("https://rogers-made-website.netlify.app/api/admin/me", { headers: { Authorization: "Bearer test.token" } }), { deploy: LIVE } as any);
    assert.equal((await res.json()).emailMode.live, true);
  });
});
