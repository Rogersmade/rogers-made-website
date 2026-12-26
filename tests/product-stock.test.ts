// Saving a product in the admin must never undo stock sold since the editor was opened.
// Runs the real admin API and the real "payment confirmed" code against an in-memory database.
// Run with: npm test
import { afterEach, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { client } from "./support/test-db.ts";
import adminApi from "../netlify/functions/admin-api.mts";
import { markPaid } from "../netlify/lib/orders.ts";

const MAIN = "https://rogersmade.co.uk";
const DEPLOY = { context: "production", published: true, id: "live" };
const ID = "personalised-oak-keyring";
process.env.RESEND_API_KEY = "re_test_only";

globalThis.fetch = (async (input: any) => {
  const url = String(input?.url || input);
  if (url === `${MAIN}/.netlify/identity/user`) return Response.json({ id: "u1", email: "owner@example.com", app_metadata: { roles: ["admin"] } });
  if (url === "https://api.resend.com/emails") return Response.json({ id: "email_1" });
  throw new Error(`Unexpected network call in a test: ${url}`);
}) as typeof fetch;

async function call(path: string, method = "GET", body?: unknown) {
  (globalThis as any).Netlify = { context: { deploy: DEPLOY } };
  const res = await adminApi(new Request(`${MAIN}/api/admin/${path}`, {
    method, headers: { "Content-Type": "application/json", Authorization: "Bearer admin.token" }, body: body === undefined ? undefined : JSON.stringify(body),
  }), { deploy: DEPLOY, site: { id: "s", name: "rogers-made-website", url: MAIN } } as any);
  return { status: res.status, body: await res.json() as any };
}

const row = async () => (await client.query<any>("select * from products where id = $1", [ID])).rows[0];
const openEditor = async () => (await call("products")).body.products.find((p: any) => p.id === ID);
// What the Admin page sends: the form's fields plus the stock the editor started from
const save = (opened: any, edits: object = {}) => call(`products/${ID}`, "PUT", { ...opened, stockWas: opened.stock, ...edits });

let n = 0;
async function customerBuys(qty = 1) {
  const session = `cs_stock_${++n}`;
  await client.query(
    `insert into orders (id, stripe_session_id, items, subtotal_pence, delivery_pence, total_pence, customer_name, email, address)
     values ($1, $2, $3, 700, 270, 970, 'Test Person', 'test@example.com', '{}')`,
    [`RM-STOCK-${n}`, session, JSON.stringify([{ id: ID, name: "Keyring", qty, unitPence: 700 }])]);
  assert.equal(await markPaid({ id: session, metadata: { order_ref: `RM-STOCK-${n}` }, payment_intent: `pi_stock_${n}`, amount_total: 970, currency: "gbp", payment_status: "paid" }), true);
}

let original: any;
beforeEach(async () => { original = await row(); await client.query("update products set stock = 5 where id = $1", [ID]); });
afterEach(async () => {
  await client.exec("truncate order_emails, qr_codes, orders");
  await client.query("update products set stock = $2, name = $3, price_pence = $4 where id = $1", [ID, original.stock, original.name, original.price_pence]);
});

describe("saving a product after a customer has bought it", () => {
  test("stock left alone in the editor: the other edits save and the sale's stock change is kept", async () => {
    const opened = await openEditor();
    await customerBuys();
    const res = await save(opened, { name: "Oak Keyring (renamed)" });
    assert.equal(res.status, 200);
    assert.equal(res.body.product.stock, 4, "the admin gets the real stock back");
    assert.equal((await row()).stock, 4);
    assert.equal((await row()).name, "Oak Keyring (renamed)");
  });

  test("stock edited in the editor: nothing is saved, the admin is told, and pressing Save again uses their number", async () => {
    const opened = await openEditor();
    await customerBuys(2);
    const res = await save(opened, { stock: 10, name: "Should not save yet" });
    assert.equal(res.status, 409);
    assert.match(res.body.error, /changed from 5 to 3/);
    assert.equal(res.body.currentStock, 3);
    assert.equal((await row()).stock, 3);
    assert.equal((await row()).name, original.name);

    const again = await save(opened, { stock: 10, stockWas: res.body.currentStock });
    assert.equal(again.status, 200);
    assert.equal((await row()).stock, 10);
  });

  test("the last one sells while the editor is open: it stays sold out", async () => {
    await client.query("update products set stock = 1 where id = $1", [ID]);
    const opened = await openEditor();
    await customerBuys();
    assert.equal((await save(opened)).status, 200);
    assert.equal((await row()).stock, 0);
  });

  test("a sale at the same moment as an unedited save is never lost", async () => {
    const opened = await openEditor();
    await Promise.all([save(opened), customerBuys(), save(opened)]);
    assert.equal((await row()).stock, 4);
  });

  test("an Admin page opened before this fix can't put old stock back", async () => {
    const opened = await openEditor();
    await customerBuys();
    const res = await call(`products/${ID}`, "PUT", opened); // no stockWas
    assert.equal(res.status, 409);
    assert.match(res.body.error, /refresh the page/i);
    assert.equal((await row()).stock, 4);
  });
});

describe("QR plaque products get the same protection", () => {
  for (const qrType of ["weekly", "personalised"]) {
    test(`${qrType} plaque: a sale made while the editor is open is kept, and so is the plaque type`, async () => {
      await client.query("update products set qr_type = $2, delivery_note = 'Up to 7 working days to make' where id = $1", [ID, qrType]);
      try {
        const opened = await openEditor();
        assert.equal(opened.qrType, qrType);
        await customerBuys();
        assert.equal((await save(opened, { name: "Plaque (renamed)" })).status, 200);
        assert.equal((await row()).stock, 4);
        assert.equal((await row()).qr_type, qrType);

        const late = await save(opened, { stock: 10, qrType: "" });
        assert.equal(late.status, 409);
        assert.equal((await row()).stock, 4);
        assert.equal((await row()).qr_type, qrType, "nothing is saved until the stock number is confirmed");
      } finally {
        await client.query("update products set qr_type = $2, delivery_note = $3 where id = $1", [ID, original.qr_type, original.delivery_note]);
      }
    });
  }
});

describe("normal stock changes still work", () => {
  test("changing stock with no sale in between saves straight away, up, down and to 0", async () => {
    for (const stock of [9, 2, 0, 5]) {
      const res = await save(await openEditor(), { stock });
      assert.equal(res.status, 200);
      assert.equal(res.body.product.stock, stock);
      assert.equal((await row()).stock, stock);
    }
  });

  test("the Admin page sends the stock its editor started from", () => {
    const js = readFileSync(new URL("../assets/js/admin.js", import.meta.url), "utf8");
    assert.match(js, /if \(state\.editing\) data\.stockWas = state\.editing\.stock;/);
    assert.match(js, /state\.editing\.stock = err\.currentStock;/);
  });
});
