// Personalised video plaques from checkout to dispatch: the permissions, the order steps,
// the 7 working days, the QR codes and the emails. Runs the real handlers against an
// in-memory database; Stripe, Resend and YouTube are stand-ins. Run with: npm test
import { beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { client } from "./support/test-db.ts";
import { area, resetBlobs } from "./support/fake-blobs.ts";
import { cacheState, purged } from "./support/no-cache.ts";
import qr from "../netlify/functions/qr.mts";
import adminApi from "../netlify/functions/admin-api.mts";
import createCheckout from "../netlify/functions/create-checkout.mts";
import { WHATSAPP_NUMBER, videoWhatsAppUrl } from "../netlify/lib/email-templates.ts";
import { retryOrderEmails, sendPaidOrderEmails } from "../netlify/lib/emails.ts";
import { DISPATCH, LATEST, WEEKLY_LATEST, availableUntil, deliveryDue, PERMISSION_VERSION, PERMISSION_WORDING, PERSONALISED_NOTE, PLAQUE_STAGES, PRODUCTION, SENT_TOGETHER, WEEKLY_DAYS, WEEKLY_NOTE, WEEKLY_PRODUCTION, WORKING_DAYS, freeReplacementUntil, workingDaysAfter } from "../netlify/lib/plaques.ts";

const SITE = "https://rogersmade.co.uk";
(globalThis as any).Netlify = { context: { deploy: { context: "production", published: true, id: "live" } } };
const A = "AAAAAAAAAA1", B = "BBBBBBBBBB2";
const short = (id: string) => `https://www.youtube.com/shorts/${id}`;
const AGREED = { version: PERMISSION_VERSION, own: true, youtube: true, children: true, delivery: true, marketing: false };

let emails: any[] = [], stripeForms: string[] = [], youtube = 200, resendDown = false, n = 0;
globalThis.fetch = (async (input: any, init: any = {}) => {
  const url = new URL(String(input?.url || input));
  if (url.pathname === "/.netlify/identity/user") return Response.json({ id: "u", email: "owner@example.com", app_metadata: { roles: ["admin"] } });
  if (url.host === "www.youtube.com") return youtube === 200 ? Response.json({ width: 113, height: 200 }) : new Response("", { status: youtube });
  if (url.host === "api.stripe.com") { stripeForms.push(String(init.body)); return Response.json({ id: `cs_${++n}`, url: "https://checkout.stripe.com/x", livemode: true }); }
  if (url.host === "api.resend.com") { if (resendDown) return new Response("{}", { status: 500 }); emails.push(JSON.parse(init.body)); return Response.json({ id: "sent" }); }
  throw new Error(`Unexpected network call in a test: ${url}`);
}) as typeof fetch;

async function admin(path: string, method = "GET", body?: unknown) {
  const res = await adminApi(new Request(`${SITE}/api/admin/${path}`, {
    method, headers: { "Content-Type": "application/json", Authorization: "Bearer admin.token" }, body: body === undefined ? undefined : JSON.stringify(body),
  }), { site: { url: SITE } } as any);
  return { status: res.status, body: (await res.json()) as any };
}
const scan = (code: string) => qr(new Request(`${SITE}/q/${code}`), { params: { code } } as any);
async function checkout(items: { id: string; qty: number; note?: string }[], videoPermissions?: unknown) {
  const res = await createCheckout(new Request(`${SITE}/api/checkout`, {
    method: "POST", headers: { "Content-Type": "application/json", Origin: SITE },
    body: JSON.stringify({ items, customer: { name: "Pat Example", email: `pat${++n}@example.com`, line1: "1 Test Lane", town: "Town", postcode: "SW1A 1AA" }, ...(videoPermissions === undefined ? {} : { videoPermissions }) }),
  }), {} as any);
  return { status: res.status, body: (await res.json()) as any };
}
const order = async (ref: string) => (await client.query<any>("select * from orders where id = $1", [ref])).rows[0];
// Buys plaques and pays for them, as Stripe's confirmation would
async function paidOrder(qty = 1, permissions: object = AGREED) {
  const r = await checkout([{ id: "video-plaque", qty }], permissions);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  await client.query("update orders set status = 'paid', paid_at = now() where id = $1", [r.body.ref]);
  const ref = r.body.ref as string;
  return {
    ref,
    step: (action: string, extra: object = {}) => admin(`orders/${ref}/plaque`, "POST", { action, ...extra }),
    create: (url = short(A), extra: object = {}) => admin(`orders/${ref}/codes`, "POST", { url, checked: true, ...extra }),
    code: (id: string, action: string) => admin(`orders/${ref}/codes/${id}`, "POST", { action }),
    replace: (id: string, url: string, extra: object = {}) => admin(`orders/${ref}/codes/${id}`, "PUT", { url, checked: true, ...extra }),
  };
}
async function approved(qty = 1) {
  const o = await paidOrder(qty);
  await o.step("received");
  assert.equal((await o.step("approve", { checked: true })).status, 200);
  return o;
}
async function ready() {
  const o = await approved(), id = (await o.create()).body.order.plaque.codes[0].id as string;
  await o.code(id, "tested");
  return { ...o, id };
}

beforeEach(async () => {
  resetBlobs(); purged.length = 0; cacheState.failures = 0;
  emails = []; stripeForms = []; youtube = 200; resendDown = false;
  process.env.ROGERS_STRIPE_SECRET_KEY = "rk_live_abc123";
  process.env.RESEND_API_KEY = "test";
  await client.exec("delete from order_emails; delete from qr_codes; delete from orders; delete from products where qr_type <> ''");
  await client.exec(`insert into products (id, name, category, price_pence, delivery_pence, stock, qr_type, delivery_note) values
    ('video-plaque', 'Any name', 'qr-code-plaques', 3000, 400, 50, 'personalised', 'x'), ('weekday-plaque', 'Personalised Video QR Plaque', 'qr-code-plaques', 2500, 400, 50, 'weekly', 'x')`);
  await client.exec("update products set stock = 50 where id = 'christmas-led-lamp'");
});

describe("permissions at checkout", () => {
  test("the server refuses a personalised plaque unless all four are really agreed", async () => {
    const bad: unknown[] = [undefined, null, {}, "yes", [], { ...AGREED, version: "old" }, { ...AGREED, version: undefined }];
    for (const k of ["own", "youtube", "children", "delivery"]) for (const v of [false, undefined, "true", 1]) bad.push({ ...AGREED, [k]: v });
    for (const p of bad) {
      const r = await checkout([{ id: "video-plaque", qty: 1 }], p);
      assert.equal(r.status, 400, JSON.stringify(p));
      assert.match(r.body.error, /all the required video and delivery confirmations/);
    }
    assert.equal(stripeForms.length, 0, "Stripe is never contacted");
    assert.equal((await client.query("select 1 from orders")).rows.length, 0, "nothing is saved");
  });

  test("the choices, exact wording, version and time are saved with that order, and never sent to Stripe", async () => {
    const before = Date.now();
    const { body } = await checkout([{ id: "video-plaque", qty: 2, note: "Happy 80th" }, { id: "christmas-led-lamp", qty: 1 }], AGREED);
    const o = await order(body.ref), p = o.video_permissions;
    assert.deepEqual([p.version, p.own, p.youtube, p.children, p.delivery, p.marketing], [PERMISSION_VERSION, true, true, true, true, false]);
    assert.deepEqual(p.wording, PERMISSION_WORDING);
    assert.ok(Date.parse(p.agreedAt) >= before && Date.parse(p.agreedAt) <= Date.now());
    assert.equal(o.fulfilment, "awaiting_video");
    assert.deepEqual(o.items.map((i: any) => i.video), [true, undefined]);
    const sent = decodeURIComponent(stripeForms.join().replace(/\+/g, " "));
    assert.match(sent, /Happy 80th/);
    assert.ok(!/unlisted|marketing|permission|under 18|agree|30 days/i.test(sent), sent);
  });

  test("marketing is optional and only a real yes counts", async () => {
    for (const [given, saved] of [[true, true], [false, false], [undefined, false], ["true", false], [1, false]]) {
      const { body } = await checkout([{ id: "video-plaque", qty: 1 }], { ...AGREED, marketing: given });
      assert.equal((await order(body.ref)).video_permissions.marketing, saved);
    }
  });

  test("ordinary products and weekly plaques need none of this and save none of it", async () => {
    for (const id of ["christmas-led-lamp", "weekday-plaque"]) for (const p of [undefined, AGREED]) {
      const r = await checkout([{ id, qty: 1 }], p);
      assert.equal(r.status, 200, JSON.stringify(r.body));
      const o = await order(r.body.ref);
      assert.deepEqual([o.video_permissions, o.fulfilment, "video" in o.items[0]], [null, "new", false]);
    }
  });

  test("the checkout page shows exactly the wording that is saved, with nothing ticked", () => {
    const html = readFileSync(new URL("../checkout.html", import.meta.url), "utf8");
    assert.ok(html.includes(`data-video-permissions="${PERMISSION_VERSION}" hidden`));
    for (const [key, text] of Object.entries(PERMISSION_WORDING)) {
      const input = new RegExp(`<input type="checkbox" name="video-${key}"([^>]*)> <span>([^<]*)</span>`).exec(html)!;
      assert.equal(input[2], text);
      assert.ok(!input[1].includes("checked"));
      assert.equal(input[1].includes("data-must-tick"), key !== "marketing");
    }
  });
});

describe("order steps", () => {
  test("an order goes through every step, and testing the code moves it to ready for production", async () => {
    const o = await paidOrder();
    const seen = [(await order(o.ref)).fulfilment];
    const note = async (r: { status: number; body: any }) => { assert.equal(r.status, 200, JSON.stringify(r.body)); seen.push(r.body.order.fulfilment); return r.body.order; };
    await note(await o.step("received"));
    await note(await o.step("reject", { reason: "too_long" }));
    await note(await o.step("received"));
    await note(await o.step("approve", { checked: true }));
    const id = (await note(await o.create())).plaque.codes[0].id;
    await note(await o.code(id, "tested"));
    await note(await o.step("made"));
    await note(await admin(`orders/${o.ref}`, "PUT", { fulfilment: "dispatched" }));
    assert.deepEqual(seen, ["awaiting_video", "video_received", "video_replacement", "video_received", "permissions_confirmed", "qr_created", "ready", "made", "dispatched"]);
    for (const s of seen) assert.ok((PLAQUE_STAGES as readonly string[]).includes(s));
  });

  test("steps can't be skipped or repeated, and an unpaid order can't be moved at all", async () => {
    const o = await paidOrder();
    assert.equal((await o.step("approve", { checked: true })).status, 409);
    assert.equal((await o.step("made")).status, 409);
    for (const f of ["dispatched", "ready", "processing", "new"]) assert.equal((await admin(`orders/${o.ref}`, "PUT", { fulfilment: f })).status, 409, f);
    await o.step("received");
    assert.equal((await o.step("received")).status, 409);
    for (const status of ["pending", "failed", "expired", "refunded"]) {
      await client.query("update orders set status = $2 where id = $1", [o.ref, status]);
      assert.equal((await o.step("approve", { checked: true })).status, 409, status);
    }
    assert.equal((await order(o.ref)).production_started_at, null);
  });

  test("the 7 working days start only when the video is approved, and stop if it needs replacing", async () => {
    const o = await paidOrder();
    assert.equal((await order(o.ref)).production_started_at, null, "not on payment");
    await o.step("received");
    assert.equal((await order(o.ref)).production_started_at, null, "not on receiving the video");
    assert.equal((await o.step("approve")).status, 400, "not without checking the video");
    await client.query("update orders set video_permissions = null where id = $1", [o.ref]);
    assert.equal((await o.step("approve", { checked: true })).status, 409, "not without the permissions");
    await client.query("update orders set video_permissions = $2 where id = $1", [o.ref, JSON.stringify(AGREED)]);
    const r = await o.step("approve", { checked: true });
    assert.ok(r.body.order.plaque.productionStartedAt);
    assert.equal(r.body.order.plaque.productionDue, workingDaysAfter(new Date(r.body.order.plaque.productionStartedAt)));
    await o.step("reject", { reason: "unusable" });
    assert.equal((await order(o.ref)).production_started_at, null, "cleared until a replacement is approved");
  });

  test("a step pressed by mistake can be undone", async () => {
    const o = await approved();
    const r = await o.step("undo");
    assert.deepEqual([r.body.order.fulfilment, r.body.order.plaque.productionStartedAt], ["video_received", null]);
    assert.equal((await o.step("undo")).body.order.fulfilment, "awaiting_video");
    assert.equal((await o.step("undo")).status, 409);
  });

  test("ordinary orders keep their own statuses and have no plaque actions", async () => {
    const { body } = await checkout([{ id: "christmas-led-lamp", qty: 1 }]);
    await client.query("update orders set status = 'paid', paid_at = now() where id = $1", [body.ref]);
    for (const f of ["processing", "completed", "new"]) assert.equal((await admin(`orders/${body.ref}`, "PUT", { fulfilment: f })).body.order.fulfilment, f);
    assert.equal((await admin(`orders/${body.ref}`, "PUT", { fulfilment: "awaiting_video" })).status, 400);
    assert.equal((await admin(`orders/${body.ref}/plaque`, "POST", { action: "received" })).status, 409);
    assert.equal((await admin(`orders/${body.ref}/codes`, "POST", { url: short(A), checked: true })).status, 409);
    assert.ok(!("plaque" in (await admin("orders")).body.orders[0]));
  });

  test("withdrawing marketing permission is recorded once and keeps the original record", async () => {
    const no = await paidOrder();
    assert.equal((await no.step("withdraw-marketing")).status, 409);
    const o = await paidOrder(1, { ...AGREED, marketing: true });
    const r = await o.step("withdraw-marketing");
    assert.ok(r.body.order.plaque.permissions.marketingWithdrawnAt);
    const p = (await order(o.ref)).video_permissions;
    assert.deepEqual([p.marketing, p.own, p.wording], [true, true, PERMISSION_WORDING]);
    assert.equal((await o.step("withdraw-marketing")).status, 409);
  });
});

test("seven working days leave out weekends and bank holidays", () => {
  for (const [from, due] of [
    ["2027-02-01T09:00:00Z", "2027-02-10"], // Monday
    ["2027-02-05T17:00:00Z", "2027-02-16"], // Friday
    ["2027-02-06T12:00:00Z", "2027-02-16"], // Saturday
    ["2026-12-23T10:00:00Z", "2027-01-06"], // Christmas Day, Boxing Day (moved to Monday 28th) and New Year's Day
    ["2027-03-24T10:00:00Z", "2027-04-06"], // Good Friday 26 March and Easter Monday 29 March
    ["2027-04-30T10:00:00Z", "2027-05-12"], // early May bank holiday
    ["2027-06-30T23:30:00Z", "2027-07-12"], // already 1 July in the UK
  ]) assert.equal(workingDaysAfter(new Date(from)), due, from);
  assert.equal(freeReplacementUntil(new Date("2027-01-10T12:00:00Z")).toISOString(), "2028-01-10T23:59:59.999Z");
});

describe("QR codes inside an order", () => {
  test("only for a paid order whose video is approved, with the video checked", async () => {
    const o = await paidOrder();
    assert.match((await o.create()).body.error, /Approve the video first/);
    await o.step("received"); await o.step("approve", { checked: true });
    assert.equal((await o.create(short(A), { checked: false })).status, 400);
    for (const url of ["", "https://evil.com", `https://youtube.com.evil.com/watch?v=${A}`]) assert.equal((await o.create(url)).status, 400);
    youtube = 400;
    assert.match((await o.create()).body.error, /couldn't find this video/);
    youtube = 200;
    for (const status of ["pending", "failed", "expired", "refunded"]) {
      await client.query("update orders set status = $2 where id = $1", [o.ref, status]);
      assert.equal((await o.create()).status, 409, status);
    }
    assert.equal((await client.query("select 1 from qr_codes")).rows.length, 0);
  });

  test("one plaque allows one code, even when pressed twice at once", async () => {
    const o = await approved();
    const both = await Promise.all([o.create(), o.create(short(B))]);
    assert.deepEqual(both.map((r) => r.status).sort(), [200, 409]);
    assert.match((await o.create()).body.error, /already has its QR code/);
    assert.equal((await client.query("select 1 from qr_codes")).rows.length, 1);
  });

  test("two plaques allow two codes under the same order, each with its own video", async () => {
    const o = await approved(2);
    assert.equal((await o.create(short(A))).body.order.fulfilment, "permissions_confirmed", "one still to make");
    const { order: after } = (await o.create(short(B))).body;
    assert.deepEqual([after.fulfilment, after.plaque.bought, after.plaque.codes.length], ["qr_created", 2, 2]);
    const [one, two] = after.plaque.codes;
    assert.notEqual(one.id, two.id);
    assert.equal((await scan(one.id)).headers.get("location"), short(A));
    assert.equal((await scan(two.id)).headers.get("location"), short(B));
    assert.equal((await o.create()).status, 409);
    assert.equal((await o.code(one.id, "tested")).body.order.fulfilment, "qr_created", "both must be tested");
    assert.equal((await o.code(two.id, "tested")).body.order.fulfilment, "ready");
  });

  test("deactivate, reactivate and delete", async () => {
    const o = await ready();
    assert.equal((await scan(o.id)).status, 302);
    assert.equal((await o.code(o.id, "delete")).status, 409, "must be deactivated first");
    purged.length = 0;
    await o.code(o.id, "deactivate");
    assert.equal((await scan(o.id)).status, 404);
    await o.code(o.id, "reactivate");
    assert.equal((await scan(o.id)).headers.get("location"), short(A));
    assert.deepEqual(purged, [[`qr-${o.id}`], [`qr-${o.id}`]]);
    await o.code(o.id, "deactivate");
    const r = await o.code(o.id, "delete");
    assert.deepEqual([r.body.order.plaque.codes, r.body.order.fulfilment], [[], "permissions_confirmed"]);
    assert.equal((await scan(o.id)).status, 404);
    assert.ok(!area("site:qr-codes").has(`code/${o.id}`));
    const [row] = (await client.query<any>("select * from qr_codes where id = $1", [o.id])).rows;
    assert.deepEqual([row.status, row.order_id, row.youtube_id, row.checked_at, row.tested_at], ["deleted", null, "", null, null]);
    assert.equal((await o.code(o.id, "reactivate")).status, 404, "gone for good");
    assert.ok((await order(o.ref)).video_permissions, "the order and its permission record stay");
  });

  test("a refunded order's code can be switched off and deleted, but not switched back on or changed", async () => {
    const o = await ready();
    await client.query("update orders set status = 'refunded' where id = $1", [o.ref]);
    assert.equal((await o.code(o.id, "deactivate")).status, 200);
    assert.equal((await o.code(o.id, "reactivate")).status, 409);
    assert.equal((await o.replace(o.id, short(B))).status, 409);
    assert.equal((await o.code(o.id, "delete")).status, 200);
  });

  test("a code can only be changed through its own order", async () => {
    const mine = await ready(), other = await ready();
    assert.equal((await other.code(mine.id, "deactivate")).status, 404);
    assert.equal((await other.replace(mine.id, short(B))).status, 404);
    assert.equal((await scan(mine.id)).headers.get("location"), short(A));
  });

  test("a new video keeps the address, needs checking and must be tested again", async () => {
    const o = await ready();
    assert.equal((await o.replace(o.id, short(B), { checked: false })).status, 400);
    assert.equal((await o.replace(o.id, short(A))).status, 400, "same video");
    const r = await o.replace(o.id, short(B));
    const [code] = r.body.order.plaque.codes;
    assert.deepEqual([code.id, code.testedAt, code.replacementUsedAt, r.body.order.fulfilment], [o.id, null, null, "qr_created"]);
    assert.equal((await scan(o.id)).headers.get("location"), short(B));
  });

  test("after dispatch, one change uses the plaque's free change unless it fixes a fault", async () => {
    const o = await ready();
    await o.step("made"); await admin(`orders/${o.ref}`, "PUT", { fulfilment: "dispatched" });
    const fault = await o.replace(o.id, short(B), { reason: "fault" });
    assert.deepEqual([fault.body.order.plaque.codes[0].replacementUsedAt, fault.body.order.fulfilment], [null, "dispatched"]);
    assert.ok(fault.body.order.plaque.freeReplacementUntil);
    assert.ok((await o.replace(o.id, short(A), { reason: "customer" })).body.order.plaque.codes[0].replacementUsedAt);
  });

  test("if the cache can't be cleared, the admin is told", { timeout: 20000 }, async () => {
    const o = await ready();
    cacheState.failures = 2;
    const r = await o.code(o.id, "deactivate");
    assert.equal(r.body.published, false);
    assert.match(r.body.warnings[0], /Publish again/);
    assert.equal((await admin("qr/publish", "POST", {})).status, 200);
  });
});

describe("emails", () => {
  const plain = (e: any) => [e.html.replace(/&#39;/g, "'"), e.text];

  test("a replacement request goes to the customer once, says why, and says the clock hasn't started", async () => {
    const o = await paidOrder();
    await o.step("received");
    assert.equal((await o.step("reject", { reason: "constructor" })).status, 400);
    assert.equal((await o.step("reject")).status, 400);
    assert.equal(emails.length, 0);
    for (const [reason, says] of [["too_long", /longer than 40 seconds/], ["children", /someone under 18/], ["unsuitable", /isn't suitable/], ["unusable", /couldn't be used properly/]] as const) {
      emails = [];
      await new Promise((r) => setTimeout(r, 2));
      const r = await o.step("reject", { reason, note: "The <b>sound</b> was fine" });
      assert.equal(r.body.email, "sent");
      assert.equal(emails.length, 1);
      assert.deepEqual(emails[0].to, [(await order(o.ref)).email]);
      assert.match(emails[0].subject, new RegExp(o.ref));
      for (const part of plain(emails[0])) {
        assert.match(part, says);
        assert.match(part, /7 working days for making your plaque haven't started/);
        assert.ok(part.includes(DISPATCH));
      }
      assert.ok(emails[0].html.includes("The &lt;b&gt;sound&lt;/b&gt; was fine"));
      assert.ok(emails[0].text.includes(videoWhatsAppUrl(o.ref)));
      assert.equal((await o.step("reject", { reason })).status, 409, "a second press does nothing");
      assert.equal(emails.length, 1);
      await o.step("received");
    }
  });

  test("a replacement request that fails is retried, but not once a new video has arrived", async () => {
    const o = await paidOrder();
    await o.step("received");
    resendDown = true;
    assert.equal((await o.step("reject", { reason: "too_long" })).body.email, "failed");
    resendDown = false;
    await client.exec("update order_emails set updated_at = now() - interval '1 hour'");
    await o.step("received");
    await retryOrderEmails();
    assert.equal(emails.length, 0);
    await o.step("undo"); await client.query("update orders set fulfilment = 'video_replacement' where id = $1", [o.ref]);
    await retryOrderEmails();
    assert.equal(emails.length, 1);
  });

  test("nothing is sent for receiving, approving, creating, testing or making", async () => {
    const o = await ready();
    await o.step("made");
    assert.equal(emails.length, 0);
  });

  test("dispatch saves the tracking number and emails it; without one the email still goes", async () => {
    for (const number of ["AB123456789GB", ""]) {
      emails = [];
      const o = await ready();
      await o.step("made");
      const r = await admin(`orders/${o.ref}`, "PUT", { fulfilment: "dispatched", tracking: { carrier: number ? "Royal Mail" : "", number, url: "" } });
      assert.deepEqual([r.body.dispatchEmail, r.body.order.fulfilment, r.body.order.tracking.number], ["sent", "dispatched", number]);
      assert.equal(emails.length, 1);
      for (const part of plain(emails[0])) assert.equal(/Tracking number/i.test(part), !!number);
      if (number) assert.ok(emails[0].html.includes(number) && emails[0].text.includes(number));
    }
  });

  test("the confirmation explains how to send the video and when the 7 working days start", async () => {
    const o = await paidOrder(2);
    await sendPaidOrderEmails(o.ref, { pence: 6400, currency: "gbp" });
    const [customer, owner] = emails, link = videoWhatsAppUrl(o.ref);
    assert.ok(customer.html.includes(link.replace(/&/g, "&amp;")) && customer.text.includes(link));
    assert.ok(decodeURIComponent(link).endsWith(`My order reference is: ${o.ref}`));
    for (const part of plain(customer)) for (const says of [/2 videos on WhatsApp within 14 days/, /40 seconds/, /under 18/, /Unlisted isn't private/, /up to 7 working days to make, starting once I've approved your video/, /Delivery is additional to production time/]) assert.match(part, says);
    assert.ok(!customer.html.includes("workshop queue"));
    assert.ok(!owner.html.includes("wa.me"));
  });

  test("an ordinary confirmation is as before, and a weekly plaque's adds only its production and delivery times", async () => {
    for (const id of ["christmas-led-lamp", "weekday-plaque"]) {
      emails = [];
      const { body } = await checkout([{ id, qty: 1 }]);
      await client.query("update orders set status = 'paid', paid_at = now() where id = $1", [body.ref]);
      await sendPaidOrderEmails(body.ref);
      assert.match(emails[0].html, /workshop queue/);
      assert.ok(!/wa\.me|WhatsApp|SEND ME YOUR VIDEO/.test(emails[0].text));
      for (const part of plain(emails[0])) for (const says of [WEEKLY_PRODUCTION, WORKING_DAYS, DISPATCH]) assert.equal(part.includes(says), id === "weekday-plaque");
      assert.ok(!emails[1].text.includes(WEEKLY_PRODUCTION));
    }
  });

  test("the emails and the product page use the same WhatsApp number", () => {
    const numbers = [...readFileSync(new URL("../assets/js/main.js", import.meta.url), "utf8").matchAll(/wa\.me\/(\d+)/g)].map((m) => m[1]);
    assert.ok(numbers.length >= 2 && numbers.every((x) => x === WHATSAPP_NUMBER));
  });
});

test("the legal pages match how the plaques work", () => {
  const page = (f: string) => readFileSync(new URL(`../${f}.html`, import.meta.url), "utf8");
  for (const f of ["terms", "delivery-returns"]) {
    assert.match(page(f), /takes up to 7 working days to make, starting once I've approved your video and received the required permissions/);
    assert.match(page(f), /up to 5 working days to make/);
    assert.ok(page(f).includes(DISPATCH), f);
  }
  assert.match(page("terms"), /one of five videos chosen by me/);
  assert.match(page("terms"), /one free change of video for each personalised plaque, for any reason, if you ask within 12 months of dispatch/);
  for (const f of ["terms", "privacy"]) assert.match(page(f), /withdraw this permission at any time/);
  for (const f of ["terms", "privacy", "delivery-returns", "checkout"]) assert.ok(!/one of four|each Monday|private label/.test(page(f)), f);
});

test("production and delivery are described separately, with the same wording everywhere", () => {
  const read = (f: string) => readFileSync(new URL(`../${f}`, import.meta.url), "utf8");
  const main = read("assets/js/main.js"), adminJs = read("assets/js/admin.js");
  for (const note of [PERSONALISED_NOTE, WEEKLY_NOTE]) {
    assert.ok(note.length <= 200, "fits the product's delivery note");
    assert.ok(adminJs.includes(`"${note}"`), "the admin suggests the same note");
  }
  assert.ok(main.includes(PRODUCTION) && main.includes(DISPATCH));
  for (const f of [main, read("terms.html"), read("delivery-returns.html").replace("your weekly", "Your weekly")]) assert.ok(f.includes(WEEKLY_PRODUCTION) || f.includes(WEEKLY_PRODUCTION.slice(5)));
  const policy = /You can't change the video yourself, so please contact me first\..*?I won't charge you anything unless you agree\./s;
  const said = (f: string) => policy.exec(f)![0].replace(/\n\s*/g, "").replace(/" \+"/g, "");
  assert.equal(said(main), said(read("terms.html")), "the product page and Terms state the same policy");
  for (const says of [/one free change of video for each personalised plaque before it's dispatched\. This is separate from your free change after dispatch/, /within 14 days of asking/, /7 days after the reminder/, /keep any right you had to cancel/, /one free change of video for each personalised plaque, for any reason, if you ask within 12 months of dispatch/, /at my discretion and I may decline it/, /tell you any price, and any new delivery date, before you decide/]) assert.match(said(main), says);
  assert.match(adminJs, /at your discretion, so you can decline it/);
  assert.match(adminJs, /Finish making by /);
  for (const f of ["assets/js/main.js", "assets/js/admin.js", "netlify/lib/plaques.ts", "netlify/lib/email-templates.ts", "netlify/lib/qr-admin.ts", "terms.html", "delivery-returns.html", "checkout.html", "basket.html"]) {
    assert.ok(!/made and delivered|making and deliver|deliver by |free replacement/i.test(read(f)), f);
  }
});

test("one free change belongs to each plaque, not to the order", async () => {
  const o = await paidOrder(2);
  await o.step("received"); await o.step("approve", { checked: true });
  await o.create(short(A)); const made = await o.create(short(B));
  const [one, two] = made.body.order.plaque.codes.map((c: any) => c.id);
  for (const id of [one, two]) await o.code(id, "tested");
  await o.step("made"); await admin(`orders/${o.ref}`, "PUT", { fulfilment: "dispatched" });
  const r = await o.replace(one, short("CCCCCCCCCC3"), { reason: "customer" });
  assert.deepEqual(r.body.order.plaque.codes.map((c: any) => [c.id, !!c.replacementUsedAt]), [[one, true], [two, false]]);
  assert.equal((await scan(one)).headers.get("location"), short("CCCCCCCCCC3"), "same address, new video");
});

describe("weekly plaque production", () => {
  async function weekly(items = [{ id: "weekday-plaque", qty: 2 }], permissions?: object) {
    const { body } = await checkout(items, permissions);
    return { ref: body.ref as string, pay: (at: string) => client.query("update orders set status = 'paid', paid_at = $2 where id = $1", [body.ref, at]) };
  }
  const shown = async (ref: string) => (await admin("orders")).body.orders.find((o: any) => o.ref === ref);

  test("the 5 working days start when the order is paid, not when it is placed", async () => {
    const o = await weekly();
    assert.equal((await shown(o.ref)).weekly.productionDue, null, "not started while unpaid");
    for (const [paid, due] of [
      ["2027-02-01 09:00:00", "2027-02-08"], // Monday
      ["2027-02-05 17:00:00", "2027-02-12"], // Friday
      ["2026-12-23 10:00:00", "2027-01-04"], // Christmas Day, Boxing Day (moved) and New Year's Day
      ["2027-03-24 10:00:00", "2027-04-02"], // Good Friday and Easter Monday
    ]) {
      await o.pay(paid);
      const w = (await shown(o.ref)).weekly;
      assert.deepEqual([w.bought, w.productionDue], [2, due], paid);
    }
    assert.equal(WEEKLY_DAYS, 5);
    assert.ok(!/weekly/.test(stripeForms.join()), "Stripe is sent nothing new");
  });

  test("it ends when marked as made, which ordinary orders don't have", async () => {
    const o = await weekly(); await o.pay("2027-02-01 09:00:00");
    for (const f of ["processing", "made", "dispatched", "completed"]) assert.equal((await admin(`orders/${o.ref}`, "PUT", { fulfilment: f })).body.order.fulfilment, f);
    assert.equal(emails.length, 1, "only the dispatch email");
    const lamp = await weekly([{ id: "christmas-led-lamp", qty: 1 }]); await lamp.pay("2027-02-01 09:00:00");
    assert.equal((await admin(`orders/${lamp.ref}`, "PUT", { fulfilment: "made" })).status, 400);
    assert.ok(!("weekly" in (await shown(lamp.ref))));
  });

  test("ordered with a personalised plaque, each has its own clock and they are sent together", async () => {
    const o = await weekly([{ id: "video-plaque", qty: 1 }, { id: "weekday-plaque", qty: 1 }], AGREED); await o.pay("2027-02-01 09:00:00");
    const seen = await shown(o.ref);
    assert.deepEqual([seen.weekly.productionDue, seen.plaque.productionStartedAt, seen.plaque.bought], ["2027-02-08", null, 1]);
    assert.equal((await admin(`orders/${o.ref}`, "PUT", { fulfilment: "made" })).status, 409, "still follows the personalised steps");
    await client.query("update orders set paid_at = now() where id = $1", [o.ref]);
    await sendPaidOrderEmails(o.ref);
    assert.ok(emails[0].text.includes(SENT_TOGETHER));
  });
});

describe("changing the video", () => {
  const C = "CCCCCCCCCC3";
  test("before dispatch: goes back through approval, restarts the clock, and doesn't use the free change", async () => {
    for (const made of [false, true]) {
      const o = await ready();
      if (made) await o.step("made");
      emails = [];
      const r = await o.step("change");
      assert.deepEqual([r.status, r.body.order.fulfilment, r.body.order.plaque.productionStartedAt, r.body.order.plaque.codes[0].testedAt], [200, "video_replacement", null, null]);
      assert.equal(emails.length, 0);
      assert.equal((await o.step("made")).status, 409, "production can't go on yet");
      assert.equal((await admin(`orders/${o.ref}`, "PUT", { fulfilment: "dispatched" })).status, 409, "nor can it be sent");
      await o.step("received");
      assert.equal((await o.step("approve")).status, 400, "the new video must be checked too");
      assert.ok((await o.step("approve", { checked: true })).body.order.plaque.productionStartedAt);
      const saved = await o.replace(o.id, short(C));
      assert.deepEqual([saved.body.order.plaque.codes[0].id, saved.body.order.plaque.codes[0].replacementUsedAt], [o.id, null]);
      assert.equal((await scan(o.id)).headers.get("location"), short(C), "same address, new video");
      assert.equal((await o.code(o.id, "tested")).body.order.fulfilment, "ready");
      await o.step("made"); await admin(`orders/${o.ref}`, "PUT", { fulfilment: "dispatched" });
      assert.equal((await order(o.ref)).fulfilment, "dispatched");
      assert.ok((await o.replace(o.id, short(B), { reason: "customer" })).body.order.plaque.codes[0].replacementUsedAt, "the free change was still there after dispatch");
      assert.equal((await o.step("change")).status, 409, "only before dispatch");
    }
  });

  test("a change more than 12 months after dispatch isn't recorded as the free one", async () => {
    const o = await ready();
    await o.step("made"); await admin(`orders/${o.ref}`, "PUT", { fulfilment: "dispatched" });
    await client.query("update orders set fulfilment_updated_at = now() - interval '13 months' where id = $1", [o.ref]);
    assert.equal((await o.replace(o.id, short(C), { reason: "customer" })).status, 400, "it must be agreed first");
    assert.equal((await o.replace(o.id, short(C), { reason: "customer", agreed: true })).body.order.plaque.codes[0].replacementUsedAt, null);
  });
});

describe("latest delivery dates", () => {
  const at = (s: string) => new Date(s);

  test("30 calendar days, with the last working day before a weekend or bank holiday", () => {
    for (const [from, latest, workingDay] of [
      ["2027-02-01T09:00:00Z", "2027-03-03", "2027-03-03"], // a Wednesday
      ["2027-02-04T09:00:00Z", "2027-03-06", "2027-03-05"], // a Saturday
      ["2027-02-05T09:00:00Z", "2027-03-07", "2027-03-05"], // a Sunday
      ["2027-02-24T09:00:00Z", "2027-03-26", "2027-03-25"], // Good Friday
      ["2027-02-27T09:00:00Z", "2027-03-29", "2027-03-25"], // Easter Monday: back past the whole weekend
      ["2027-04-03T09:00:00Z", "2027-05-03", "2027-04-30"], // early May bank holiday
      ["2026-11-28T09:00:00Z", "2026-12-28", "2026-12-24"], // Boxing Day moved to Monday
      ["2027-11-28T09:00:00Z", "2027-12-28", "2027-12-24"], // Christmas Day and Boxing Day both moved
      ["2026-12-02T09:00:00Z", "2027-01-01", "2026-12-31"], // New Year's Day
      ["2027-06-30T23:30:00Z", "2027-07-31", "2027-07-30"], // already 1 July in the UK
      ["2028-01-30T09:00:00Z", "2028-02-29", "2028-02-29"], // leap day
    ]) assert.deepEqual([deliveryDue(at(from)).latest, deliveryDue(at(from)).workingDay], [latest, workingDay], from);
    const from = at("2027-02-01T09:00:00Z");
    assert.equal(deliveryDue(from, at("2027-03-03T23:59:00Z")).passed, false, "all of the last day counts");
    assert.equal(deliveryDue(from, at("2027-03-04T00:01:00Z")).passed, true);
  });

  test("making and normal delivery always fit inside the 30 days, whatever day they start", () => {
    for (let t = Date.UTC(2026, 11, 1, 12); t < Date.UTC(2036, 0, 1); t += 86400000) {
      const from = new Date(t), { workingDay } = deliveryDue(from);
      assert.ok(workingDaysAfter(from, 7 + 4) <= workingDay && workingDaysAfter(from, 5 + 4) <= workingDay, from.toISOString());
    }
  });

  test("24 months from dispatch, to the end of the UK day", () => {
    assert.equal(availableUntil(at("2027-01-10T12:00:00Z")).toISOString(), "2029-01-10T23:59:59.999Z");
    assert.equal(availableUntil(at("2027-07-10T12:00:00Z")).toISOString(), "2029-07-10T22:59:59.999Z");
  });

  const shown = async (ref: string) => (await admin("orders")).body.orders.find((o: any) => o.ref === ref);
  async function buy(ids: string[]) {
    const { body } = await checkout(ids.map((id) => ({ id, qty: 1 })), AGREED);
    await client.query("update orders set status = 'paid', paid_at = '2027-02-01 09:00:00' where id = $1", [body.ref]);
    return body.ref as string;
  }

  test("weekly plaques count from payment; a personalised plaque and all that's sent with it from approval", async () => {
    assert.equal((await shown(await buy(["weekday-plaque", "christmas-led-lamp"]))).weekly.deliveryDue.latest, "2027-03-03");
    const both = await buy(["weekday-plaque", "video-plaque"]);
    assert.deepEqual([(await shown(both)).weekly.deliveryDue, (await shown(both)).plaque.deliveryDue], [null, null], "not until the video is approved");
    await client.query("update orders set production_started_at = '2027-02-10 09:00:00', fulfilment = 'permissions_confirmed' where id = $1", [both]);
    assert.equal((await shown(both)).plaque.deliveryDue.latest, "2027-03-12");
    const lamp = await shown(await buy(["christmas-led-lamp"]));
    assert.ok(!("weekly" in lamp) && !("plaque" in lamp), "ordinary orders show nothing new");
  });

  test("the confirmation emails give the right latest date for each kind of order", async () => {
    for (const [ids, says, not] of [
      [["weekday-plaque"], [WEEKLY_LATEST, "That's "], [LATEST, "Everything in this order"]],
      [["weekday-plaque", "christmas-led-lamp"], [WEEKLY_LATEST, "Everything in this order is sent together"], [LATEST]],
      [["video-plaque"], [LATEST], [WEEKLY_LATEST, SENT_TOGETHER]],
      [["video-plaque", "christmas-led-lamp"], [LATEST, SENT_TOGETHER, "The same latest delivery date applies to all of it"], [WEEKLY_LATEST]],
      [["video-plaque", "weekday-plaque"], [LATEST, SENT_TOGETHER, "The latest delivery date for the whole order is 30 days after I approve your video"], [WEEKLY_LATEST]],
      [["christmas-led-lamp"], [], [LATEST, WEEKLY_LATEST, "30 days", "sent together"]],
    ] as const) {
      emails = [];
      const ref = await buy([...ids]);
      await client.query("update orders set paid_at = now() where id = $1", [ref]);
      await sendPaidOrderEmails(ref);
      for (const part of [emails[0].text, emails[0].html.replace(/&#39;/g, "'")]) {
        for (const s of says) assert.ok(part.includes(s), `${ids}: ${s}`);
        for (const s of not) assert.ok(!part.includes(s), `${ids}: not ${s}`);
      }
    }
  });
});

describe("the free change before dispatch", () => {
  const C = "CCCCCCCCCC3";
  const back = (ref: string, days: number, path: string) => client.query(
    `update orders set plaque_log = jsonb_set(plaque_log, '{pending,${path}}', to_jsonb((now() - interval '${days} days')::text)) where id = $1`, [ref]);
  const plaque = async (ref: string) => (await admin("orders")).body.orders.find((o: any) => o.ref === ref).plaque;

  test("the first is free; another must have been agreed; each plaque in the order has one", async () => {
    const o = await ready();
    assert.equal((await plaque(o.ref)).changesUsed, 0);
    assert.equal((await o.step("change")).body.order.plaque.changesUsed, 1);
    await o.step("received"); await o.step("approve", { checked: true });
    assert.equal((await o.step("change")).status, 400);
    assert.equal((await o.step("change", { agreed: "yes" })).status, 400);
    assert.equal((await plaque(o.ref)).changesUsed, 1, "nothing recorded");
    assert.equal((await o.step("change", { agreed: true })).body.order.plaque.changesUsed, 2);
    const two = await approved(2);
    for (const used of [1, 2]) {
      assert.equal((await two.step("change")).body.order.plaque.changesUsed, used);
      await two.step("received"); await two.step("approve", { checked: true });
    }
    assert.equal((await two.step("change")).status, 400);
  });

  test("videos that can't be used never count, and the original approval date is kept", async () => {
    const o = await approved(), first = (await plaque(o.ref)).firstApprovedAt;
    assert.ok(first);
    await new Promise((r) => setTimeout(r, 5));
    await o.step("reject", { reason: "unusable" });
    assert.deepEqual([(await plaque(o.ref)).changesUsed, (await plaque(o.ref)).lastApprovedAt], [0, null], "a refused video can't be fallen back on");
    await o.step("received"); await o.step("approve", { checked: true });
    const p = await plaque(o.ref);
    assert.equal(p.firstApprovedAt, first);
    assert.ok(new Date(p.productionStartedAt) > new Date(first), "the current clock is separate");
  });

  test("after 14 days a reminder can be sent once, then after 7 more the last approved video can be used", async () => {
    const o = await ready(), approvedAt = (await plaque(o.ref)).lastApprovedAt;
    await o.step("change");
    emails = [];
    assert.equal((await o.step("remind")).status, 409, "too soon");
    assert.equal((await o.step("continue", { checked: true })).status, 409);
    await back(o.ref, 14, "at");
    assert.equal((await o.step("remind")).status, 409, "all of day 14 counts");
    await back(o.ref, 15, "at");
    assert.equal((await plaque(o.ref)).pending.canRemind, true);
    assert.equal((await o.step("continue", { checked: true })).status, 409, "not without the reminder");
    // Orders paid on this site are emailed
    const r = await o.step("remind");
    assert.equal(r.body.email, "sent");
    assert.equal(emails.length, 1);
    assert.match(emails[0].subject, /^Reminder: please send your new video/);
    for (const part of [emails[0].text, emails[0].html.replace(/&#39;/g, "'")]) assert.match(part, /finish your order using the last video I approved, as long as I still have permission to use it/);
    assert.equal((await o.step("remind")).status, 409, "once only");
    await back(o.ref, 7, "remindedAt");
    assert.equal((await o.step("continue", { checked: true })).status, 409, "all of day 7 counts");
    await back(o.ref, 8, "remindedAt");
    assert.equal((await plaque(o.ref)).pending.canContinue, true);
    assert.equal((await o.step("continue")).status, 400, "permission must be confirmed");
    const done = (await o.step("continue", { checked: true })).body.order;
    assert.deepEqual([done.fulfilment, done.plaque.pending, done.plaque.changesUsed, done.plaque.lastApprovedAt, done.plaque.firstApprovedAt], ["qr_created", null, 1, approvedAt, approvedAt]);
    assert.ok(Date.now() - Date.parse(done.plaque.productionStartedAt) < 60000, "the clock starts again today");
    assert.equal((await scan(o.id)).headers.get("location"), short(A), "same code, same video");
    assert.equal((await o.code(o.id, "tested")).body.order.fulfilment, "ready", "and it's tested again");
  });

  test("a new video that can't be used gives the customer a fresh reminder and 7 days", async () => {
    const o = await ready();
    await o.step("change"); await back(o.ref, 15, "at"); await o.step("remind"); await back(o.ref, 8, "remindedAt");
    await o.step("received"); await o.step("reject", { reason: "too_long" });
    const p = await plaque(o.ref);
    assert.deepEqual([p.pending.remindedAt, p.pending.canContinue, p.pending.canRemind, p.changesUsed], [null, false, true, 1]);
    assert.ok(p.lastApprovedAt, "the earlier approved video can still be used");
  });

  test("with no approved video there's nothing to continue with", async () => {
    const o = await paidOrder();
    await o.step("received"); await o.step("change"); await back(o.ref, 15, "at");
    emails = [];
    await o.step("remind");
    assert.match(emails[0].text, /I haven't approved a video for this order yet/);
    await back(o.ref, 8, "remindedAt");
    assert.equal((await o.step("continue", { checked: true })).status, 409);
  });

  test("an order that was already late says so, even after the clock starts again", async () => {
    for (const how of ["change", "reject"]) {
      const o = await approved();
      await client.query("update orders set production_started_at = now() - interval '40 days' where id = $1", [o.ref]);
      const due = (await plaque(o.ref)).deliveryDue;
      assert.equal(due.passed, true);
      await o.step(how, { reason: "unusable" });
      await o.step("received"); await o.step("approve", { checked: true });
      const p = await plaque(o.ref);
      assert.deepEqual([p.missedDelivery, p.deliveryDue.passed], [due.latest, false], how);
    }
    const onTime = await approved(); await onTime.step("change");
    assert.equal((await plaque(onTime.ref)).missedDelivery, null);
  });

  test("an order approved before these records existed can still go ahead with its approved video", async () => {
    const o = await ready();
    await client.query("update orders set plaque_log = null where id = $1", [o.ref]);
    const p = (await o.step("change")).body.order.plaque;
    assert.ok(p.firstApprovedAt && p.lastApprovedAt);
  });

  test("undo puts back exactly what was there", async () => {
    const o = await ready(), before = await plaque(o.ref);
    await o.step("change");
    let r = (await o.step("undo")).body.order;
    assert.deepEqual([r.fulfilment, r.plaque.changesUsed, r.plaque.pending, r.plaque.productionStartedAt], ["qr_created", 0, null, before.productionStartedAt], "same clock; the code is tested again");
    await o.step("change"); await o.step("received");
    r = (await o.step("undo")).body.order;
    assert.deepEqual([r.fulfilment, !!r.plaque.pending], ["video_replacement", true], "still waiting for the changed video");
    const a = await approved();
    r = (await a.step("undo")).body.order;
    assert.deepEqual([r.fulfilment, r.plaque.firstApprovedAt], ["video_received", null], "a mistaken approval leaves no date");
  });
});

describe("changing the video after dispatch", () => {
  const ids = ["CCCCCCCCCC3", B, A, "DDDDDDDDDD4", "EEEEEEEEEE5"];
  async function sent(monthsAgo = 0) {
    const o = await ready();
    await o.step("made"); await admin(`orders/${o.ref}`, "PUT", { fulfilment: "dispatched" });
    if (monthsAgo) await client.query(`update orders set fulfilment_updated_at = now() - interval '${monthsAgo} months' where id = $1`, [o.ref]);
    return o;
  }
  const codeOf = (r: any) => r.body.order.plaque.codes[0];

  test("a reason is needed and recorded with the date", async () => {
    const o = await sent();
    for (const reason of [undefined, "", "other", true]) assert.equal((await o.replace(o.id, short(B), { reason })).status, 400);
    assert.equal((await scan(o.id)).headers.get("location"), short(A), "nothing changed");
    await o.replace(o.id, short(ids[0]), { reason: "fault" });
    const c = codeOf(await o.replace(o.id, short(B), { reason: "content" }));
    assert.deepEqual(c.changes.map((h: any) => [h.reason, !!h.usedFree, !!h.at]), [["fault", false, true], ["content", true, true]]);
    assert.equal(c.id, o.id, "same QR code");
  });

  test("a fault is always free, with nothing to agree, however late and however often", async () => {
    for (const months of [0, 13, 30]) {
      const o = await sent(months);
      for (const v of ids.slice(0, 2)) {
        const r = await o.replace(o.id, short(v), { reason: "fault" });
        assert.deepEqual([r.status, codeOf(r).replacementUsedAt], [200, null]);
      }
    }
  });

  test("removed for its content: uses the free change, then needs an agreed charge of no more than £5", async () => {
    const o = await sent();
    assert.ok(codeOf(await o.replace(o.id, short(B), { reason: "content" })).replacementUsedAt);
    assert.equal((await o.replace(o.id, short(ids[0]), { reason: "content" })).status, 400);
    const r = await o.replace(o.id, short(ids[0]), { reason: "content", agreed: true });
    assert.deepEqual([r.status, r.body.order.plaque.contentCharge], [200, "£5"]);
    const late = await sent(13);
    assert.equal((await late.replace(late.id, short(B), { reason: "content" })).status, 400, "the free change has expired");
    assert.equal(codeOf(await late.replace(late.id, short(B), { reason: "content", agreed: true })).replacementUsedAt, null);
  });

  test("a video Rogers Made removed: the code is switched off, takes a new video on the same terms, and works again", async () => {
    const o = await sent(13); // the free change has expired, but it's within 24 months
    await o.code(o.id, "deactivate");
    assert.equal((await scan(o.id)).status, 404);
    assert.equal((await o.replace(o.id, short(B), { reason: "content" })).status, 400, "the charge must be agreed first");
    assert.equal((await o.replace(o.id, short(B), { reason: "content", agreed: true })).status, 200);
    assert.equal((await scan(o.id)).status, 404, "still off until switched back on");
    await o.code(o.id, "reactivate");
    assert.equal((await scan(o.id)).headers.get("location"), short(B), "same QR code, new video");
    const mistake = await sent();
    await mistake.code(mistake.id, "deactivate");
    const c = codeOf(await mistake.replace(mistake.id, short(B), { reason: "fault" }));
    assert.deepEqual([c.replacementUsedAt, c.changes[0].reason], [null, "fault"], "removed in error: free, and the free change is kept");
  });

  test("something Rogers Made should have spotted at approval: free, keeps the free change and the QR code, even after the free change has gone", async () => {
    const fresh = await sent();
    await fresh.code(fresh.id, "deactivate");
    const r = await fresh.replace(fresh.id, short(B), { reason: "fault" }); // nothing to agree, so nothing to charge
    assert.deepEqual([r.status, codeOf(r).id, codeOf(r).replacementUsedAt], [200, fresh.id, null]);
    await fresh.code(fresh.id, "reactivate");
    assert.equal((await scan(fresh.id)).headers.get("location"), short(B));
    assert.ok(codeOf(await fresh.replace(fresh.id, short(ids[0]), { reason: "customer" })).replacementUsedAt, "the free change was still there to use");
    const later = await fresh.replace(fresh.id, short(A), { reason: "fault" });
    assert.deepEqual([later.status, codeOf(later).changes.at(-1).usedFree], [200, undefined], "still free once it has been used");
  });

  test("the 24-month date is shown, and saving tracking again doesn't move it", async () => {
    const o = await sent(6);
    const shown = async () => (await admin("orders")).body.orders.find((x: any) => x.ref === o.ref).plaque;
    const before = await shown();
    assert.ok(before.availableUntil > before.freeReplacementUntil);
    await admin(`orders/${o.ref}`, "PUT", { fulfilment: "dispatched", tracking: { carrier: "Evri", number: "1", url: "" } });
    assert.deepEqual([(await shown()).availableUntil, (await shown()).freeReplacementUntil], [before.availableUntil, before.freeReplacementUntil]);
  });

  test("deleting a code also deletes its record of changes", async () => {
    const o = await sent();
    await o.replace(o.id, short(B), { reason: "content" });
    await o.code(o.id, "deactivate"); await o.code(o.id, "delete");
    assert.equal((await client.query<any>("select changes from qr_codes where id = $1", [o.id])).rows[0].changes, null);
  });
});

test("the agreed wording is the same on every page, and £5 is the only charge named", () => {
  const read = (f: string) => readFileSync(new URL(`../${f}`, import.meta.url), "utf8");
  const main = read("assets/js/main.js"), terms = read("terms.html"), delivery = read("delivery-returns.html");
  assert.ok(main.includes(LATEST) && main.includes(WEEKLY_LATEST));
  assert.ok(delivery.includes(LATEST.replace("receive it", "receive your plaque")) && delivery.includes(WEEKLY_LATEST.replace("receive it", "receive your plaque")));
  const late = (f: string) => /I'll tell you as soon as I can and offer you a new date\..*?in addition to your other legal rights\./s.exec(f)![0];
  assert.equal(late(terms), late(delivery));
  for (const start of ["If the cause is something in your video,", "If I should have spotted the problem when I approved your video,", "If the cause is anything else,", "When I can refuse a new video.", "If your plaque can't be put right"]) {
    const item = (f: string) => new RegExp(`<li><strong>${start}.*?</li>`, "s").exec(f)![0].replace(/ After the 24 months, it's a further change.*?below\./, "");
    assert.equal(item(main), item(terms), start);
  }
  for (const f of [main, terms]) assert.match(f, /charge no more than £5\. I'll tell you the charge first, and I won't go ahead or charge you unless you agree/);
  for (const f of [main, terms, delivery, read("checkout.html")]) assert.ok(!/time (is|shall|will) not (be )?of the essence|estimates only|not liable|no refund|no liability/i.test(f));
});

test("removal by YouTube and by Rogers Made is treated the same everywhere", () => {
  const read = (f: string) => readFileSync(new URL(`../${f}`, import.meta.url), "utf8");
  const main = read("assets/js/main.js"), terms = read("terms.html"), adminJs = read("assets/js/admin.js");
  const pages = [main, terms, adminJs, read("delivery-returns.html"), read("privacy.html"), read("checkout.html"), read("netlify/lib/email-templates.ts")];
  for (const f of [main, terms]) {
    for (const says of [
      "<strong>If your video is removed or restricted.</strong> This applies if YouTube removes or restricts your video, or if I remove it because it breaks the rules for videos on this page.",
      "The same terms apply whether YouTube or I removed it, unless I should have spotted the problem when I approved your video, as explained in the next point.",
      "that's my mistake. This means something that was already visible and that I could reasonably have identified, such as a child in the background. You can send a suitable new video for the same QR code, completely free, and it won't count as your free change.",
      "a mistake by me, including removing your video in error, I'll put it right at no cost to you, and it won't count as your free change",
      "Replacing a video that YouTube or I removed because of its content does count as your free change, unless I should have spotted the problem when I approved it.",
      "a video that YouTube or I have removed because of its content within 24 months of dispatch",
      "or while a video that has been removed or restricted is being put right or replaced",
    ]) assert.ok(f.includes(says), says);
  }
  assert.match(terms, /Your QR code isn't deleted, so you can send a suitable new video for it\. Before dispatch, this is free\./);
  assert.match(terms, /If I switched the code off because of something in your video, <strong>If your video is removed or restricted<\/strong> applies instead/);
  assert.match(adminJs, /"content", "Removed because of its content, and I couldn't have spotted it when I approved it"/);
  assert.match(adminJs, /"fault", "A fault, my mistake \(including something I should have spotted\)/);
  assert.match(adminJs, /anything already visible that you should reasonably have spotted when you approved the video<\/strong>, such as a child in the background\. Accept a suitable replacement for the same QR code and don't charge/);
  assert.match(adminJs, /This includes a video you removed in error/);
  for (const f of pages) {
    assert.ok(!/Where appropriate, I'll let you|If YouTube removes or restricts your video<|video that YouTube has removed/.test(f), "no wording left that covers only YouTube");
  }
  const productPage = main.slice(main.indexOf("function qrPlaqueHtml"), main.indexOf("/* ---------- Share product"));
  for (const f of [terms, productPage]) assert.deepEqual([...f.matchAll(/£[\d.]*\d/g)].map((m) => m[0]), ["£5"], "£5 is the only charge named");
});

test("the checkout's tick boxes show a tick: the form styling that hides it is undone for them", () => {
  const css = readFileSync(new URL("../assets/css/styles.css", import.meta.url), "utf8");
  const html = readFileSync(new URL("../checkout.html", import.meta.url), "utf8");
  // Text boxes lose the browser's own drawing. On a tick box that is the tick itself.
  assert.match(css, /\.field input,[^}]*appearance: none/);
  const rule = /\.qr-confirm input\[type="checkbox"\] \{([^}]*)\}/.exec(css)?.[1] || "";
  assert.match(rule, /[^-]appearance: auto;/);
  assert.match(rule, /padding: 0;/);
  // Every tick box on the page is inside a block that rule covers
  const boxes = html.split('type="checkbox"').slice(0, -1);
  assert.equal(boxes.length, 5);
  for (const before of boxes) assert.match(before.slice(before.lastIndexOf('<div class="field')), /^<div class="field full qr-confirm[ "]/);
});
