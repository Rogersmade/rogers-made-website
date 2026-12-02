// Customer details in the admin are only shown on the published live site. Every
// other deploy runs on a copy of the live database, so the admin API leaves out
// names, emails, phone numbers, addresses, notes, personalisation notes, Stripe
// payment references and email recipients there. Netlify Identity is a stand-in here.
// Run with: npm test
import { beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { db } from "./support/test-db.ts";
import { orderEmails, orders } from "../db/schema.ts";
import adminApi from "../netlify/functions/admin-api.mts";

const MAIN = "https://rogersmade.co.uk";
const LIVE = { context: "production", published: true, id: "live" };
const NOT_LIVE: Record<string, unknown> = {
  "deploy preview": { context: "deploy-preview", published: false, id: "pr" },
  "branch deploy": { context: "branch-deploy", published: false, id: "branch" },
  "older (unpublished) production deploy": { context: "production", published: false, id: "old-prod" },
  "local development": { context: "dev", published: false, id: "" },
  "no deploy information": undefined,
};

// Made-up customer; every one of these must stay out of non-live responses
const SECRET = {
  name: "Prudence Testcustomer",
  email: "prudence.private@example.com",
  phone: "07700 900123",
  line1: "17 Hidden Lane",
  town: "Privateton",
  postcode: "SN9 9ZZ",
  notes: "Leave it behind the blue gate",
  note: "Engrave PRUDENCE",
  pi: "pi_secretpaymentref123",
  recipient: "prudence.recipient@example.com",
  emailError: "Resend refused prudence.recipient@example.com",
};

globalThis.fetch = (async (input: any, init: any = {}) => {
  const url = new URL(String(input?.url || input));
  if (url.pathname !== "/.netlify/identity/user") throw new Error(`Unexpected network call in a test: ${url}`);
  if (init.headers?.Authorization !== "Bearer admin.token") return new Response("{}", { status: 401, headers: { "Content-Type": "application/json" } });
  return new Response(JSON.stringify({ id: "admin-1", email: "owner@example.com", app_metadata: { roles: ["admin"] } }), { status: 200, headers: { "Content-Type": "application/json" } });
}) as typeof fetch;

function call(deploy: unknown, path: string, method = "GET", body?: unknown) {
  (globalThis as any).Netlify = deploy === undefined ? undefined : { context: { deploy } };
  const req = new Request(`${MAIN}/api/admin/${path}`, {
    method,
    headers: { Authorization: "Bearer admin.token", "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return adminApi(req, { deploy, site: { url: MAIN } } as any);
}

const REF = "RM-261201-PRIV01";
beforeEach(async () => {
  await db.delete(orders);
  await db.insert(orders).values({
    id: REF, status: "paid", paidAt: new Date(), fulfilment: "new",
    items: [{ id: "personalised-oak-keyring", name: "Personalised Oak Keyring", qty: 2, unitPence: 1500, note: SECRET.note }],
    subtotalPence: 3000, deliveryPence: 395, totalPence: 3395,
    customerName: SECRET.name, email: SECRET.email, phone: SECRET.phone,
    address: { line1: SECRET.line1, line2: "", town: SECRET.town, county: "", postcode: SECRET.postcode, country: "United Kingdom" },
    notes: SECRET.notes, paymentIntentId: SECRET.pi, stripeSessionId: "cs_test_priv01",
    trackingCarrier: "Royal Mail", trackingNumber: "AB123", trackingUrl: "https://example.com/track/AB123",
  });
  await db.insert(orderEmails).values([
    { id: `${REF}:confirmation`, orderId: REF, kind: "confirmation", recipient: SECRET.recipient, status: "sent", sentAt: new Date() },
    { id: `${REF}:owner_copy`, orderId: REF, kind: "owner_copy", recipient: SECRET.recipient, status: "failed", error: SECRET.emailError },
  ]);
});

const leaks = (text: string) => Object.values(SECRET).filter((s) => text.includes(s));

describe("customer details are hidden in the admin off the live site", () => {
  for (const [name, deploy] of Object.entries(NOT_LIVE)) {
    test(`${name}: the Orders list leaves out every customer detail but keeps what's needed to test`, async () => {
      const res = await call(deploy, "orders");
      assert.equal(res.status, 200);
      const text = await res.text();
      assert.deepEqual(leaks(text), [], "no customer detail in the response");
      const body = JSON.parse(text);
      assert.equal(body.customerDetailsHidden, true);
      const [o] = body.orders;
      assert.equal(o.customerHidden, true);
      for (const k of ["customerName", "email", "phone", "address", "notes", "paymentIntentId"]) assert.ok(!(k in o), `${k} not sent`);
      // Still usable for testing: reference, status, items, totals, tracking, email status
      assert.equal(o.ref, REF);
      assert.equal(o.payment, "paid");
      assert.equal(o.fulfilment, "new");
      assert.deepEqual(o.items, [{ id: "personalised-oak-keyring", name: "Personalised Oak Keyring", qty: 2, unit: 15, note: "" }]);
      assert.equal(o.total, 33.95);
      assert.deepEqual(o.tracking, { carrier: "Royal Mail", number: "AB123", url: "https://example.com/track/AB123" });
      assert.equal(o.emails.confirmation.status, "sent");
      assert.equal(o.emails.owner_copy.status, "failed");
      assert.ok(!("to" in o.emails.confirmation) && !("error" in o.emails.owner_copy));
    });
  }

  test("deploy preview: changing an order's status still works, and the reply hides customer details too", async () => {
    const res = await call(NOT_LIVE["deploy preview"], `orders/${REF}`, "PUT", { fulfilment: "processing", tracking: { carrier: "DPD", number: "X1", url: "https://example.com/x1" } });
    assert.equal(res.status, 200);
    const text = await res.text();
    assert.deepEqual(leaks(text), []);
    const { order } = JSON.parse(text);
    assert.equal(order.fulfilment, "processing");
    assert.equal(order.customerHidden, true);
    const [row] = await db.select().from(orders);
    assert.equal(row.fulfilment, "processing");
    assert.equal(row.trackingCarrier, "DPD");
    assert.equal(row.email, SECRET.email, "the stored order itself is never changed by hiding");
  });

  test("live site: the owner still sees every customer detail", async () => {
    const body = await (await call(LIVE, "orders")).json();
    assert.equal(body.customerDetailsHidden, false);
    const [o] = body.orders;
    assert.ok(!("customerHidden" in o));
    assert.equal(o.customerName, SECRET.name);
    assert.equal(o.email, SECRET.email);
    assert.equal(o.phone, SECRET.phone);
    assert.equal(o.address.line1, SECRET.line1);
    assert.equal(o.notes, SECRET.notes);
    assert.equal(o.items[0].note, SECRET.note);
    assert.equal(o.paymentIntentId, SECRET.pi);
    assert.equal(o.emails.confirmation.to, SECRET.recipient);
  });

  test("hiding doesn't loosen the admin check: a request without a valid admin login is still refused", async () => {
    (globalThis as any).Netlify = { context: { deploy: NOT_LIVE["deploy preview"] } };
    const res = await adminApi(new Request(`${MAIN}/api/admin/orders`, { headers: { Authorization: "Bearer someone.else" } }), { site: { url: MAIN } } as any);
    assert.equal(res.status, 401);
  });
});
