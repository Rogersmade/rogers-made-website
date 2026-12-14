// Manual shop order: the admin's drag-and-drop list saves the order of every product
// through PUT /api/admin/product-order. Only sort_order may change; the public shop data
// must follow the saved order, and new products must land at the bottom.
// Run with: npm test
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { client } from "./support/test-db.ts";
import adminApi from "../netlify/functions/admin-api.mts";
import shopData from "../netlify/functions/shop-data.mts";

const MAIN = "https://rogersmade.co.uk";
const DEPLOY = { context: "deploy-preview", published: false, id: "pr1" };

globalThis.fetch = (async (input: any, init: any = {}) => {
  const url = new URL(String(input?.url || input));
  if (url.href !== `${MAIN}/.netlify/identity/user`) throw new Error(`Unexpected network call in a test: ${url}`);
  const auth = String(init.headers?.Authorization || "");
  const roles = auth === "Bearer admin.token" ? ["admin"] : auth === "Bearer customer.token" ? [] : null;
  return roles
    ? Response.json({ id: "u1", email: "owner@example.com", app_metadata: { roles } })
    : Response.json({ code: 401, msg: "Invalid token" }, { status: 401 });
}) as typeof fetch;

function call(path: string, method = "GET", body?: unknown, auth = "Bearer admin.token") {
  (globalThis as any).Netlify = { context: { deploy: DEPLOY } };
  const req = new Request(`${MAIN}/api/admin/${path}`, {
    method, headers: { "Content-Type": "application/json", Authorization: auth }, body: body === undefined ? undefined : JSON.stringify(body),
  });
  return adminApi(req, { deploy: DEPLOY, site: { id: "s", name: "rogers-made-website", url: MAIN } } as any);
}

const adminIds = async () => (await (await call("products")).json()).products.map((p: { id: string }) => p.id) as string[];
const shopIds = async () => {
  const js = await (await shopData(new Request(`${MAIN}/api/shop-data.js`), {} as any)).text();
  const m = /window\.ROGERS_PRODUCTS=(\[.*?\]);\n/s.exec(js);
  return (JSON.parse(m![1]) as { id: string }[]).map((p) => p.id);
};
// Everything about each product except its position and the timestamps
const productData = async () =>
  (await client.query("select * from products order by id")).rows.map(({ sort_order, ...rest }: any) => rest);

describe("manual product order", () => {
  test("saving a new order changes only the order, and the shop and admin list follow it", async () => {
    const before = await adminIds();
    const dataBefore = await productData();
    const wanted = [...before].reverse();
    [wanted[0], wanted[3]] = [wanted[3], wanted[0]];

    const res = await call("product-order", "PUT", { ids: wanted });
    assert.equal(res.status, 200);
    assert.deepEqual(await adminIds(), wanted, "admin list (after refreshing / logging in again)");
    assert.deepEqual(await shopIds(), wanted, "public shop data");
    assert.deepEqual(await productData(), dataBefore, "prices, stock, descriptions, photos and dates are unchanged");
    const orders = (await client.query("select id, sort_order from products")).rows as { id: string; sort_order: number }[];
    for (const r of orders) assert.equal(r.sort_order, (wanted.indexOf(r.id) + 1) * 10);
  });

  test("a new product appears at the bottom, and editing a product keeps its position", async () => {
    const before = await adminIds();
    const created = await call("products", "POST", { name: "Test Oak Coaster", category: "oak-gifts", price: 9, stock: 3, images: [] });
    assert.equal(created.status, 201);
    const { product } = await created.json();
    assert.deepEqual(await adminIds(), [...before, product.id]);
    assert.deepEqual(await shopIds(), [...before, product.id]);

    const second = before[1];
    const [row] = (await client.query("select * from products where id = $1", [second])).rows as any[];
    const edited = await call(`products/${second}`, "PUT", {
      name: row.name, category: row.category, price: row.price_pence / 100, delivery: row.delivery_pence / 100, stock: row.stock, images: row.images,
    });
    assert.equal(edited.status, 200);
    assert.equal((await adminIds())[1], second, "edited product stays where it was put");

    // Clean up
    assert.equal((await call(`products/${product.id}`, "DELETE")).status, 200);
  });

  test("an order that doesn't match the current products is refused and nothing changes", async () => {
    const before = await adminIds();
    const cases: [unknown, number][] = [
      [{ ids: before.slice(1) }, 409], // a product missing (e.g. added in another tab)
      [{ ids: [...before, "not-a-product"] }, 409],
      [{ ids: [...before.slice(0, -1), before[0]] }, 400], // duplicate
      [{ ids: [] }, 400],
      [{ ids: "christmas-led-lamp" }, 400],
      [{ ids: [1, 2, 3] }, 400],
      [{}, 400],
    ];
    for (const [body, status] of cases) {
      const res = await call("product-order", "PUT", body);
      assert.equal(res.status, status, JSON.stringify(body));
    }
    assert.deepEqual(await adminIds(), before);
  });

  test("only admins can change the order", async () => {
    const before = await adminIds();
    const ids = [...before].reverse();
    assert.equal((await call("product-order", "PUT", { ids }, "Bearer customer.token")).status, 403);
    assert.equal((await call("product-order", "PUT", { ids }, "Bearer nobody")).status, 401);
    assert.deepEqual(await adminIds(), before);
  });
});
