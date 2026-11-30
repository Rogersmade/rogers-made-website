// Public: turns the customer's basket into a Stripe-hosted Checkout Session.
// Prices, delivery and stock are always read from the database, never trusted
// from the browser. The order is saved as "pending" first, which reserves its items
// so two customers can't check out the same last piece; it only becomes "paid"
// (and stock is only reduced) when Stripe confirms payment.
import type { Config } from "@netlify/functions";
import { randomBytes } from "node:crypto";
import { and, asc, eq, inArray, isNull } from "drizzle-orm";
import { db } from "../../db/index.js";
import { orders, products, type OrderItem } from "../../db/schema.js";
import { json } from "../lib/shared.js";
import { SESSION_MINUTES, paymentMode, resolveStaleReservations, stripeKey } from "../lib/orders.js";

class Refusal extends Error { constructor(msg: string, public status: number) { super(msg); } }

const str = (v: unknown, max = 200) => String(v ?? "").trim().slice(0, max);
const POSTCODE = /^[A-Za-z]{1,2}[0-9][A-Za-z0-9]?\s*[0-9][A-Za-z]{2}$/;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function orderRef() {
  const d = new Date();
  const ymd = String(d.getFullYear()).slice(2) + String(d.getMonth() + 1).padStart(2, "0") + String(d.getDate()).padStart(2, "0");
  return "RM-" + ymd + "-" + randomBytes(4).toString("hex").toUpperCase().slice(0, 6);
}

export default async (req: Request) => {
  const key = stripeKey();
  // Test key: test payments anywhere. Live key: real payments, on the live site only.
  if (!paymentMode()) {
    console.error("Payments unavailable: Stripe key missing or invalid, or a live key outside the live site");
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
  const ids = [...new Set(lines.map((l: any) => str(l?.id, 100)))].sort() as string[];
  const ref = orderRef();
  const cancelToken = randomBytes(16).toString("hex");

  // Reservations still pending after 2 hours are checked with Stripe (and released only if unpaid)
  await resolveStaleReservations().catch((err) => console.error("stale reservation check failed", err));

  // Check stock and save the reservation in one transaction. The product rows are
  // locked, so checkouts for the same product run one at a time and can't both
  // take the last item. Stock itself is unchanged until payment is confirmed.
  let items: OrderItem[] = [];
  let delivery = 0;
  try {
    await db.transaction(async (tx) => {
      const rows = await tx.select().from(products).where(inArray(products.id, ids)).orderBy(asc(products.id)).for("update");
      const byId = new Map(rows.map((p) => [p.id, p] as const));
      const held = new Map<string, number>();
      for (const o of await tx.select({ items: orders.items }).from(orders).where(eq(orders.status, "pending"))) {
        for (const i of o.items) held.set(i.id, (held.get(i.id) || 0) + i.qty);
      }

      const wanted = new Map<string, number>();
      for (const l of lines) {
        const p = byId.get(str(l?.id, 100));
        const qty = Math.floor(Number(l?.qty));
        if (!p || !(p.pricePence > 0) || !(qty >= 1 && qty <= 99)) {
          throw new Refusal("Something in your basket is no longer available. Please review your basket.", 409);
        }
        wanted.set(p.id, (wanted.get(p.id) || 0) + qty);
        const free = p.stock - (held.get(p.id) || 0);
        if (wanted.get(p.id)! > free) {
          if (wanted.get(p.id)! <= p.stock) {
            throw new Refusal(`Sorry, "${p.name}" is reserved by another customer who is checking out right now. If they don't complete their purchase it will be available again within about 30 minutes.`, 409);
          }
          throw new Refusal(`Sorry, only ${p.stock} of "${p.name}" ${p.stock === 1 ? "is" : "are"} available. Please update your basket.`, 409);
        }
        const note = str(l?.note, 500);
        items.push({ id: p.id, name: p.name, qty, unitPence: p.pricePence, ...(note ? { note } : {}) });
        delivery = Math.max(delivery, p.deliveryPence); // one delivery charge per order (same rule as the basket)
      }
      const subtotal = items.reduce((n, i) => n + i.unitPence * i.qty, 0);

      await tx.insert(orders).values({
        id: ref,
        items,
        subtotalPence: subtotal,
        deliveryPence: delivery,
        totalPence: subtotal + delivery,
        customerName: customer.name,
        email: customer.email,
        phone: customer.phone,
        address: { line1: customer.line1, line2: customer.line2, town: customer.town, county: customer.county, postcode: customer.postcode, country: customer.country },
        notes: customer.notes,
        cancelToken,
      });
    });
  } catch (err) {
    if (err instanceof Refusal) return json({ error: err.message }, err.status);
    throw err;
  }

  // Stripe Checkout Session (form-encoded API call; no SDK needed)
  const origin = new URL(req.url).origin;
  const f = new URLSearchParams({
    mode: "payment",
    client_reference_id: ref,
    customer_email: customer.email,
    success_url: `${origin}/checkout?paid=${encodeURIComponent(ref)}&t=${cancelToken}`, // the private code lets the page ask the server to confirm with Stripe
    cancel_url: `${origin}/checkout?cancelled=1&ref=${encodeURIComponent(ref)}&t=${cancelToken}`,
    expires_at: String(Math.floor(Date.now() / 1000) + SESSION_MINUTES * 60),
    "payment_method_types[0]": "card", // cards, Apple Pay and Google Pay; no delayed payment methods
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

  let session: any = {};
  let res: Response | null = null;
  try {
    res = await fetch("https://api.stripe.com/v1/checkout/sessions", {
      method: "POST",
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/x-www-form-urlencoded" },
      body: f,
    });
    session = await res.json().catch(() => ({}));
  } catch (err) {
    console.error("Stripe request failed", err);
  }
  if (!res?.ok || !session?.url) {
    console.error("Stripe Checkout Session failed", res?.status, session?.error?.type, session?.error?.message);
    // No payment page exists, so the reservation is removed straight away
    await db.delete(orders).where(and(eq(orders.id, ref), eq(orders.status, "pending"), isNull(orders.stripeSessionId)));
    return json({ error: "Payment couldn't be started just now. Your basket is saved, so please try again in a moment." }, 502);
  }

  await db.update(orders).set({ stripeSessionId: session.id, livemode: Boolean(session.livemode) }).where(eq(orders.id, ref));

  return json({ url: session.url, ref });
};

export const config: Config = { path: "/api/checkout", method: ["POST"] };
