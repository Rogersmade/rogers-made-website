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
globalThis.fetch = (async (input: any, init: any = {}) => {
  const url = String(input?.url || input);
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
  method: "POST", headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ customer: { name: "Test Person", email: "test@example.com", line1: "1 Test Street", town: "Testville", postcode: "TE1 1ST" }, items: [{ id: PRODUCT, qty: 1 }] }),
}));
function signed(event: unknown) {
  const raw = JSON.stringify(event), t = Math.floor(Date.now() / 1000);
  return new Request("https://site.example/api/stripe-webhook", { method: "POST", headers: { "stripe-signature": `t=${t},v1=${createHmac("sha256", SECRET).update(`${t}.${raw}`).digest("hex")}` }, body: raw });
}

let initialStock = 0;
beforeEach(async () => { stripeCalls = []; process.env.ROGERS_STRIPE_WEBHOOK_SECRET = SECRET; initialStock = await stock(); });
afterEach(async () => {
  delete process.env.ROGERS_STRIPE_SECRET_KEY;
  await client.exec("truncate order_emails, orders");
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
