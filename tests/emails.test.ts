// Run with: npm test  (Node's built-in test runner, no extra packages)
import { test } from "node:test";
import assert from "node:assert/strict";
import { EMAIL_LOGO_URL, EMAIL_SITE_URL, OWNER_EMAIL, TEST_RECIPIENT, amountCheck, assertOwnerCopyRecipient, dispatchNotice, isLiveDeploy, paidConfirmation, recipientFor, safeUrl, stripePaymentUrl, type EmailOrder } from "../netlify/lib/email-templates.ts";

const OWNER = "rogersrestore43@outlook.com";
const order: EmailOrder = {
  id: "RM-261129-TEST01",
  customerName: "Jane <b>Smith</b>",
  email: "jane@example.com",
  phone: "07123 456789",
  address: { line1: "1 Oak Lane", line2: "", town: "Swindon", county: "Wiltshire", postcode: "SN1 1AA", country: "United Kingdom" },
  notes: "Leave by the shed",
  items: [
    { name: "Personalised Oak Keyring", qty: 2, unitPence: 1250, note: "J & S" },
    { name: "Oak Feature Lamp", qty: 1, unitPence: 8500 },
  ],
  subtotalPence: 11000,
  deliveryPence: 495,
  totalPence: 11495,
  paidAt: new Date("2026-11-29T12:00:00Z"),
  stockConflict: false,
  trackingCarrier: "",
  trackingNumber: "",
  trackingUrl: "",
};

test("only the published production site emails real customers", () => {
  assert.equal(isLiveDeploy({ context: "production", published: true }), true);
  for (const ctx of ["deploy-preview", "branch-deploy", "dev", undefined, ""]) {
    assert.equal(isLiveDeploy({ context: ctx, published: true }), false);
    assert.equal(isLiveDeploy({ context: ctx, published: false }), false);
  }
  assert.equal(isLiveDeploy({ context: "production", published: false }), false);
  assert.equal(isLiveDeploy(null), false);
});

test("live: confirmation and dispatch go to the customer, the copy goes to the owner", () => {
  assert.deepEqual(recipientFor("confirmation", true, "jane@example.com"), { to: "jane@example.com", test: false });
  assert.deepEqual(recipientFor("dispatch", true, "jane@example.com"), { to: "jane@example.com", test: false });
  assert.deepEqual(recipientFor("owner_copy", true, "jane@example.com"), { to: OWNER, test: false });
  // An email first attempted in test mode is never upgraded to a real send
  assert.equal(recipientFor("confirmation", true, "jane@example.com", true), null);
});

test("preview/dev: every email goes to the fixed test inbox, whatever addresses are given", () => {
  for (const kind of ["confirmation", "owner_copy", "dispatch"] as const) {
    assert.deepEqual(recipientFor(kind, false, "jane@example.com"), { to: TEST_RECIPIENT, test: true });
    assert.deepEqual(recipientFor(kind, false, ""), { to: TEST_RECIPIENT, test: true });
  }
  assert.equal(TEST_RECIPIENT, "rogersrestore43@outlook.com");
});

test("paid confirmation includes the order details and escapes customer input", () => {
  const e = paidConfirmation(order);
  assert.equal(e.subject, "Your Rogers Made order RM-261129-TEST01 is confirmed");
  assert.match(e.html, /RM-261129-TEST01/);
  assert.match(e.html, /£114\.95/);
  assert.match(e.html, /£25\.00/); // 2 × £12.50
  assert.match(e.html, /£4\.95/);
  assert.match(e.html, /Personalisation: J &amp; S/);
  assert.match(e.html, /SN1 1AA/);
  assert.ok(e.html.includes('<img src="https://rogersmade.co.uk/.netlify/images?url=/assets/images/brand/rogers-made-logo-640.webp&amp;w=320&amp;fm=png" width="160" height="157" alt="Rogers Made"'), "website logo at the top");
  assert.ok(!e.html.includes("ROGERS&nbsp;MADE"), "text-only header replaced");
  assert.ok(e.html.indexOf("rogers-made-logo") < e.html.indexOf("Made from wood. Made with purpose."), "tagline stays under the logo");
  assert.match(e.html, /Made from wood\. Made with purpose\./);
  assert.ok(!e.html.includes("<b>Smith</b>"), "customer name must be escaped");
  assert.match(e.text, /Total paid: £114\.95/);
  assert.ok(!e.subject.includes("[TEST]"));
});

test("owner copy shows customer contact details and the stock conflict warning", () => {
  const e = paidConfirmation({ ...order, stockConflict: true }, { forOwner: true });
  assert.match(e.subject, /^New paid order RM-261129-TEST01 · £114\.95/);
  assert.match(e.html, /jane@example\.com/);
  assert.match(e.html, /07123 456789/);
  assert.match(e.html, /Stock conflict/);
  assert.match(e.html, /\/admin\//);
});

test("test emails are clearly marked", () => {
  const e = paidConfirmation(order, { test: true });
  assert.match(e.subject, /^\[TEST\] /);
  assert.match(e.html, /TEST EMAIL/);
  assert.match(e.text, /TEST EMAIL/);
  assert.match(e.html, /Intended recipient on the live site: Jane &lt;b&gt;Smith&lt;\/b&gt; &lt;jane@example\.com&gt;/);
  assert.match(e.text, /Intended recipient on the live site: Jane <b>Smith<\/b> <jane@example\.com>/);
  assert.match(dispatchNotice(order, { test: true }).subject, /^\[TEST\] /);
});

test("dispatch email without tracking details", () => {
  const e = dispatchNotice(order);
  assert.equal(e.subject, "Your Rogers Made order RM-261129-TEST01 is on its way");
  assert.ok(!/Tracking number/.test(e.html));
  assert.ok(!/Track your parcel/.test(e.html));
  assert.match(e.html, /Personalised Oak Keyring &times; 2/);
});

test("dispatch email with tracking details", () => {
  const e = dispatchNotice({ ...order, trackingCarrier: "Royal Mail", trackingNumber: "AB123456789GB", trackingUrl: "https://www.royalmail.com/track-your-item#/tracking-results/AB123456789GB" });
  assert.match(e.html, /Royal Mail/);
  assert.match(e.html, /AB123456789GB/);
  assert.match(e.html, /href="https:\/\/www\.royalmail\.com\/track-your-item#\/tracking-results\/AB123456789GB"/);
  assert.match(e.text, /Track your parcel: https:\/\/www\.royalmail\.com/);
});

test("unsafe tracking links are never used", () => {
  assert.equal(safeUrl("javascript:alert(1)"), "");
  assert.equal(safeUrl('https://x.com/"><script>'), "");
  assert.equal(safeUrl("https://track.example.com/a?b=1"), "https://track.example.com/a?b=1");
  const e = dispatchNotice({ ...order, trackingUrl: "javascript:alert(1)" });
  assert.ok(!e.html.includes("javascript:"));
});

test("every email links only to rogersmade.co.uk, never a Netlify, preview or local address", () => {
  assert.equal(EMAIL_SITE_URL, "https://rogersmade.co.uk");
  const tracked = { ...order, trackingCarrier: "Royal Mail", trackingNumber: "AB1", trackingUrl: "https://www.royalmail.com/track/AB1" };
  const emails = [
    paidConfirmation(order), paidConfirmation(order, { test: true }),
    paidConfirmation(order, { forOwner: true }), paidConfirmation(order, { forOwner: true, test: true }),
    dispatchNotice(tracked), dispatchNotice(tracked, { test: true }),
  ];
  for (const e of emails) {
    for (const part of [e.html, e.text]) assert.ok(!/netlify\.app|deploy-preview|localhost|127\.0\.0\.1|:8888|:8889/i.test(part), e.subject);
    const images = [...e.html.matchAll(/<img [^>]*src="([^"]*)"/g)].map((m) => m[1]);
    assert.deepEqual(images, [EMAIL_LOGO_URL.replace(/&/g, "&amp;")], `${e.subject}: only the logo image, from rogersmade.co.uk`);
    assert.ok(EMAIL_LOGO_URL.startsWith("https://rogersmade.co.uk/"));
    const links = [...e.html.matchAll(/href="([^"]*)"/g)].map((m) => m[1]);
    assert.ok(links.length > 0);
    for (const l of links) assert.ok(l.startsWith("https://rogersmade.co.uk/") || l.startsWith("mailto:") || l === tracked.trackingUrl, `${e.subject}: ${l}`);
  }
  const html = paidConfirmation(order).html;
  assert.ok(html.includes('href="https://rogersmade.co.uk/"'));
  assert.ok(html.includes('href="https://rogersmade.co.uk/shop"'));
  assert.ok(paidConfirmation(order, { forOwner: true }).html.includes('href="https://rogersmade.co.uk/admin/"'));
});

/* ---------- Owner copy: fixed recipient, Stripe payment ID and amount check ---------- */

test("the owner address is fixed and the owner copy can only go there", () => {
  assert.equal(OWNER_EMAIL, "rogersrestore43@outlook.com");
  assert.doesNotThrow(() => assertOwnerCopyRecipient([OWNER_EMAIL]));
  assert.throws(() => assertOwnerCopyRecipient(["jane@example.com"]), /Blocked/);
  assert.throws(() => assertOwnerCopyRecipient([OWNER_EMAIL, "jane@example.com"]), /Blocked/);
});

const paidOrder = { ...order, paymentIntentId: "pi_3QabcDEF123456", livemode: false };

test("owner copy shows the Stripe payment ID with a link to the payment in Stripe", () => {
  const e = paidConfirmation(paidOrder, { forOwner: true, stripeAmount: { pence: 11495, currency: "gbp" } });
  assert.match(e.html, /Stripe payment/);
  assert.ok(e.html.includes("pi_3QabcDEF123456"));
  assert.ok(e.html.includes('href="https://dashboard.stripe.com/test/payments/pi_3QabcDEF123456"'));
  assert.match(e.text, /Stripe payment ID: pi_3QabcDEF123456/);
  assert.match(e.text, /View in Stripe: https:\/\/dashboard\.stripe\.com\/test\/payments\/pi_3QabcDEF123456/);
  assert.match(e.text, /Stripe confirmed: £114\.95 \(matches the order total\)/);
  assert.ok(!/mismatch/i.test(e.html + e.text + e.subject));
  // Live payments link to the live dashboard; anything that isn't a plain pi_ ID gets no link
  assert.equal(stripePaymentUrl("pi_3QabcDEF123456", true), "https://dashboard.stripe.com/payments/pi_3QabcDEF123456");
  assert.equal(stripePaymentUrl('pi_x"><script>', false), "");
  assert.equal(stripePaymentUrl("", false), "");
});

test("owner copy without a recorded payment ID says so and points to the order reference", () => {
  const e = paidConfirmation({ ...order, paymentIntentId: null }, { forOwner: true, stripeAmount: { pence: 11495, currency: "gbp" } });
  assert.match(e.html, /not recorded/);
  assert.ok(!e.html.includes("dashboard.stripe.com"));
  assert.match(e.text, /search Stripe for order reference RM-261129-TEST01/);
});

test("a Stripe amount that differs from the order total gets a prominent warning", () => {
  for (const stripeAmount of [{ pence: 9999, currency: "gbp" }, { pence: 11495, currency: "eur" }]) {
    assert.equal(amountCheck(paidOrder, stripeAmount), "mismatch");
    const e = paidConfirmation(paidOrder, { forOwner: true, stripeAmount });
    assert.match(e.subject, /^CHECK PAYMENT: New paid order/);
    assert.match(e.html, /Payment amount mismatch:/);
    assert.match(e.html, /order total is £114\.95/);
    assert.ok(e.html.indexOf("Payment amount mismatch") < e.html.indexOf("Order reference:"), "warning is near the top");
    assert.match(e.text, /PAYMENT AMOUNT MISMATCH/);
  }
  const t = paidConfirmation(paidOrder, { forOwner: true, test: true, stripeAmount: { pence: 9999, currency: "gbp" } });
  assert.match(t.subject, /^\[TEST\] CHECK PAYMENT: /, "[TEST] still comes first");
});

test("if Stripe's amount couldn't be checked, the owner copy says so without a false alarm", () => {
  for (const stripeAmount of [null, undefined, { pence: null }]) {
    assert.equal(amountCheck(paidOrder, stripeAmount), "unknown");
    const e = paidConfirmation(paidOrder, { forOwner: true, stripeAmount });
    assert.match(e.text, /Stripe amount: not checked automatically/);
    assert.ok(!e.subject.includes("CHECK PAYMENT"));
  }
});

test("customer confirmations never show Stripe details or the amount warning", () => {
  for (const test of [false, true]) {
    const e = paidConfirmation(paidOrder, { test, stripeAmount: { pence: 1, currency: "gbp" } as any });
    assert.ok(!/pi_3QabcDEF123456|dashboard\.stripe\.com|Stripe payment|mismatch|CHECK PAYMENT|Stripe confirmed/i.test(e.subject + e.html + e.text));
  }
});
