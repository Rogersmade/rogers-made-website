// Public: turns the customer's basket into a Stripe-hosted Checkout Session.
// Prices, delivery and stock are always read from the database, never trusted
// from the browser. The order is saved as "pending"; it only becomes "paid"
// (and stock is only reduced) when the verified Stripe webhook confirms payment.
import type { Config } from "@netlify/functions";
import { randomBytes } from "node:crypto";
import { inArray } from "drizzle-orm";
import { db } from "../../db/index.js";
import { orders, products, type OrderItem } from "../../db/schema.js";
import { json } from "../lib/shared.js";

const str = (v: unknown, max = 200) => String(v ?? "").trim().slice(0, max);
const POSTCODE = /^[A-Za-z]{1,2}[0-9][A-Za-z0-9]?\s*[0-9][A-Za-z]{2}$/;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function orderRef() {
  const d = new Date();
  const ymd = String(d.getFullYear()).slice(2) + String(d.getMonth() + 1).padStart(2, "0") + String(d.getDate()).padStart(2, "0");
  return "RM-" + ymd + "-" + randomBytes(4).toString("hex").toUpperCase().slice(0, 6);
}

export default async (req: Request) => {
  const key = process.env.ROGERS_STRIPE_SECRET_KEY || "";
  // Test mode only: refuse to run with a live key (or no key).
  if (!/^(rk|sk)_test_/.test(key)) {
    console.error("Stripe test key missing or not a test-mode key");
    return json({ error: "Online payment isn't available right now. Please try again later or get in touch." }, 503);
  }

  let body: any;
  try { body = await req.json(); } catch { return json({ error: "Invalid request." }, 400); }
  if (body?.botField) return json({ error: "Invalid request." }, 400);

  // Customer details
  const c = body?.customer || {};
  const customer = {
    name: str(c.name, 120), email: str(c.email, 200), phone: str(c.phone, 40),
    line1: str(c.line1), line2: str(c.line2), town: str(c.town, 100), county: str(c.county, 100),
    postcode: str(c.postcode, 12).toUpperCase(), country: "United Kingdom", notes: str(c.notes, 1000),
  };
  if (!customer.name || !EMAIL.test(customer.email) || !customer.line1 || !customer.town || !POSTCODE.test(customer.postcode)) {
    return json({ error: "Please check your details and delivery address." }, 400);
  }

  // Basket lines: [{ id, qty, note }]
  const lines = Array.isArray(body?.items) ? body.items.slice(0, 50) : [];
  if (!lines.length) return json({ error: "Your basket is empty." }, 400);
  const ids = [...new Set(lines.map((l: any) => str(l?.id, 100)))] as string[];
  const rows = await db.select().from(products).where(inArray(products.id, ids));
  const byId = new Map(rows.map((p) => [p.id, p]));

  const items: OrderItem[] = [];
  const wanted = new Map<string, number>();
  let delivery = 0;
  for (const l of lines) {
    const p = byId.get(str(l?.id, 100));
    const qty = Math.floor(Number(l?.qty));
    if (!p || !(p.pricePence > 0) || !(qty >= 1 && qty <= 99)) {
      return json({ error: "Something in your basket is no longer available. Please review your basket." }, 409);
    }
    wanted.set(p.id, (wanted.get(p.id) || 0) + qty);
    if (wanted.get(p.id)! > p.stock) {
      return json({ error: `Sorry, only ${p.stock} of "${p.name}" ${p.stock === 1 ? "is" : "are"} available. Please update your basket.` }, 409);
    }
    const note = str(l?.note, 500);
    items.push({ id: p.id, name: p.name, qty, unitPence: p.pricePence, ...(note ? { note } : {}) });
    delivery = Math.max(delivery, p.deliveryPence); // one delivery charge per order (same rule as the basket)
  }
  const subtotal = items.reduce((n, i) => n + i.unitPence * i.qty, 0);
  const ref = orderRef();

  // Stripe Checkout Session (form-encoded API call; no SDK needed)
  const origin = new URL(req.url).origin;
  const f = new URLSearchParams({
    mode: "payment",
    client_reference_id: ref,
    customer_email: customer.email,
    success_url: `${origin}/checkout?paid=${encodeURIComponent(ref)}`,
    cancel_url: `${origin}/checkout?cancelled=1`,
    "metadata[order_ref]": ref,
    "payment_intent_data[metadata][order_ref]": ref,
    "payment_intent_data[description]": `Rogers Made order ${ref}`,
  });
  const all = delivery > 0 ? [...items, { id: "delivery", name: "Delivery", qty: 1, unitPence: delivery }] : items;
  all.forEach((i: OrderItem, n) => {
    f.set(`line_items[${n}][quantity]`, String(i.qty));
    f.set(`line_items[${n}][price_data][currency]`, "gbp");
    f.set(`line_items[${n}][price_data][unit_amount]`, String(i.unitPence));
    f.set(`line_items[${n}][price_data][product_data][name]`, i.name);
    if (i.note) f.set(`line_items[${n}][price_data][product_data][description]`, "Personalisation: " + i.note);
  });

  const res = await fetch("https://api.stripe.com/v1/checkout/sessions", {
    method: "POST",
    headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/x-www-form-urlencoded" },
    body: f,
  });
  const session: any = await res.json().catch(() => ({}));
  if (!res.ok || !session?.url) {
    console.error("Stripe Checkout Session failed", res.status, session?.error?.type, session?.error?.message);
    return json({ error: "Payment couldn't be started just now. Your basket is saved, so please try again in a moment." }, 502);
  }

  await db.insert(orders).values({
    id: ref,
    stripeSessionId: session.id,
    items,
    subtotalPence: subtotal,
    deliveryPence: delivery,
    totalPence: subtotal + delivery,
    customerName: customer.name,
    email: customer.email,
    phone: customer.phone,
    address: { line1: customer.line1, line2: customer.line2, town: customer.town, county: customer.county, postcode: customer.postcode, country: customer.country },
    notes: customer.notes,
    livemode: Boolean(session.livemode),
  });

  return json({ url: session.url, ref });
};

export const config: Config = { path: "/api/checkout", method: ["POST"] };
