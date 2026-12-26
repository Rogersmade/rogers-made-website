// Checkout abuse protection (security finding H1): Netlify rate limit, request checks,
// replacing your own earlier checkout, per-email reservation limits, and the scheduled
// stale-reservation check. Runs the real handlers against an in-memory database;
// Stripe and Resend are stand-ins, so nothing is ever charged or emailed for real.
// Run with: npm test
import { afterEach, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { client } from "./support/test-db.ts";
import createCheckout, { config as checkoutConfig } from "../netlify/functions/create-checkout.mts";
import checkoutConfirm from "../netlify/functions/checkout-confirm.mts";
import checkoutCancel from "../netlify/functions/checkout-cancel.mts";
import staleJob, { config as staleConfig } from "../netlify/functions/release-stale-reservations.mts";

const LIVE = { context: "production", published: true, id: "live" };
const PREVIEW = { context: "deploy-preview", published: false, id: "pr" };
const runAs = (deploy: unknown) => { (globalThis as any).Netlify = { context: { deploy } }; };
const TEST_KEY = "rk_test_abc123", LIVE_KEY = "rk_live_abc123";
const SITE = "https://rogersmade.co.uk";

/* ---------- Stripe / Resend stand-in ---------- */
type Call = { method: string; path: string };
let calls: Call[] = [];
let n = 0;
let stripeDown = false; // simulate Stripe being unreachable for session lookups/expiry
const sessions = new Map<string, any>();
let emails = 0;
const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
globalThis.fetch = (async (input: any, init: any = {}) => {
  const url = String(input?.url || input);
  const method = init.method || "GET";
  if (url === "https://api.resend.com/emails") { emails++; return reply({ id: "email_" + emails }); }
  if (!url.startsWith("https://api.stripe.com/v1/")) throw new Error(`Unexpected network call in a test: ${url}`);
  const path = url.slice("https://api.stripe.com/v1/".length);
  calls.push({ method, path });
  const live = String(init.headers?.Authorization).includes("_live_");
  if (path === "checkout/sessions" && method === "POST") {
    const form = new URLSearchParams(String(init.body));
    const s = { id: `cs_${++n}`, url: `https://checkout.stripe.com/c/pay/cs_${n}`, status: "open", payment_status: "unpaid", livemode: live,
      client_reference_id: form.get("client_reference_id"), metadata: { order_ref: form.get("metadata[order_ref]") }, created: Math.floor(Date.now() / 1000) };
    sessions.set(s.id, s);
    return reply(s);
  }
  if (stripeDown) return reply({ error: { type: "api_error", message: "down" } }, 500);
  const expire = /^checkout\/sessions\/([^/?]+)\/expire$/.exec(path);
  if (expire && method === "POST") {
    const s = sessions.get(decodeURIComponent(expire[1]));
    if (!s) return reply({ error: { type: "invalid_request_error" } }, 404);
    if (s.status !== "open") return reply({ error: { type: "invalid_request_error", message: "not open" } }, 400);
    s.status = "expired";
    return reply(s);
  }
  const get = /^checkout\/sessions\/([^/?]+)$/.exec(path);
  if (get && method === "GET") {
    const s = sessions.get(decodeURIComponent(get[1]));
    return s ? reply(s) : reply({ error: { type: "invalid_request_error" } }, 404);
  }
  if (path.startsWith("checkout/sessions?") && method === "GET") return reply({ data: [...sessions.values()], has_more: false });
  throw new Error(`Unexpected Stripe call in a test: ${method} ${path}`);
}) as typeof fetch;
const created = () => calls.filter((c) => c.method === "POST" && c.path === "checkout/sessions").length;
const paySession = (id: string) => Object.assign(sessions.get(id), { status: "complete", payment_status: "paid", payment_intent: "pi_paid123456", amount_total: 0, currency: "gbp" });

/* ---------- Helpers ---------- */
const LAMP = "christmas-led-lamp", SIDEBOARD = "nathan-sideboard", KEYRING = "personalised-oak-keyring", SIGN = "personalised-oak-name-sign";
const stockOf = async (id: string) => (await client.query<{ stock: number }>("select stock from products where id = $1", [id])).rows[0].stock;
const order = async (ref: string) => (await client.query("select status, stripe_session_id, cancel_token, stock_conflict from orders where id = $1", [ref])).rows[0] as any;
const orderCount = async () => Number((await client.query("select count(*) from orders")).rows[0].count);

type Opts = { email?: string; items?: string[]; previous?: unknown; headers?: Record<string, string>; botField?: string; body?: string };
function checkout(o: Opts = {}) {
  const headers: Record<string, string> = { "Content-Type": "application/json", Origin: SITE, ...o.headers };
  for (const [k, v] of Object.entries(headers)) if (v === "") delete headers[k];
  return createCheckout(new Request(`${SITE}/api/checkout`, {
    method: "POST", headers,
    body: o.body ?? JSON.stringify({
      customer: { name: "Test Person", email: o.email ?? "test@example.com", line1: "1 Test Street", town: "Testville", postcode: "TE1 1ST" },
      items: (o.items ?? [LAMP]).map((id) => ({ id, qty: 1 })),
      ...(o.previous ? { previous: o.previous } : {}),
      ...(o.botField ? { botField: o.botField } : {}),
    }),
  }));
}
async function started(o: Opts = {}) {
  const res = await checkout(o);
  assert.equal(res.status, 200, JSON.stringify(await res.clone().json()));
  const data = await res.json();
  const row = await order(data.ref);
  assert.equal(data.token, row.cancel_token, "the browser gets the private code to replace this checkout later");
  return { ref: data.ref as string, token: data.token as string, sessionId: row.stripe_session_id as string };
}
const post = (fn: (r: Request) => Promise<Response>, path: string, body: unknown) =>
  fn(new Request(`${SITE}${path}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }));

const STOCK = { [LAMP]: 6, [SIDEBOARD]: 1, [KEYRING]: 20, [SIGN]: 10 };
beforeEach(async () => {
  calls = []; n = 0; stripeDown = false; sessions.clear(); emails = 0;
  process.env.RESEND_API_KEY = "re_test_only";
  process.env.ROGERS_STRIPE_SECRET_KEY = TEST_KEY;
  runAs(PREVIEW);
  for (const [id, s] of Object.entries(STOCK)) await client.query("update products set stock = $1 where id = $2", [s, id]);
});
afterEach(async () => {
  delete process.env.ROGERS_STRIPE_SECRET_KEY;
  await client.exec("truncate order_emails, qr_codes, orders");
});

/* ---------- 1. Netlify rate limit ---------- */

describe("Netlify rate limit on /api/checkout", () => {
  test("uses Netlify's supported code-based syntax: 8 requests per 60 seconds per visitor, blocked with HTTP 429", () => {
    assert.equal(checkoutConfig.path, "/api/checkout", "rate limits need the function's path in its config");
    assert.deepEqual(checkoutConfig.rateLimit, { windowLimit: 8, windowSize: 60, aggregateBy: ["ip", "domain"] });
    const rl = checkoutConfig.rateLimit!;
    assert.ok(Number.isInteger(rl.windowLimit) && rl.windowLimit > 0);
    assert.ok(rl.windowSize! > 0 && rl.windowSize! <= 180, "Netlify's maximum window is 180 seconds");
    assert.equal(rl.action, undefined, "default action blocks with HTTP 429 (rather than rewriting)");
    // Per-visitor ["ip","domain"] is available on every plan; ["domain"] alone needs Enterprise
    assert.ok((rl.aggregateBy as string[]).includes("ip"));
  });

  test("the checkout page turns Netlify's 429 (which has no message) into a friendly 'please wait' message", () => {
    const js = readFileSync(new URL("../assets/js/main.js", import.meta.url), "utf8");
    assert.match(js, /res\.status === 429 && !data\.error/);
    assert.match(js, /Please wait a minute, then try again\. Your basket is saved\./);
  });

  test("the per-email reservation limit also answers 429, with its own explanation", async () => {
    await started({ items: [LAMP] });
    await started({ items: [KEYRING] });
    const res = await checkout({ items: [SIGN] });
    assert.equal(res.status, 429);
    assert.match((await res.json()).error, /already have 2 checkouts waiting for payment/);
  });
});

/* ---------- 2. Request checks before any database or Stripe work ---------- */

describe("early request checks", () => {
  async function refusedBeforeAnyWork(res: Response, status: number) {
    assert.equal(res.status, status);
    assert.equal(calls.length, 0, "Stripe never called");
    assert.equal(await orderCount(), 0, "nothing saved");
  }

  test("a request from another website, or with no Origin, is refused", async () => {
    await refusedBeforeAnyWork(await checkout({ headers: { Origin: "https://evil.example" } }), 403);
    await refusedBeforeAnyWork(await checkout({ headers: { Origin: "https://rogersmade.co.uk.evil.example" } }), 403);
    await refusedBeforeAnyWork(await checkout({ headers: { Origin: "https://evil--rogers-made-website.netlify.app.evil.example" } }), 403);
    await refusedBeforeAnyWork(await checkout({ headers: { Origin: "http://rogersmade.co.uk" } }), 403);
    await refusedBeforeAnyWork(await checkout({ headers: { Origin: "null" } }), 403);
    await refusedBeforeAnyWork(await checkout({ headers: { Origin: "" } }), 403);
    await refusedBeforeAnyWork(await checkout({ headers: { "Sec-Fetch-Site": "cross-site" } }), 403);
  });

  test("local development origins work on previews but never on the live site", async () => {
    runAs(LIVE);
    await refusedBeforeAnyWork(await checkout({ headers: { Origin: "http://localhost:8889" } }), 403);
    runAs(PREVIEW);
    assert.equal((await checkout({ headers: { Origin: "http://localhost:8889" } })).status, 200);
  });

  test("the live site and this project's deploy previews and branch deploys are allowed", async () => {
    let i = 0;
    for (const origin of [SITE, "https://www.rogersmade.co.uk", "https://deploy-preview-15--rogers-made-website.netlify.app", "https://agent-checkout-1a2b--rogers-made-website.netlify.app"]) {
      const res = await checkout({ headers: { Origin: origin }, email: `ok${i++}@example.com` });
      assert.equal(res.status, 200, origin);
    }
  });

  test("anything other than JSON is refused", async () => {
    await refusedBeforeAnyWork(await checkout({ headers: { "Content-Type": "text/plain" } }), 415);
    await refusedBeforeAnyWork(await checkout({ headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: "a=1" }), 415);
    await refusedBeforeAnyWork(await checkout({ headers: { "Content-Type": "multipart/form-data; boundary=x" } }), 415);
    await refusedBeforeAnyWork(await checkout({ headers: { "Content-Type": "" } }), 415);
    assert.equal((await checkout({ headers: { "Content-Type": "application/json; charset=utf-8" } })).status, 200);
  });

  test("the honeypot still refuses bots, and malformed JSON is refused", async () => {
    await refusedBeforeAnyWork(await checkout({ botField: "http://spam.example" }), 400);
    await refusedBeforeAnyWork(await checkout({ body: "{not json" }), 400);
    await refusedBeforeAnyWork(await checkout({ body: "null" }), 400);
  });
});

/* ---------- 3. Replacing your own checkout, and reservation limits ---------- */

describe("retrying checkout from the same browser", () => {
  test("replaces the customer's own pending checkout: Stripe session closed, reservation released, new one made", async () => {
    const first = await started({ items: [SIDEBOARD] }); // the only one in stock
    const second = await started({ items: [SIDEBOARD], previous: { ref: first.ref, token: first.token } });
    assert.equal((await order(first.ref)).status, "expired");
    assert.equal(sessions.get(first.sessionId).status, "expired", "the old Stripe payment page can no longer be paid");
    assert.equal((await order(second.ref)).status, "pending");
    assert.equal(await stockOf(SIDEBOARD), 1, "stock only changes when a payment is confirmed");
    // and it can be replaced again
    const third = await started({ items: [SIDEBOARD], previous: { ref: second.ref, token: second.token } });
    assert.equal((await order(second.ref)).status, "expired");
    assert.equal((await order(third.ref)).status, "pending");
  });

  test("without the private code, the same customer can't reserve the same item again", async () => {
    await started({ items: [LAMP] });
    const res = await checkout({ items: [LAMP] });
    assert.equal(res.status, 409);
    assert.match((await res.json()).error, /already have a checkout waiting for payment that includes "Christmas LED Lamp"/);
    assert.equal(created(), 1, "no second Stripe session");
    assert.equal(await orderCount(), 1);
  });

  test("a wrong private code is refused: nothing is released and Stripe isn't asked to close anything", async () => {
    const first = await started({ items: [SIDEBOARD] });
    for (const previous of [{ ref: first.ref, token: "0".repeat(32) }, { ref: first.ref, token: "nope" }, { ref: "RM-000000-AAAAAA", token: first.token }, "junk"]) {
      const res = await checkout({ items: [SIDEBOARD], previous });
      assert.equal(res.status, 409);
    }
    // someone else trying to take over this customer's checkout, with a different email
    assert.equal((await checkout({ items: [SIDEBOARD], email: "other@example.com", previous: { ref: first.ref, token: "f".repeat(32) } })).status, 409);
    assert.equal((await order(first.ref)).status, "pending");
    assert.equal(sessions.get(first.sessionId).status, "open");
    assert.ok(!calls.some((c) => c.path.endsWith("/expire")), "no expire call");
  });

  test("a paid earlier checkout is never released: it's confirmed instead, stock is reduced once and no second payment starts", async () => {
    const first = await started({ items: [LAMP] });
    paySession(first.sessionId); // paid on Stripe, but the webhook hasn't arrived yet
    const res = await checkout({ items: [LAMP], previous: { ref: first.ref, token: first.token } });
    assert.equal(res.status, 409);
    const data = await res.json();
    assert.equal(data.previousPaid, true);
    assert.match(data.error, /already gone through/);
    assert.equal((await order(first.ref)).status, "paid");
    assert.equal(sessions.get(first.sessionId).status, "complete");
    assert.equal(await stockOf(LAMP), STOCK[LAMP] - 1);
    assert.equal(created(), 1, "no second Stripe session");

    // Asking again (now already paid in the database) changes nothing
    assert.equal((await checkout({ items: [LAMP], previous: { ref: first.ref, token: first.token } })).status, 409);
    assert.equal((await order(first.ref)).status, "paid");
    assert.equal(await stockOf(LAMP), STOCK[LAMP] - 1);

    // Once the browser forgets the old checkout, the customer can buy again
    assert.equal((await checkout({ items: [LAMP] })).status, 200);
  });

  test("if Stripe can't be reached, the earlier reservation is kept (never released without Stripe's answer)", async () => {
    const first = await started({ items: [SIDEBOARD] });
    stripeDown = true;
    const res = await checkout({ items: [SIDEBOARD], previous: { ref: first.ref, token: first.token } });
    assert.equal(res.status, 409);
    assert.equal((await order(first.ref)).status, "pending");
    assert.equal(sessions.get(first.sessionId).status, "open");
  });

  test("an earlier checkout that was cancelled already is simply left alone", async () => {
    const first = await started({ items: [SIDEBOARD] });
    assert.equal((await (await post(checkoutCancel, "/api/checkout/cancel", { ref: first.ref, token: first.token })).json()).status, "expired");
    const before = calls.length;
    await started({ items: [SIDEBOARD], previous: { ref: first.ref, token: first.token } });
    assert.ok(!calls.slice(before).some((c) => c.path.endsWith("/expire")), "no extra Stripe call for a finished checkout");
  });
});

describe("open reservations per email address", () => {
  test("at most two open checkouts per email; the third is refused before Stripe is called", async () => {
    await started({ items: [LAMP] });
    await started({ items: [KEYRING], email: "TEST@Example.com" }); // same address, different capitals
    const res = await checkout({ items: [SIGN], email: " test@example.com " });
    assert.equal(res.status, 429);
    assert.equal(created(), 2);
    assert.equal(await orderCount(), 2);
    // a different customer isn't affected
    assert.equal((await checkout({ items: [SIGN], email: "someone@example.com" })).status, 200);
  });

  test("finishing or cancelling one frees a slot", async () => {
    const a = await started({ items: [LAMP] });
    await started({ items: [KEYRING] });
    await post(checkoutCancel, "/api/checkout/cancel", { ref: a.ref, token: a.token });
    assert.equal((await checkout({ items: [SIGN] })).status, 200);
  });

  test("replacing your own checkout works even when you're at the limit", async () => {
    await started({ items: [LAMP] });
    const b = await started({ items: [KEYRING] });
    const c = await started({ items: [KEYRING, SIGN], previous: { ref: b.ref, token: b.token } });
    assert.equal((await order(b.ref)).status, "expired");
    assert.equal((await order(c.ref)).status, "pending");
  });

  test("checkouts left unfinished for over 2 hours no longer count against the customer", async () => {
    const a = await started({ items: [LAMP] });
    await started({ items: [KEYRING] });
    await client.query("update orders set created_at = now() - interval '3 hours' where id = $1", [a.ref]);
    stripeDown = true; // the stale check can't reach Stripe, so the old one keeps holding its lamp
    assert.equal((await checkout({ items: [SIGN] })).status, 200);
    assert.equal((await order(a.ref)).status, "pending");
  });
});

/* ---------- 4. Scheduled stale-reservation check ---------- */

describe("scheduled stale-reservation check", () => {
  const backdate = (ref: string) => client.query("update orders set created_at = now() - interval '3 hours' where id = $1", [ref]);

  test("runs every 6 hours, on the hour", () => {
    assert.equal(staleConfig.schedule, "0 */6 * * *");
  });

  test("on the live site, a normal checkout no longer calls Stripe for stale reservations", async () => {
    runAs(LIVE);
    process.env.ROGERS_STRIPE_SECRET_KEY = LIVE_KEY;
    const old = await started({ items: [LAMP], email: "old@example.com" });
    await backdate(old.ref);
    calls = [];
    await started({ items: [KEYRING] });
    assert.deepEqual(calls, [{ method: "POST", path: "checkout/sessions" }], "exactly one Stripe call: creating the session");
    assert.equal((await order(old.ref)).status, "pending", "left for the scheduled check");
  });

  test("releases stale checkouts Stripe confirms as unpaid, confirms paid ones, and keeps the rest", async () => {
    runAs(LIVE);
    process.env.ROGERS_STRIPE_SECRET_KEY = LIVE_KEY;
    const open = await started({ items: [LAMP], email: "a@example.com" });          // still open on Stripe → closed, released
    const paid = await started({ items: [KEYRING], email: "b@example.com" });       // paid, webhook missed → confirmed
    const fresh = await started({ items: [SIGN], email: "c@example.com" });         // not stale yet → untouched
    await backdate(open.ref); await backdate(paid.ref);
    paySession(paid.sessionId);
    calls = [];

    await staleJob();
    assert.equal((await order(open.ref)).status, "expired");
    assert.equal(sessions.get(open.sessionId).status, "expired");
    assert.equal((await order(paid.ref)).status, "paid");
    assert.equal(await stockOf(KEYRING), STOCK[KEYRING] - 1);
    assert.equal(await stockOf(LAMP), STOCK[LAMP], "released reservations never touch stock");
    assert.equal((await order(fresh.ref)).status, "pending");
    assert.ok(!calls.some((c) => c.path.includes(fresh.sessionId)), "fresh checkouts aren't sent to Stripe");

    // Running again changes nothing and never reduces stock twice
    calls = [];
    await staleJob();
    assert.equal(await stockOf(KEYRING), STOCK[KEYRING] - 1);
    assert.equal(calls.length, 0);
  });

  test("if Stripe can't be reached, stale reservations keep holding their stock and the job doesn't crash", async () => {
    runAs(LIVE);
    process.env.ROGERS_STRIPE_SECRET_KEY = LIVE_KEY;
    const o = await started({ items: [SIDEBOARD] });
    await backdate(o.ref);
    stripeDown = true;
    await staleJob();
    assert.equal((await order(o.ref)).status, "pending");
  });

  test("a stale order whose Stripe session was never saved is released only when Stripe confirms none exists", async () => {
    runAs(LIVE);
    process.env.ROGERS_STRIPE_SECRET_KEY = LIVE_KEY;
    const o = await started({ items: [SIDEBOARD] });
    await client.query("update orders set stripe_session_id = null where id = $1", [o.ref]);
    await backdate(o.ref);
    sessions.clear(); // Stripe has no session for it
    await staleJob();
    assert.equal((await order(o.ref)).status, "failed");
  });

  test("previews (where Netlify doesn't run scheduled functions) still check at checkout, in test mode", async () => {
    const o = await started({ items: [SIDEBOARD], email: "old@example.com" });
    await backdate(o.ref);
    await started({ items: [SIDEBOARD] });
    assert.equal((await order(o.ref)).status, "expired");
  });
});

/* ---------- 5. Stock can never be reduced twice or go negative ---------- */

describe("stock safety", () => {
  test("the same payment confirmed by the return page, a retry and the scheduled check reduces stock once", async () => {
    const o = await started({ items: [LAMP] });
    paySession(o.sessionId);
    await post(checkoutConfirm, "/api/checkout/confirm", { ref: o.ref, token: o.token });
    await post(checkoutConfirm, "/api/checkout/confirm", { ref: o.ref, token: o.token });
    await checkout({ items: [LAMP], previous: { ref: o.ref, token: o.token } });
    await client.query("update orders set created_at = now() - interval '3 hours' where id = $1", [o.ref]);
    await staleJob();
    assert.equal(await stockOf(LAMP), STOCK[LAMP] - 1);
  });

  test("a payment for an item that has meanwhile run out never takes stock below zero; the order is flagged", async () => {
    const o = await started({ items: [SIDEBOARD] });
    await client.query("update products set stock = 0 where id = $1", [SIDEBOARD]); // e.g. sold in person
    paySession(o.sessionId);
    await post(checkoutConfirm, "/api/checkout/confirm", { ref: o.ref, token: o.token });
    assert.equal(await stockOf(SIDEBOARD), 0);
    assert.equal((await order(o.ref)).stock_conflict, true);
    await assert.rejects(client.query("update products set stock = -1 where id = $1", [SIDEBOARD]), /products_stock_not_negative/);
  });

  test("two customers can't both reserve the last item", async () => {
    await started({ items: [SIDEBOARD], email: "first@example.com" });
    const res = await checkout({ items: [SIDEBOARD], email: "second@example.com" });
    assert.equal(res.status, 409);
    assert.match((await res.json()).error, /reserved by another customer/);
  });
});
