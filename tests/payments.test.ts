// Live-payment safety: which Stripe keys may take payments where, and that checkout
// and the webhook refuse anything from the wrong mode. Runs the real checkout and
// webhook handlers against an in-memory database; Stripe is never called for real.
// Run with: npm test
import { afterEach, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { client } from "./support/test-db.ts";
import { keyMode, paymentMode } from "../netlify/lib/orders.ts";
import createCheckout from "../netlify/functions/create-checkout.mts";
import stripeWebhook from "../netlify/functions/stripe-webhook.mts";
import paymentModeApi from "../netlify/functions/payment-mode.mts";
import checkoutConfirm from "../netlify/functions/checkout-confirm.mts";

const LIVE = { context: "production", published: true, id: "live" };
const NOT_LIVE: Record<string, unknown> = {
  "deploy preview": { context: "deploy-preview", published: false, id: "pr" },
  "branch deploy": { context: "branch-deploy", published: false, id: "br" },
  "local development": { context: "dev", published: false },
  "unpublished production deploy": { context: "production", published: false, id: "old" },
  "no Netlify context": null,
};
const runAs = (deploy: unknown) => { (globalThis as any).Netlify = deploy === null ? undefined : { context: { deploy } }; };
const TEST_KEY = "rk_test_abc123", LIVE_KEY = "rk_live_abc123", SECRET = "whsec_testonly123";

// Stripe stand-in: records Checkout Session creation and returns a session in the key's mode
let stripeCalls: { key: string }[] = [];
let n = 0;
const sessions = new Map<string, any>(); // what Stripe would report for each session
let emails: { to: string[]; subject: string }[] = [];
globalThis.fetch = (async (input: any, init: any = {}) => {
  const url = String(input?.url || input);
  const get = /^https:\/\/api\.stripe\.com\/v1\/checkout\/sessions\/([^/?]+)$/.exec(url);
  if (get && (init.method || "GET") === "GET") {
    const found = sessions.get(decodeURIComponent(get[1]));
    return found ? new Response(JSON.stringify(found), { status: 200 }) : new Response("{}", { status: 404 });
  }
  if (url === "https://api.resend.com/emails") {
    const b = JSON.parse(init.body);
    emails.push({ to: b.to, subject: b.subject });
    return new Response(JSON.stringify({ id: "email_" + emails.length }), { status: 200 });
  }
  if (url === "https://api.stripe.com/v1/checkout/sessions" && init.method === "POST") {
    const key = String(init.headers.Authorization).replace("Bearer ", "");
    stripeCalls.push({ key });
    n++;
    return new Response(JSON.stringify({ id: `cs_${n}`, url: `https://checkout.stripe.com/c/pay/cs_${n}`, livemode: key.includes("_live_") }), { status: 200 });
  }
  throw new Error(`Unexpected network call in a test: ${url}`);
}) as typeof fetch;

const PRODUCT = "christmas-led-lamp";
const stock = async () => (await client.query<{ stock: number }>("select stock from products where id = $1", [PRODUCT])).rows[0].stock;
const orderCount = async () => Number((await client.query("select count(*) from orders")).rows[0].count);
const startCheckout = () => createCheckout(new Request("https://site.example/api/checkout", {
  method: "POST", headers: { "Content-Type": "application/json", Origin: "https://rogersmade.co.uk" }, // as sent by the checkout page
  body: JSON.stringify({ customer: { name: "Test Person", email: "test@example.com", line1: "1 Test Street", town: "Testville", postcode: "TE1 1ST" }, items: [{ id: PRODUCT, qty: 1 }] }),
}));
function signed(event: unknown) {
  const raw = JSON.stringify(event), t = Math.floor(Date.now() / 1000);
  return new Request("https://site.example/api/stripe-webhook", { method: "POST", headers: { "stripe-signature": `t=${t},v1=${createHmac("sha256", SECRET).update(`${t}.${raw}`).digest("hex")}` }, body: raw });
}

let initialStock = 0;
beforeEach(async () => { stripeCalls = []; emails = []; sessions.clear(); process.env.ROGERS_STRIPE_WEBHOOK_SECRET = SECRET; process.env.RESEND_API_KEY = "re_test_only"; initialStock = await stock(); });
afterEach(async () => {
  delete process.env.ROGERS_STRIPE_SECRET_KEY;
  await client.exec("truncate order_emails, qr_codes, orders");
  await client.query("update products set stock = $1 where id = $2", [initialStock, PRODUCT]);
});

test("Stripe keys are classified by mode; anything else is refused", () => {
  assert.equal(keyMode("rk_test_abc123"), "test");
  assert.equal(keyMode("sk_test_abc123"), "test");
  assert.equal(keyMode("rk_live_abc123"), "live");
  assert.equal(keyMode("sk_live_abc123"), "live");
  for (const k of ["", "pk_live_abc", "whsec_abc", "rk_live_", "rk_live_abc 123", "re_abc"]) assert.equal(keyMode(k), null, k);
});

describe("a live key only works on the published live site", () => {
  test("live site + live key → live payments", () => { runAs(LIVE); process.env.ROGERS_STRIPE_SECRET_KEY = LIVE_KEY; assert.equal(paymentMode(), "live"); });
  test("live site + test key → test payments", () => { runAs(LIVE); process.env.ROGERS_STRIPE_SECRET_KEY = TEST_KEY; assert.equal(paymentMode(), "test"); });
  for (const [name, deploy] of Object.entries(NOT_LIVE)) {
    test(`${name} + live key → payments refused; checkout never reaches Stripe and saves nothing`, async () => {
      runAs(deploy);
      process.env.ROGERS_STRIPE_SECRET_KEY = LIVE_KEY;
      assert.equal(paymentMode(), null);
      const res = await startCheckout();
      assert.equal(res.status, 503);
      assert.equal(stripeCalls.length, 0);
      assert.equal(await orderCount(), 0);
      assert.equal((await (await paymentModeApi()).json()).mode, "unavailable");
    });
    test(`${name} + test key → test payments work as before`, async () => {
      runAs(deploy);
      process.env.ROGERS_STRIPE_SECRET_KEY = TEST_KEY;
      const res = await startCheckout();
      assert.equal(res.status, 200);
      assert.deepEqual(stripeCalls.map((c) => c.key), [TEST_KEY]);
      const [o] = (await client.query("select status, livemode from orders")).rows;
      assert.deepEqual(o, { status: "pending", livemode: false });
      assert.equal(await stock(), initialStock, "stock is only reduced when payment is confirmed");
      assert.equal((await (await paymentModeApi()).json()).mode, "test");
    });
  }
});

describe("checkout and webhook on the live site with a live key", () => {
  test("checkout creates a live Stripe session; a verified live payment event marks it paid and reduces stock once", async () => {
    runAs(LIVE);
    process.env.ROGERS_STRIPE_SECRET_KEY = LIVE_KEY;
    const { ref } = await (await startCheckout()).json();
    const [o] = (await client.query("select status, livemode, stripe_session_id from orders where id = $1", [ref])).rows;
    assert.equal(o.livemode, true);
    const session = { id: o.stripe_session_id, metadata: { order_ref: ref }, payment_intent: "pi_live123456", amount_total: 2995, currency: "gbp", payment_status: "paid", livemode: true };
    const event = { id: "evt_1", type: "checkout.session.completed", livemode: true, data: { object: session } };
    assert.equal((await stripeWebhook(signed(event))).status, 200);
    assert.equal((await client.query("select status from orders where id = $1", [ref])).rows[0].status, "paid");
    assert.equal(await stock(), initialStock - 1);
    await stripeWebhook(signed(event)); // repeated by Stripe
    assert.equal(await stock(), initialStock - 1);
  });

  test("a test-mode event reaching the live-mode site is refused (503, so Stripe retries) and changes nothing", async () => {
    runAs(LIVE);
    process.env.ROGERS_STRIPE_SECRET_KEY = LIVE_KEY;
    const { ref } = await (await startCheckout()).json();
    const [o] = (await client.query("select stripe_session_id from orders where id = $1", [ref])).rows;
    const res = await stripeWebhook(signed({ id: "evt_2", type: "checkout.session.completed", livemode: false, data: { object: { id: o.stripe_session_id, metadata: { order_ref: ref }, payment_status: "paid", amount_total: 2995, livemode: false } } }));
    assert.equal(res.status, 503);
    assert.equal((await client.query("select status from orders where id = $1", [ref])).rows[0].status, "pending");
    assert.equal(await stock(), initialStock);
  });

  test("a live-mode event reaching a test-mode site is refused and changes nothing", async () => {
    runAs(NOT_LIVE["deploy preview"]);
    process.env.ROGERS_STRIPE_SECRET_KEY = TEST_KEY;
    const { ref } = await (await startCheckout()).json();
    const [o] = (await client.query("select stripe_session_id from orders where id = $1", [ref])).rows;
    const res = await stripeWebhook(signed({ id: "evt_3", type: "checkout.session.completed", livemode: true, data: { object: { id: o.stripe_session_id, metadata: { order_ref: ref }, payment_status: "paid", amount_total: 2995, livemode: true } } }));
    assert.equal(res.status, 503);
    assert.equal((await client.query("select status from orders where id = $1", [ref])).rows[0].status, "pending");
  });

  test("with no Stripe key, checkout is unavailable and the payment-mode endpoint says so", async () => {
    runAs(LIVE);
    assert.equal((await startCheckout()).status, 503);
    assert.equal((await (await paymentModeApi()).json()).mode, "unavailable");
  });
});

/* ---------- Returning from Stripe: the page asks the server to confirm with Stripe ---------- */

describe("payment confirmed when the customer returns from Stripe", () => {
  async function pendingCheckout() {
    const { ref } = await (await startCheckout()).json();
    const [o] = (await client.query("select stripe_session_id, cancel_token from orders where id = $1", [ref])).rows;
    return { ref, sessionId: o.stripe_session_id as string, token: o.cancel_token as string };
  }
  const confirm = (ref: string, token: string) => checkoutConfirm(new Request("https://site.example/api/checkout/confirm", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ref, token }) }));
  const paidSession = (id: string, ref: string, live = false) => ({ id, metadata: { order_ref: ref }, payment_intent: "pi_3Return123456", amount_total: 2995, currency: "gbp", payment_status: "paid", status: "complete", livemode: live });

  test("deploy preview: Stripe says paid → order paid, stock reduced once, both [TEST] emails sent only to the owner inbox", async () => {
    runAs(NOT_LIVE["deploy preview"]);
    process.env.ROGERS_STRIPE_SECRET_KEY = TEST_KEY;
    const c = await pendingCheckout();
    sessions.set(c.sessionId, paidSession(c.sessionId, c.ref));
    const res = await confirm(c.ref, c.token);
    assert.deepEqual(await res.json(), { ok: true, status: "paid" });
    assert.equal((await client.query("select status from orders where id = $1", [c.ref])).rows[0].status, "paid");
    assert.equal(await stock(), initialStock - 1);
    assert.equal(emails.length, 2);
    for (const e of emails) { assert.deepEqual(e.to, ["rogersrestore43@outlook.com"]); assert.match(e.subject, /^\[TEST\] /); }
    assert.ok(emails.some((e) => e.subject.includes("New paid order")), "owner notification");

    // Returning again (refresh), or Stripe's webhook arriving later, changes nothing and sends nothing
    assert.deepEqual(await (await confirm(c.ref, c.token)).json(), { ok: true, status: "paid" });
    const event = { id: "evt_r", type: "checkout.session.completed", livemode: false, data: { object: paidSession(c.sessionId, c.ref) } };
    assert.equal((await stripeWebhook(signed(event))).status, 200);
    assert.equal(await stock(), initialStock - 1);
    assert.equal(emails.length, 2);
  });

  test("live site: confirms a live payment and emails the real customer and the owner", async () => {
    runAs(LIVE);
    process.env.ROGERS_STRIPE_SECRET_KEY = LIVE_KEY;
    const c = await pendingCheckout();
    sessions.set(c.sessionId, paidSession(c.sessionId, c.ref, true));
    assert.equal((await (await confirm(c.ref, c.token)).json()).status, "paid");
    assert.deepEqual(emails.map((e) => e.to[0]).sort(), ["rogersrestore43@outlook.com", "test@example.com"]);
    for (const e of emails) assert.ok(!e.subject.startsWith("[TEST]"));
  });

  test("Stripe says not paid yet → order stays pending, nothing sent", async () => {
    runAs(NOT_LIVE["deploy preview"]);
    process.env.ROGERS_STRIPE_SECRET_KEY = TEST_KEY;
    const c = await pendingCheckout();
    sessions.set(c.sessionId, { ...paidSession(c.sessionId, c.ref), payment_status: "unpaid", status: "open" });
    assert.equal((await (await confirm(c.ref, c.token)).json()).status, "pending");
    assert.equal((await client.query("select status from orders where id = $1", [c.ref])).rows[0].status, "pending");
    assert.equal(await stock(), initialStock);
    assert.equal(emails.length, 0);
  });

  test("a wrong or missing private code is refused and nothing changes; the browser can't mark anything paid", async () => {
    runAs(NOT_LIVE["deploy preview"]);
    process.env.ROGERS_STRIPE_SECRET_KEY = TEST_KEY;
    const c = await pendingCheckout();
    sessions.set(c.sessionId, paidSession(c.sessionId, c.ref));
    assert.equal((await confirm(c.ref, "0".repeat(32))).status, 404);
    assert.equal((await confirm(c.ref, "")).status, 400);
    assert.equal((await confirm("RM-NOPE-0000", c.token)).status, 404);
    assert.equal((await client.query("select status from orders where id = $1", [c.ref])).rows[0].status, "pending");
    assert.equal(emails.length, 0);
  });

  test("a session from the other Stripe mode is never accepted", async () => {
    runAs(NOT_LIVE["deploy preview"]);
    process.env.ROGERS_STRIPE_SECRET_KEY = TEST_KEY;
    const c = await pendingCheckout();
    sessions.set(c.sessionId, paidSession(c.sessionId, c.ref, true)); // claims to be live
    assert.equal((await (await confirm(c.ref, c.token)).json()).status, "pending");
    assert.equal(emails.length, 0);
  });

  test("the Stripe return link carries the private code so the page can confirm", async () => {
    runAs(NOT_LIVE["deploy preview"]);
    process.env.ROGERS_STRIPE_SECRET_KEY = TEST_KEY;
    let form = "";
    const prev = globalThis.fetch;
    globalThis.fetch = (async (input: any, init: any = {}) => { if (String(input) === "https://api.stripe.com/v1/checkout/sessions") form = String(init.body); return prev(input, init); }) as typeof fetch;
    try { await startCheckout(); } finally { globalThis.fetch = prev; }
    const success = new URLSearchParams(form).get("success_url") || "";
    assert.match(success, /\/checkout\?paid=RM-[A-Z0-9-]+&t=[a-f0-9]{32}$/);
  });

  // The current Stripe API refuses payment_method_types with HTTP 400; payment methods
  // come from the Stripe Dashboard instead. Checked on the live site and a preview.
  for (const [where, deploy, key] of [["live site", LIVE, LIVE_KEY], ["deploy preview", NOT_LIVE["deploy preview"], TEST_KEY]] as const) {
    test(`${where}: the Checkout Session request never sends payment_method_types, and keeps its other fields`, async () => {
      runAs(deploy);
      process.env.ROGERS_STRIPE_SECRET_KEY = key;
      let form = "";
      const prev = globalThis.fetch;
      globalThis.fetch = (async (input: any, init: any = {}) => { if (String(input) === "https://api.stripe.com/v1/checkout/sessions") form = String(init.body); return prev(input, init); }) as typeof fetch;
      let res: Response;
      try { res = await startCheckout(); } finally { globalThis.fetch = prev; }
      assert.equal(res.status, 200);
      const sent = new URLSearchParams(form);
      assert.deepEqual([...sent.keys()].filter((k) => k.startsWith("payment_method_types")), []);
      assert.ok(!form.includes("payment_method_types"));
      // Unchanged: mode, order reference, customer, return links, prices from the database
      assert.equal(sent.get("mode"), "payment");
      assert.match(sent.get("client_reference_id") || "", /^RM-/);
      assert.equal(sent.get("metadata[order_ref]"), sent.get("client_reference_id"));
      assert.equal(sent.get("customer_email"), "test@example.com");
      assert.match(sent.get("cancel_url") || "", /\/checkout\?cancelled=1&ref=RM-[A-Z0-9-]+&t=[a-f0-9]{32}$/);
      assert.equal(sent.get("line_items[0][price_data][currency]"), "gbp");
      const [p] = (await client.query<{ price_pence: number }>("select price_pence from products where id = $1", [PRODUCT])).rows;
      assert.equal(sent.get("line_items[0][price_data][unit_amount]"), String(p.price_pence));
    });
  }
});
