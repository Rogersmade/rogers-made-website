// The page customers land on after Stripe must say "Payment received" (and empty the
// basket) only once the server has confirmed payment with Stripe.
// Runs the real assets/js/main.js against a small stand-in for the checkout page.
// Run with: npm test
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

const js = readFileSync(new URL("../assets/js/main.js", import.meta.url), "utf8");
const html = readFileSync(new URL("../checkout.html", import.meta.url), "utf8");
const REF = "RM-261223-ABC123", TOKEN = "a".repeat(32);
const BASKET = JSON.stringify([{ key: "k1", id: "keyring", qty: 1, note: "" }]);
type Reply = { status?: number; body?: object } | "offline";

function element() {
  const parts: Record<string, any> = {};
  return { hidden: true, textContent: "", classList: { add() {}, remove() {}, toggle() {} }, focus() {}, setAttribute() {}, addEventListener() {}, querySelectorAll: () => [], querySelector: (s: string) => (parts[s] ||= element()) } as any;
}

// Opens /checkout with this address; `replies` are the confirm endpoint's answers in turn
async function open(search: string, replies: Reply[], { state = null as any, basket = BASKET } = {}) {
  const els: Record<string, any> = {};
  for (const s of ["form[data-checkout-form]", "[data-checkout-layout]", "[data-checkout-summary]", "[data-checkout-empty]", "[data-order-success]", "[data-order-waiting]"]) els[s] = element();
  els["[data-checkout-layout]"].hidden = false;
  const store = new Map([["rogers-made-basket", basket], ["rogersmade-last-checkout", JSON.stringify({ ref: REF, token: TOKEN, at: Date.now() })]]);
  const calls: any[] = [], timers: (() => void)[] = [];
  const history = { state, url: "", replaceState(s: any, _t: string, url: string) { this.state = s; this.url = url; } };
  const win: any = {
    ROGERS_PRODUCTS: [{ id: "keyring", name: "Keyring", price: 7, delivery: 2.7, stock: 5, images: [], category: "oak-gifts" }],
    ROGERS_CATEGORIES: [], ROGERS_SETTINGS: {}, history, addEventListener() {}, matchMedia: () => ({ matches: false, addEventListener() {} }),
  };
  const ctx: any = {
    window: win, history, console, URLSearchParams, location: { search, pathname: "/checkout", protocol: "https:" },
    localStorage: { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => store.set(k, v), removeItem: (k: string) => store.delete(k) },
    document: { readyState: "complete", documentElement: element(), body: element(), addEventListener() {}, querySelector: (s: string) => els[s] || null, querySelectorAll: () => [] },
    setTimeout: (f: () => void) => timers.push(f), clearTimeout() {},
    fetch: async (url: string, init: any) => {
      assert.equal(url, "/api/checkout/confirm");
      calls.push(JSON.parse(init.body));
      const r = replies[Math.min(calls.length, replies.length) - 1];
      if (r === "offline") throw new Error("offline");
      return new Response(JSON.stringify(r.body ?? {}), { status: r.status ?? 200 });
    },
  };
  const settle = () => new Promise((r) => setTimeout(r, 5));
  const view = () => ({
    received: !els["[data-order-success]"].hidden, waiting: !els["[data-order-waiting]"].hidden,
    heading: els["[data-order-waiting]"].querySelector("[data-waiting-heading]").textContent,
    basketLines: JSON.parse(store.get("rogers-made-basket")!).length, remembered: store.has("rogersmade-last-checkout"),
  });
  vm.runInNewContext(js, ctx);
  const atFirst = view();
  await settle();
  // Runs the page's waits straight away
  while (timers.length) { timers.shift()!(); await settle(); }
  return { ...view(), atFirst, calls, history, ref: els["[data-order-success]"].querySelector("[data-order-ref]").textContent };
}
const status = (s: string): Reply => ({ body: { ok: true, status: s } });
const back = `?paid=${REF}&t=${TOKEN}`;

describe("returning from Stripe", () => {
  test("nothing says 'received' and the basket is kept until the server answers; then paid shows it and empties the basket", async () => {
    const p = await open(back, [status("paid")]);
    assert.deepEqual([p.atFirst.received, p.atFirst.waiting, p.atFirst.basketLines], [false, true, 1]);
    assert.deepEqual([p.received, p.waiting, p.basketLines, p.remembered], [true, false, 0, false]);
    assert.equal(p.ref, REF);
    assert.deepEqual(p.calls, [{ ref: REF, token: TOKEN }], "one check is enough");
    assert.equal(p.history.url, `/checkout?paid=${REF}`, "the private code is taken out of the address");
  });

  test("a payment confirmed on the second check", async () => {
    const p = await open(back, [status("pending"), status("paid")]);
    assert.equal(p.received, true);
    assert.equal(p.calls.length, 2);
  });

  test("still processing: never says received, keeps the basket, and stops after three checks", async () => {
    const p = await open(back, [status("pending")]);
    assert.deepEqual([p.received, p.waiting, p.basketLines, p.remembered], [false, true, 1, true]);
    assert.match(p.heading, /waiting for your payment/i);
    assert.equal(p.calls.length, 3);
  });

  for (const [name, reply] of [["Stripe can't be reached", { status: 502, body: { ok: false, status: "pending" } }], ["the customer is offline", "offline"], ["the server fails", { status: 500 }]] as [string, Reply][]) {
    test(`${name}: not confirmed, basket kept`, async () => {
      const p = await open(back, [reply]);
      assert.deepEqual([p.received, p.waiting, p.basketLines], [false, true, 1]);
      assert.equal(p.calls.length, 3);
    });
  }

  for (const s of ["failed", "expired"]) {
    test(`payment ${s}: says it didn't go through, basket kept`, async () => {
      const p = await open(back, [status(s)]);
      assert.deepEqual([p.received, p.basketLines, p.calls.length], [false, 1, 1]);
      assert.match(p.heading, /didn't go through/);
    });
  }

  test("a made-up link: not confirmed, basket kept", async () => {
    const noCode = await open("?paid=RM-FAKE-0000", []);
    assert.deepEqual([noCode.received, noCode.basketLines, noCode.calls.length], [false, 1, 0]);
    const wrongCode = await open(back, [{ status: 404, body: { ok: false } }]);
    assert.deepEqual([wrongCode.received, wrongCode.basketLines, wrongCode.calls.length], [false, 1, 1]);
  });

  test("refreshing the confirmed page confirms again without emptying a new basket", async () => {
    const first = await open(back, [status("paid")]);
    const again = await open(`?paid=${REF}`, [status("paid")], { state: first.history.state });
    assert.deepEqual([again.received, again.basketLines, again.calls.length], [true, 1, 1]);
  });

  test("the checkout page's 'Payment received' starts hidden, and the waiting message never claims payment", () => {
    assert.match(html, /<div class="order-success" data-order-success [^>]*hidden>/);
    const waiting = /data-order-waiting [^>]*hidden>[\s\S]*?data-order-success/.exec(html)![0];
    assert.doesNotMatch(waiting, /received|successful/i);
  });
});
