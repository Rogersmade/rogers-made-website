// Public: turns the customer's basket into a Stripe-hosted Checkout Session.
// Prices, delivery and stock are always read from the database, never trusted
// from the browser. The order is saved as "pending" first, which reserves its items
// so two customers can't check out the same last piece; it only becomes "paid"
// (and stock is only reduced) when Stripe confirms payment.
//
// Abuse protection, cheapest first, so a bad request is turned away before it
// reaches the database or Stripe:
// 1. Netlify rate limit (config below): about 8 attempts a minute per visitor; extra
//    requests get HTTP 429 from Netlify's edge without this code running at all.
// 2. Request checks: JSON only, sent from a Rogers Made page (Origin), honeypot empty.
// 3. Reservation limits: a retry from the same browser replaces that customer's own
//    earlier checkout (proved with its private order code), and one email address
//    can hold at most two open checkouts and never reserve the same item twice.
// The Origin check only stops other websites and simple scripts (anything can fake a
// header), which is why it is one layer among several, not the only one.
import type { Config } from "@netlify/functions";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { and, asc, eq, gt, inArray, isNull, sql } from "drizzle-orm";
import { db } from "../../db/index.js";
import { orders, products, type OrderItem } from "../../db/schema.js";
import { json } from "../lib/shared.js";
import { isLiveSite } from "../lib/deploy.js";
import { ensurePreviewCleanup } from "../lib/preview-cleanup.js";
import { readPermissions } from "../lib/plaques.js";
import { SESSION_MINUTES, STALE_AFTER_MS, paymentMode, releaseOwnCheckout, resolveStaleReservations, stripeKey } from "../lib/orders.js";

class Refusal extends Error { constructor(msg: string, public status: number) { super(msg); } }

const str = (v: unknown, max = 200) => String(v ?? "").trim().slice(0, max);
const POSTCODE = /^[A-Za-z]{1,2}[0-9][A-Za-z0-9]?\s*[0-9][A-Za-z]{2}$/;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const same = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

// Open checkouts one email address may hold at once (waiting for payment on Stripe)
const MAX_OPEN_PER_EMAIL = 2;

// Pages allowed to start a checkout: the live site, this project's Netlify addresses
// (deploy previews and branch deploys) and, away from the live site, local development.
const SITE_ORIGINS = new Set(["https://rogersmade.co.uk", "https://www.rogersmade.co.uk"]);
const NETLIFY_ORIGIN = /^https:\/\/(?:[a-z0-9-]+--)?rogers-made-website\.netlify\.app$/;
const LOCAL_ORIGIN = /^http:\/\/(?:localhost|127\.0\.0\.1)(?::\d{1,5})?$/;
const allowedOrigin = (origin: string, live: boolean) =>
  SITE_ORIGINS.has(origin) || NETLIFY_ORIGIN.test(origin) || (!live && LOCAL_ORIGIN.test(origin));

// Shown when a visitor goes over a limit (Netlify's own 429 is handled by the checkout page)
const TOO_MANY = `You already have ${MAX_OPEN_PER_EMAIL} checkouts waiting for payment. Please finish or cancel one of them (use the Back link on the payment page), or wait about 30 minutes and try again. Your basket is saved.`;

function orderRef() {
  const d = new Date();
  const ymd = String(d.getFullYear()).slice(2) + String(d.getMonth() + 1).padStart(2, "0") + String(d.getDate()).padStart(2, "0");
  return "RM-" + ymd + "-" + randomBytes(4).toString("hex").toUpperCase().slice(0, 6);
}

export default async (req: Request) => {
  // Cheap request checks first: nothing below touches the database or Stripe until these pass
  const type = (req.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
  if (type !== "application/json") return json({ error: "Invalid request." }, 415);
  const requestOrigin = req.headers.get("origin") || "";
  if (!allowedOrigin(requestOrigin, isLiveSite()) || req.headers.get("sec-fetch-site") === "cross-site") {
    console.warn(`Checkout refused: request not sent from a Rogers Made page (origin ${JSON.stringify(requestOrigin.slice(0, 100))})`);
    return json({ error: "Invalid request." }, 403);
  }

  const key = stripeKey();
  // Test key: test payments anywhere. Live key: real payments, on the live site only.
  if (!paymentMode()) {
    console.error("Payments unavailable: Stripe key missing or invalid, or a live key outside the live site");
    return json({ error: "Online payment isn't available right now. Please try again later or get in touch." }, 503);
  }

  let body: any;
  try { body = await req.json(); } catch { return json({ error: "Invalid request." }, 400); }
  if (!body || typeof body !== "object") return json({ error: "Invalid request." }, 400);
  if (body.botField) return json({ error: "Invalid request." }, 400); // honeypot: hidden field only bots fill in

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

  // Reservations still pending after 2 hours are checked with Stripe (and released only
  // if unpaid). On the live site the scheduled release-stale-reservations function does
  // this every 15 minutes; Netlify doesn't run scheduled functions anywhere else, so
  // previews and local development still check here (always Stripe test mode there).
  // Deploy previews only: replaces copied customer details with test data, once per
  // preview database, before this checkout's order is saved (see lib/preview-cleanup.ts).
  await ensurePreviewCleanup();

  if (!isLiveSite()) await resolveStaleReservations().catch((err) => console.error("stale reservation check failed", err));

  // Retrying from the same browser: replace this customer's own earlier checkout. The
  // private order code proves it's theirs; a wrong code is ignored and releases nothing.
  // Stripe closes the old payment page first, and its reservation is only released
  // once Stripe confirms it ended unpaid. If Stripe can't be reached it keeps holding.
  const prevRef = str(body.previous?.ref, 40);
  const prevToken = str(body.previous?.token, 64);
  if (/^RM-[A-Z0-9-]{4,30}$/.test(prevRef) && /^[a-f0-9]{32}$/.test(prevToken)) {
    const [prev] = await db.select({ status: orders.status, sessionId: orders.stripeSessionId, cancelToken: orders.cancelToken })
      .from(orders).where(eq(orders.id, prevRef));
    if (!prev?.cancelToken || !same(prev.cancelToken, prevToken)) {
      console.warn(`Checkout: replacement of ${prevRef} refused (wrong private code); nothing released`);
    } else if (prev.status === "paid") {
      return json({ error: paidAlready(prevRef), previousPaid: true }, 409);
    } else if (prev.status === "pending" && prev.sessionId) {
      try {
        const outcome = await releaseOwnCheckout(prev.sessionId);
        if (outcome === "paid") return json({ error: paidAlready(prevRef), previousPaid: true }, 409);
        if (outcome === "released") console.log(`Order ${prevRef}: replaced by the customer's new checkout`);
      } catch (err) {
        console.error(`Could not close earlier checkout ${prevRef}; keeping its reservation`, err);
      }
    }
  }

  // Check stock and save the reservation in one transaction. The product rows are
  // locked, so checkouts for the same product run one at a time and can't both
  // take the last item. Stock itself is unchanged until payment is confirmed.
  const emailKey = customer.email.toLowerCase();
  let items: OrderItem[] = [];
  let delivery = 0;
  try {
    await db.transaction(async (tx) => {
      // Checkouts for the same email run one at a time (taken before the product locks,
      // always in this order), so two at once can't both slip under the limit.
      await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${"checkout:" + emailKey}))`);
      // Open checkouts this email already holds. After 2 hours an unfinished one is the
      // stale check's job, so it no longer counts against the customer.
      const open = await tx.select({ id: orders.id, items: orders.items }).from(orders).where(and(
        eq(orders.status, "pending"),
        sql`lower(${orders.email}) = ${emailKey}`,
        gt(orders.createdAt, new Date(Date.now() - STALE_AFTER_MS)),
      ));
      if (open.length >= MAX_OPEN_PER_EMAIL) throw new Refusal(TOO_MANY, 429);
      const mine = new Set(open.flatMap((o) => o.items.map((i) => i.id)));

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
        // The same customer can't reserve the same item again while an earlier checkout holds it
        if (mine.has(p.id)) {
          throw new Refusal(`You already have a checkout waiting for payment that includes "${p.name}". Please finish or cancel that payment (use the Back link on the payment page), or wait about 30 minutes and try again.`, 409);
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
        items.push({ id: p.id, name: p.name, qty, unitPence: p.pricePence, ...(note ? { note } : {}), ...(p.qrType === "personalised" ? { video: true as const } : p.qrType === "weekly" ? { weekly: true as const } : {}) });
        delivery = Math.max(delivery, p.deliveryPence); // one delivery charge per order (same rule as the basket)
      }
      // Personalised video plaques only: all four confirmations are required, whatever the
      // page showed. They are saved with the order and never sent to Stripe.
      const videoPlaque = items.some((i) => i.video);
      const permissions = videoPlaque ? readPermissions(body.videoPermissions) : null;
      if (videoPlaque && !permissions) {
        throw new Refusal("Please tick all the required video and delivery confirmations before you pay. If you can't see them, refresh this page. Your basket is saved.", 400);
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
        ...(videoPlaque ? { videoPermissions: permissions, fulfilment: "awaiting_video" } : {}),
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
    // No payment_method_types: Stripe shows the payment methods switched on in the Stripe
    // Dashboard (dynamic payment methods). The current Stripe API refuses that parameter.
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

  // The private code (already in the Stripe return links) lets this browser replace the
  // checkout if the customer comes back and tries again
  return json({ url: session.url, ref, token: cancelToken });
};

const paidAlready = (ref: string) =>
  `Good news: your earlier payment for order ${ref} has already gone through, so a second payment hasn't been started. Please check your email for your confirmation. If you'd like to place another order, press the button again.`;

// Netlify rate limit (supported on every plan; 2 code-based rules per project on the
// current plan, this is one of them). Counted per visitor (IP) on each site address.
// Requests over the limit get HTTP 429 from Netlify and never run this function.
export const config: Config = {
  path: "/api/checkout",
  method: ["POST"],
  rateLimit: { windowLimit: 8, windowSize: 60, aggregateBy: ["ip", "domain"] },
};
