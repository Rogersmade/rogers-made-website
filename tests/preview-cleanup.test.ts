// Preview customer-data clean-up (netlify/lib/preview-cleanup.ts).
// Proves it only writes when BOTH locks agree (Netlify says unpublished Deploy Preview,
// and the database reports a valid branch ID that isn't the live database's), that in
// Stage 1 (live branch ID not pinned yet) it never runs anywhere, that it replaces only
// the specified customer fields, is transactional, runs once, and never emails or calls
// Stripe. Every customer below is made up. Run with: npm test
import { afterEach, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { client } from "./support/test-db.ts";
import {
  BRANCH_ID, MARKER_KEY, PRODUCTION_DB_BRANCH_ID, lastCleanupOutcome, runPreviewCleanup,
} from "../netlify/lib/preview-cleanup.ts";
import adminApi from "../netlify/functions/admin-api.mts";
import createCheckout from "../netlify/functions/create-checkout.mts";

const SITE = "https://rogersmade.co.uk";
const LIVE_DB = "br-live-database-0001"; // stand-in for the pinned live branch ID
const PREVIEW_DB = "br-preview-copy-0002"; // what a preview's own database reports
const PREVIEW = { context: "deploy-preview", published: false, id: "6b14preview" };

const NOT_A_PREVIEW: Record<string, unknown> = {
  "live site": { context: "production", published: true, id: "live" },
  "older (unpublished) production deploy": { context: "production", published: false, id: "old-prod" },
  "branch deploy": { context: "branch-deploy", published: false, id: "branch" },
  "local development": { context: "dev", published: false, id: "" },
  "local development with a deploy id": { context: "dev", published: false, id: "dev-1" },
  "unknown context": { context: "something-new", published: false, id: "x" },
  "no deploy information": undefined,
  "deploy information without a context": { published: false, id: "x" },
  "a published deploy preview": { context: "deploy-preview", published: true, id: "x" },
  "a deploy preview without a published flag": { context: "deploy-preview", id: "x" },
  "a deploy preview without an id": { context: "deploy-preview", published: false },
  "a deploy preview with an empty id": { context: "deploy-preview", published: false, id: "  " },
  "a look-alike context (capitals)": { context: "Deploy-Preview", published: false, id: "x" },
  "a look-alike context (spaces)": { context: " deploy-preview ", published: false, id: "x" },
};

const runAs = (deploy: unknown) => {
  (globalThis as any).Netlify = deploy === undefined ? undefined : { context: { deploy } };
};
const setDbBranch = (id: string | null) =>
  client.exec(id === null ? "reset neon.branch_id" : `set neon.branch_id = '${id}'`);

// No network at all, apart from the admin login check (Netlify Identity stand-in) and,
// for the checkout test only, creating the Stripe test session. Everything is recorded.
let network: string[] = [];
let allowCheckoutSession = false;
globalThis.fetch = (async (input: any, init: any = {}) => {
  const url = new URL(String(input?.url || input));
  if (url.pathname === "/.netlify/identity/user") {
    if (init.headers?.Authorization !== "Bearer admin.token") return new Response("{}", { status: 401, headers: { "Content-Type": "application/json" } });
    return new Response(JSON.stringify({ id: "admin-1", email: "owner@example.com", app_metadata: { roles: ["admin"] } }), { status: 200, headers: { "Content-Type": "application/json" } });
  }
  network.push(`${init.method || "GET"} ${url.href}`);
  if (allowCheckoutSession && url.href === "https://api.stripe.com/v1/checkout/sessions" && init.method === "POST") {
    return Response.json({ id: "cs_test_new1", url: "https://checkout.stripe.com/c/pay/cs_test_new1", livemode: false });
  }
  throw new Error(`Unexpected network call in a test: ${url}`);
}) as typeof fetch;

/* ---------- A made-up copy of the live database ---------- */

const PRIVATE = {
  name1: "Philippa Madeupname", email1: "philippa.private@example.com", phone1: "07700 900456",
  line1: "4 Secret Close", town1: "Hiddenford", postcode1: "SN1 1AA", notes1: "Behind the green bin", note1: "Engrave PHILIPPA",
  name2: "Barnaby Inventedson", email2: "barnaby.inventedson@example.org", line2: "88 Nowhere Road", town2: "Fictionbury", postcode2: "OX9 9QQ",
  pi1: "pi_privatepaymentref001", pi2: "pi_privatepaymentref002",
  recipient: "philippa.private@example.com", error: "Resend refused philippa.private@example.com",
};
const leaks = (text: string) => Object.values(PRIVATE).filter((s) => text.includes(s));

async function seedCopiedOrders() {
  await client.query(`insert into orders (id, stripe_session_id, status, items, subtotal_pence, delivery_pence, total_pence,
      customer_name, email, phone, address, notes, payment_intent_id, livemode, created_at, paid_at, fulfilment,
      fulfilment_updated_at, refunded_pence, cancel_token, stock_conflict, tracking_carrier, tracking_number, tracking_url)
    values
    ('RM-261128-AAA111', 'cs_live_aaa', 'paid', $1, 3000, 395, 3395, $2, $3, $4, $5, $6, $7, true,
      '2026-11-28T10:00:00Z', '2026-11-28T10:05:00Z', 'dispatched', '2026-11-29T09:00:00Z', 0, 'a1b2c3', false,
      'Royal Mail', 'RM123', 'https://example.com/track/RM123'),
    ('RM-261130-BBB222', 'cs_live_bbb', 'refunded', $8, 4500, 0, 4500, $9, $10, '', $11, '', $12, true,
      '2026-11-30T12:00:00Z', '2026-11-30T12:02:00Z', 'completed', null, 4500, null, true, '', '', ''),
    ('RM-261201-CCC333', 'cs_live_ccc', 'expired', '[]', 1500, 395, 1895, $9, $10, '', $11, '', null, true,
      '2026-12-01T08:00:00Z', null, 'new', null, 0, null, false, '', '', '')`,
  [
    JSON.stringify([{ id: "personalised-oak-keyring", name: "Personalised Oak Keyring", qty: 2, unitPence: 1500, note: PRIVATE.note1 }]),
    PRIVATE.name1, PRIVATE.email1, PRIVATE.phone1,
    JSON.stringify({ line1: PRIVATE.line1, line2: "Flat 2", town: PRIVATE.town1, county: "Wiltshire", postcode: PRIVATE.postcode1, country: "United Kingdom" }),
    PRIVATE.notes1, PRIVATE.pi1,
    JSON.stringify([{ id: "christmas-led-lamp", name: "Christmas LED Lamp", qty: 1, unitPence: 4500, note: "" }, { id: "personalised-oak-keyring", name: "Personalised Oak Keyring", qty: 1, unitPence: 0 }]),
    PRIVATE.name2, PRIVATE.email2,
    JSON.stringify({ line1: PRIVATE.line2, line2: "", town: PRIVATE.town2, county: "", postcode: PRIVATE.postcode2, country: "United Kingdom" }),
    PRIVATE.pi2,
  ]);
  await client.query(`insert into order_emails (id, order_id, kind, recipient, test, status, attempts, resend_id, error, created_at, updated_at, sent_at) values
    ('RM-261128-AAA111:confirmation', 'RM-261128-AAA111', 'confirmation', $1, false, 'sent', 1, 'resend_1', '', '2026-11-28T10:05:00Z', '2026-11-28T10:05:01Z', '2026-11-28T10:05:01Z'),
    ('RM-261128-AAA111:owner_copy', 'RM-261128-AAA111', 'owner_copy', 'rogersrestore43@outlook.com', false, 'failed', 3, null, $2, '2026-11-28T10:05:00Z', '2026-11-28T11:00:00Z', null),
    ('RM-261128-AAA111:dispatch', 'RM-261128-AAA111', 'dispatch', $1, false, 'sent', 1, 'resend_2', '', '2026-11-29T09:00:00Z', '2026-11-29T09:00:01Z', '2026-11-29T09:00:01Z'),
    ('RM-261130-BBB222:confirmation', 'RM-261130-BBB222', 'confirmation', '', true, 'sending', 0, null, '', '2026-11-30T12:02:00Z', '2026-11-30T12:02:00Z', null)`,
  [PRIVATE.recipient, PRIVATE.error]);
}

// Everything that must survive the clean-up exactly as it was
const KEPT_ORDER_COLUMNS = `id, stripe_session_id, status, subtotal_pence, delivery_pence, total_pence, livemode, created_at, paid_at,
  fulfilment, fulfilment_updated_at, refunded_pence, refunded_at, cancel_token, stock_conflict, tracking_carrier, tracking_number, tracking_url`;
const keptOrders = async () => (await client.query(`select ${KEPT_ORDER_COLUMNS},
  (select coalesce(jsonb_agg(e - 'note' order by ord), '[]'::jsonb) from jsonb_array_elements(items) with ordinality as t(e, ord)) as items_without_notes
  from orders order by id`)).rows;
const keptEmails = async () => (await client.query(`select id, order_id, kind, test, status, attempts, resend_id, created_at, updated_at, sent_at from order_emails order by id`)).rows;
const productsNow = async () => (await client.query(`select * from products order by id`)).rows;
const settingsNow = async () => (await client.query(`select key, value from site_settings order by key`)).rows;
const everything = async () => ({
  orders: (await client.query(`select * from orders order by id`)).rows,
  emails: (await client.query(`select * from order_emails order by id`)).rows,
  products: await productsNow(),
  settings: await settingsNow(),
});
const marker = async () => (await client.query(`select value from site_settings where key = $1`, [MARKER_KEY])).rows[0] as any;

beforeEach(async () => {
  network = []; allowCheckoutSession = false;
  process.env.PREVIEW_CLEANUP_ENABLED = "true";
  await client.exec("truncate order_emails, orders");
  await client.query("delete from site_settings where key = $1", [MARKER_KEY]);
  await seedCopiedOrders();
  await setDbBranch(PREVIEW_DB);
  runAs(PREVIEW);
});
afterEach(() => { delete process.env.PREVIEW_CLEANUP_ENABLED; delete process.env.ROGERS_STRIPE_SECRET_KEY; });

// Runs the clean-up and proves the database is exactly as it was afterwards
async function assertRefused(expected: string, productionId = LIVE_DB) {
  const before = await everything();
  assert.equal(await runPreviewCleanup(productionId), expected);
  assert.deepEqual(await everything(), before, "nothing in the database changed");
  assert.equal(await marker(), undefined, "no clean-up record written");
  assert.deepEqual(network, [], "no emails sent and Stripe not contacted");
}

/* ---------- Stage 1: the live branch ID isn't pinned, so it never runs ---------- */

describe("Stage 1: the clean-up is disabled everywhere until the live branch ID is pinned", () => {
  test("the pinned live branch ID is still empty", () => {
    assert.equal(PRODUCTION_DB_BRANCH_ID, "");
    assert.equal(BRANCH_ID.test(PRODUCTION_DB_BRANCH_ID), false);
  });

  test("even a genuine deploy preview, switched on, on a preview database, changes nothing", async () => {
    await assertRefused("production-id-not-pinned", PRODUCTION_DB_BRANCH_ID);
    // Called with no argument, exactly as the entry points do: uses the pinned constant
    const before = await everything();
    assert.equal(await runPreviewCleanup(), "production-id-not-pinned");
    assert.deepEqual(await everything(), before);
    assert.equal(await marker(), undefined);
  });

  test("the admin API entry point runs the check, and changes nothing", async () => {
    const before = await everything();
    const res = await adminApi(new Request(`${SITE}/api/admin/orders`, { headers: { Authorization: "Bearer admin.token" } }), { site: { url: SITE } } as any);
    assert.equal(res.status, 200);
    assert.equal(lastCleanupOutcome(), "production-id-not-pinned");
    assert.deepEqual(await everything(), before);
  });

  test("the checkout entry point runs the check, changes no copied order, and checkout still works", async () => {
    process.env.ROGERS_STRIPE_SECRET_KEY = "rk_test_only123";
    allowCheckoutSession = true;
    await client.query("update products set stock = 5 where id = 'christmas-led-lamp'");
    const before = await everything();
    const res = await createCheckout(new Request(`${SITE}/api/checkout`, {
      method: "POST", headers: { "Content-Type": "application/json", Origin: SITE },
      body: JSON.stringify({ customer: { name: "Test Person", email: "tester@example.com", line1: "1 Test Street", town: "Testville", postcode: "TE1 1ST" }, items: [{ id: "christmas-led-lamp", qty: 1 }] }),
    }));
    assert.equal(res.status, 200);
    assert.equal(lastCleanupOutcome(), "production-id-not-pinned");
    const after = await everything();
    assert.deepEqual(after.orders.filter((o: any) => o.id !== (after.orders.find((x: any) => x.email === "tester@example.com") as any).id), before.orders, "copied orders untouched");
    assert.deepEqual(after.emails, before.emails);
    assert.equal(await marker(), undefined);
  });
});

/* ---------- Lock 1: Netlify must say "unpublished Deploy Preview" ---------- */

describe("Lock 1: refuses anything that isn't a genuine unpublished Deploy Preview", () => {
  for (const [name, deploy] of Object.entries(NOT_A_PREVIEW)) {
    test(`${name}: refused, database unchanged`, async () => {
      runAs(deploy);
      await assertRefused("not-a-deploy-preview");
    });
  }

  test("refused even when the database also looks like a preview copy (Lock 1 alone is enough)", async () => {
    runAs(NOT_A_PREVIEW["older (unpublished) production deploy"]);
    await setDbBranch("br-some-other-branch-9");
    await assertRefused("not-a-deploy-preview");
  });
});

/* ---------- The off switch ---------- */

describe("PREVIEW_CLEANUP_ENABLED must be exactly \"true\"", () => {
  for (const value of [undefined, "", "false", "TRUE", "1", "yes", " true"]) {
    test(`a genuine preview with the switch ${value === undefined ? "missing" : JSON.stringify(value)}: refused`, async () => {
      if (value === undefined) delete process.env.PREVIEW_CLEANUP_ENABLED; else process.env.PREVIEW_CLEANUP_ENABLED = value;
      await assertRefused("switched-off");
    });
  }
});

/* ---------- Lock 2: the database must report a valid, non-live branch ID ---------- */

describe("Lock 2: refuses unless the database's own branch ID is valid and isn't the live one", () => {
  test("the database reports the live branch ID: refused (a deploy preview wrongly connected to the live database)", async () => {
    await setDbBranch(LIVE_DB);
    await assertRefused("branch-id-is-production");
  });

  test("the database reports no branch ID (e.g. local development database): refused", async () => {
    await setDbBranch(null);
    await assertRefused("branch-id-missing");
  });

  for (const bad of ["main", "production", "br-", "BR-ABC", "br-abc;drop", "br-abc def"]) {
    test(`the database reports a malformed branch ID ${JSON.stringify(bad)}: refused`, async () => {
      await client.query("select set_config('neon.branch_id', $1, false)", [bad]);
      await assertRefused("branch-id-missing");
    });
  }

  for (const bad of ["", "production", "br-", "live"]) {
    test(`the pinned live branch ID is ${JSON.stringify(bad)}: refused before the database is touched`, async () => {
      await assertRefused("production-id-not-pinned", bad);
    });
  }
});

/* ---------- When both locks agree ---------- */

describe("when both locks agree, only the copied customer details are replaced", () => {
  test("customer fields become fictional test data; everything else is unchanged", async () => {
    const orders0 = await keptOrders(), emails0 = await keptEmails(), products0 = await productsNow();
    assert.equal(await runPreviewCleanup(LIVE_DB), "cleaned");
    assert.deepEqual(network, [], "no emails sent and Stripe not contacted");

    const all = await everything();
    assert.deepEqual(leaks(JSON.stringify(all)), [], "no made-up 'real' customer detail is left anywhere");

    const byId = Object.fromEntries(all.orders.map((o: any) => [o.id, o]));
    const a = byId["RM-261128-AAA111"], b = byId["RM-261130-BBB222"], c = byId["RM-261201-CCC333"];
    // Numbered oldest first
    assert.equal(a.customer_name, "Test Customer 1"); assert.equal(a.email, "customer1@example.invalid");
    assert.equal(b.customer_name, "Test Customer 2"); assert.equal(b.email, "customer2@example.invalid");
    assert.equal(c.customer_name, "Test Customer 3"); assert.equal(c.email, "customer3@example.invalid");
    assert.equal(a.phone, "07700 900001", "a phone number becomes a reserved fictional one");
    assert.equal(b.phone, "", "an empty phone stays empty");
    assert.deepEqual(a.address, { line1: "1 Test Street", line2: "", town: "Testville", county: "", postcode: "ZZ99 9ZZ", country: "United Kingdom" });
    assert.equal(a.notes, "Test delivery note"); assert.equal(b.notes, "");
    assert.equal(a.items[0].note, "Test personalisation");
    assert.equal(b.items[0].note, "", "an empty personalisation note stays empty");
    assert.ok(!("note" in b.items[1]), "an item without a note doesn't gain one");
    for (const o of [a, b, c]) assert.equal(o.payment_intent_id, null, "Stripe payment reference removed");

    // Preserved exactly: references, Stripe sessions, items, totals, statuses, tracking, dates
    assert.deepEqual(await keptOrders(), orders0);
    assert.deepEqual(await productsNow(), products0, "products, prices and stock unchanged");

    const emails = Object.fromEntries(all.emails.map((e: any) => [e.id, e]));
    assert.equal(emails["RM-261128-AAA111:confirmation"].recipient, "test.recipient@example.invalid");
    assert.equal(emails["RM-261128-AAA111:owner_copy"].recipient, "test.recipient@example.invalid");
    assert.equal(emails["RM-261128-AAA111:owner_copy"].error, "Error details removed from this preview copy");
    assert.equal(emails["RM-261128-AAA111:confirmation"].error, "");
    assert.equal(emails["RM-261130-BBB222:confirmation"].recipient, "", "an empty recipient stays empty");
    // Kind, status, attempts, the test/live marker for copied orders, and dates unchanged
    assert.deepEqual(await keptEmails(), emails0);

    const m = (await marker()).value;
    assert.equal(m.status, "cleaned");
    assert.equal(m.orders, 3); assert.equal(m.emails, 3);
    assert.equal(m.branchId, PREVIEW_DB); assert.equal(m.deployId, PREVIEW.id);
  });

  test("runs only once: later preview test orders are never overwritten", async () => {
    assert.equal(await runPreviewCleanup(LIVE_DB), "cleaned");
    const m1 = await marker();
    await client.query(`insert into orders (id, status, items, subtotal_pence, delivery_pence, total_pence, customer_name, email, phone, address, notes)
      values ('RM-261205-NEW999', 'pending', '[{"id":"christmas-led-lamp","name":"Lamp","qty":1,"unitPence":4500,"note":"Tester note"}]', 4500, 0, 4500,
      'Preview Tester', 'tester@example.com', '01234 567890', '{"line1":"1 Tester Way"}', 'Tester notes')`);
    const before = await everything();
    assert.equal(await runPreviewCleanup(LIVE_DB), "already-cleaned");
    assert.deepEqual(await everything(), before, "second run changes nothing");
    assert.deepEqual(await marker(), m1);
    const [mine] = (await client.query(`select customer_name, email, notes from orders where id = 'RM-261205-NEW999'`)).rows as any[];
    assert.deepEqual(mine, { customer_name: "Preview Tester", email: "tester@example.com", notes: "Tester notes" });
  });

  test("transactional: if any step fails, nothing is changed and it can run again later", async () => {
    await client.exec(`create function fail_for_test() returns trigger language plpgsql as $$ begin raise exception 'simulated failure'; end $$;
      create trigger fail_for_test before update on order_emails for each row execute function fail_for_test();`);
    try {
      await assertRefused("failed");
    } finally {
      await client.exec(`drop trigger fail_for_test on order_emails; drop function fail_for_test();`);
    }
    assert.equal(await runPreviewCleanup(LIVE_DB), "cleaned", "works once the problem is gone");
  });
});

/* ---------- The admin's read-only database status ---------- */

describe("admin database status (read-only, admins only)", () => {
  test("without a valid admin login: refused, and no branch ID is revealed", async () => {
    for (const auth of [undefined, "Bearer someone.else"]) {
      const res = await adminApi(new Request(`${SITE}/api/admin/database`, { headers: auth ? { Authorization: auth } : {} }), { site: { url: SITE } } as any);
      assert.equal(res.status, 401);
      assert.ok(!(await res.text()).includes(PREVIEW_DB));
    }
  });

  test("an admin sees the branch ID this deploy's database reports and that the clean-up isn't active; nothing changes", async () => {
    const before = await everything();
    const res = await adminApi(new Request(`${SITE}/api/admin/database`, { headers: { Authorization: "Bearer admin.token" } }), { site: { url: SITE } } as any);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("cache-control"), "no-store");
    const body = await res.json();
    assert.equal(body.branchId, PREVIEW_DB);
    assert.equal(body.productionBranchPinned, false);
    assert.equal(body.isProductionBranch, null);
    assert.equal(body.productionDatabase, false, "a Deploy Preview uses its own copy");
    assert.equal(body.productionDatabaseBasis, "netlify-deploy");
    assert.equal(body.deployPreview, true);
    assert.equal(body.cleaned, null);
    assert.deepEqual(leaks(JSON.stringify(body)), []);
    assert.deepEqual(await everything(), before);
  });

  test("on the live site an admin sees the live branch ID (to pin in Stage 2), and nothing changes", async () => {
    runAs(NOT_A_PREVIEW["live site"]);
    await setDbBranch(LIVE_DB);
    const before = await everything();
    const body = await (await adminApi(new Request(`${SITE}/api/admin/database`, { headers: { Authorization: "Bearer admin.token" } }), { site: { url: SITE } } as any)).json();
    assert.equal(body.branchId, LIVE_DB);
    assert.equal(body.productionDatabase, true, "the published live site uses the live database");
    assert.equal(body.productionDatabaseBasis, "netlify-deploy");
    assert.equal(body.deployPreview, false);
    assert.equal(lastCleanupOutcome(), "not-a-deploy-preview");
    assert.deepEqual(await everything(), before);
  });

  test("anywhere Netlify can't confirm (older production deploy, branch deploy, local, unknown): 'not confirmed', and nothing changes", async () => {
    for (const name of ["older (unpublished) production deploy", "branch deploy", "local development", "unknown context", "no deploy information"]) {
      runAs(NOT_A_PREVIEW[name]);
      const before = await everything();
      const body = await (await adminApi(new Request(`${SITE}/api/admin/database`, { headers: { Authorization: "Bearer admin.token" } }), { site: { url: SITE } } as any)).json();
      assert.equal(body.productionDatabase, null, name);
      assert.equal(body.productionDatabaseBasis, null, name);
      assert.equal(body.productionBranchPinned, false, name);
      assert.deepEqual(await everything(), before, name);
    }
  });

  test("the Admin page always loads this deploy's Admin script, never an older cached copy", async () => {
    const { readFileSync } = await import("node:fs");
    const html = readFileSync(new URL("../admin/index.html", import.meta.url), "utf8");
    const toml = readFileSync(new URL("../netlify.toml", import.meta.url), "utf8");
    assert.match(html, /<script src="\/assets\/js\/admin\.js\?v=ADMIN_ASSET_VERSION"><\/script>/);
    assert.match(html, /href="\/assets\/css\/admin\.css\?v=ADMIN_ASSET_VERSION"/);
    assert.match(toml, /s\/ADMIN_ASSET_VERSION\/\$\{COMMIT_REF:-[^}]*\}\}?\/g\\" dist\/admin\/index\.html/);
    // The status line sits at the top of the Orders tab, inside the signed-in Admin only
    assert.ok(html.indexOf("data-db-status") > html.indexOf('data-view="orders"'));
    assert.ok(html.indexOf("data-db-status") < html.indexOf("data-order-list"));
  });
});
