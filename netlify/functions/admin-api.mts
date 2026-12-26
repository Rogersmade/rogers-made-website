// Private admin API. Every request must carry a valid Netlify Identity
// login token for a user with the "admin" role, otherwise it is refused.
import type { Config, Context } from "@netlify/functions";
import { purgeCache } from "@netlify/cache";
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { db } from "../../db/index.js";
import { orders, products, siteSettings } from "../../db/schema.js";
import {
  CATEGORIES, DEFAULT_VIDEO, PHOTO_MAX, PHOTO_TYPES, VIDEO_CHUNK, VIDEO_MAX,
  getVideoSettings, json, listProducts, toPublic,
} from "../lib/shared.js";
import { READ_ONLY_MESSAGE, deletableStore, writableStore } from "../lib/file-storage.js";
import { paymentMode } from "../lib/orders.js";
import { emailMode, emailStatus, sendDispatchEmail, sendSampleConfirmation, sendSampleDispatch } from "../lib/emails.js";
import { safeUrl } from "../lib/email-templates.js";
import { isLiveSite } from "../lib/deploy.js";
import { cleanupStatus, ensurePreviewCleanup } from "../lib/preview-cleanup.js";
import { QR_TYPES } from "../lib/qr.js";
import { handlePlaque, handleQr, plaquesForAdmin } from "../lib/qr-admin.js";
import { WEEKLY_DAYS, availableUntil, deliveryDue, plaquesBought, weeklyBought, workingDaysAfter } from "../lib/plaques.js";
import {
  PAST_PROJECTS_CACHE_TAG, PAST_PROJECTS_KEY, PAST_PROJECTS_MAX, cleanPastPhotos, getPastPhotos, isPastPhotoId,
  type PastPhoto,
} from "../lib/past-projects.js";

type Admin = { id: string; email: string };

// Where the login token is checked: the site's main public address (rogersmade.co.uk),
// falling back to the address of this request only if Netlify doesn't supply it.
// Every deploy of this site (live, previews, branch deploys) shares one Netlify
// Identity, so exactly the same tokens are accepted either way. Checking at the main
// address matters on private deploy previews: their visitor protection stops a
// request made from here (it can't carry the visitor's preview session), so asking
// the preview's own address would refuse every valid login as "expired".
function identityOrigin(req: Request, context?: Pick<Context, "site">) {
  try {
    const main = new URL(String(context?.site?.url || ""));
    if (main.protocol === "https:") return main.origin;
  } catch { /* not supplied or not a URL: use this request's address */ }
  return new URL(req.url).origin;
}

// Checks the login token with Netlify Identity and requires the admin role
async function authorise(req: Request, context?: Pick<Context, "site">): Promise<Admin | Response> {
  const auth = req.headers.get("authorization") || "";
  if (!/^Bearer [\w.-]+$/.test(auth)) return json({ error: "Please log in." }, 401);
  const origin = identityOrigin(req, context);
  let res: Response;
  try {
    res = await fetch(`${origin}/.netlify/identity/user`, { headers: { Authorization: auth } });
  } catch {
    return json({ error: "Login service unavailable. Please try again." }, 503);
  }
  if (!res.ok) {
    // Identity answers with JSON; anything else (e.g. a site-protection login page) means
    // the check never reached Identity. Logged so it's easy to spot; still refused.
    if (!(res.headers.get("content-type") || "").includes("json")) console.error(`Admin login check at ${origin} didn't reach Netlify Identity (HTTP ${res.status})`);
    return json({ error: "Your login has expired. Please log in again." }, 401);
  }
  const user = await res.json();
  const roles: string[] = user?.app_metadata?.roles || [];
  if (!roles.includes("admin")) return json({ error: "This account does not have admin access." }, 403);
  return { id: user.id, email: user.email };
}

// Uploads the server has started have IDs of this shape (the browser never picks one)
const UPLOAD_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

// Removes uploaded photos, only ever on the live site (see file-storage.ts)
async function deletePhotos(keys: string[]) {
  const store = deletableStore("product-photos");
  if (store) await Promise.all(keys.map((k) => store.delete(k)));
}

async function refreshShop() {
  try { await purgeCache({ tags: ["shop"] }); } catch (err) { console.error("cache purge failed", err); }
}

/* ---------- Product validation ---------- */

const str = (v: unknown, max: number) => String(v ?? "").trim().slice(0, max);
const strList = (v: unknown, maxItems: number, maxLen: number) =>
  (Array.isArray(v) ? v : []).map((s) => str(s, maxLen)).filter(Boolean).slice(0, maxItems);
const money = (v: unknown) => {
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 && n <= 100000 ? Math.round(n * 100) : null;
};

function cleanImages(v: unknown) {
  const list = (Array.isArray(v) ? v : []).slice(0, 5).map((im) => {
    const src = typeof im === "string" ? im : str((im as { src?: string })?.src, 300);
    const fit = typeof im === "object" && (im as { fit?: string })?.fit === "contain";
    return { src, fit };
  });
  if (list.some((im) => !/^\/(assets\/images\/products\/[\w.-]+|uploads\/[a-z0-9-]+\.(jpg|png|webp))$/.test(im.src))) return null;
  return list.map((im) => (im.fit ? { src: im.src, fit: "contain" } : im.src));
}

function parseProduct(body: Record<string, unknown>) {
  const name = str(body.name, 150);
  if (!name) return { error: "Please enter a product name." };
  const category = str(body.category, 40);
  if (!CATEGORIES.some((c) => c.id === category)) return { error: "Please choose a category." };
  const pricePence = money(body.price);
  if (pricePence === null) return { error: "Please enter a valid price." };
  const deliveryPence = money(body.delivery ?? 0);
  if (deliveryPence === null) return { error: "Please enter a valid delivery cost." };
  const stock = Number(body.stock);
  if (!Number.isInteger(stock) || stock < 0 || stock > 99999) return { error: "Stock must be a whole number (0 or more)." };
  const images = cleanImages(body.images);
  if (!images) return { error: "One of the photos is not valid. Please remove it and try again." };
  const details = (Array.isArray(body.details) ? body.details : [])
    .map((d) => [str(Array.isArray(d) ? d[0] : "", 60), str(Array.isArray(d) ? d[1] : "", 300)] as [string, string])
    .filter((d) => d[0] && d[1])
    .slice(0, 20);
  // QR plaque type. Left as it is when not sent (e.g. by an admin page opened before this existed).
  const qrType = body.qrType === undefined ? undefined : str(body.qrType, 20);
  if (qrType !== undefined && !QR_TYPES.includes(qrType)) return { error: "Please choose a valid QR plaque type." };
  const deliveryNote = str(body.deliveryNote, 200);
  if (qrType && !deliveryNote) return { error: "QR plaques need a delivery note, so customers see how long production and delivery take before they pay." };
  return {
    data: {
      name, category, pricePence, deliveryPence, stock, images, details, deliveryNote,
      ...(qrType === undefined ? {} : { qrType }),
      personalisation: str(body.personalisation, 600),
      summary: str(body.summary, 300),
      description: strList(body.description, 20, 3000),
      features: strList(body.features, 20, 300),
      featuresTitle: str(body.featuresTitle, 60),
      badge: str(body.badge, 40),
    },
  };
}

const slugify = (s: string) =>
  s.toLowerCase().normalize("NFKD").replace(/[̀-ͯ]/g, "").replace(/&/g, " and ")
    .replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60) || "product";

const uploadKeys = (images: unknown[]) =>
  images.map((im) => (typeof im === "string" ? im : (im as { src: string }).src))
    .filter((s) => s.startsWith("/uploads/")).map((s) => s.slice("/uploads/".length));

/* ---------- Orders ---------- */

const FULFILMENT = ["new", "processing", "dispatched", "completed"];
type OrderRow = typeof orders.$inferSelect;

// Shape used by the admin Orders tab (amounts in pounds, like products)
function toAdminOrder(o: OrderRow, emails: Record<string, unknown> = {}) {
  return {
    ref: o.id,
    createdAt: o.createdAt,
    paidAt: o.paidAt,
    payment: o.status, // pending | paid | failed | expired | refunded
    fulfilment: o.fulfilment,
    fulfilmentUpdatedAt: o.fulfilmentUpdatedAt,
    customerName: o.customerName,
    email: o.email,
    phone: o.phone,
    address: o.address,
    notes: o.notes,
    items: o.items.map((i) => ({ id: i.id, name: i.name, qty: i.qty, unit: i.unitPence / 100, note: i.note || "" })),
    subtotal: o.subtotalPence / 100,
    delivery: o.deliveryPence / 100,
    total: o.totalPence / 100,
    refunded: o.refundedPence / 100,
    refundedAt: o.refundedAt,
    paymentIntentId: o.paymentIntentId,
    stockConflict: o.stockConflict,
    tracking: { carrier: o.trackingCarrier, number: o.trackingNumber, url: o.trackingUrl },
    emails, // { confirmation, owner_copy, dispatch, "refund:<total>", "refund_owner:<total>" } → { status, to, test, sentAt, error, kind, refund? }
  };
}

// Customer details are only ever sent to the admin from the published live site.
// Every other deploy (deploy previews, branch deploys, older production deploys,
// local development) runs on a copy of the live database that still holds real
// customers' details, so it gets this shape instead. It's an allow-list: only the
// fields named here leave the API, so any customer field added later stays hidden
// off the live site. Left out: name, email, phone, address, notes, personalisation
// notes, the Stripe payment reference, and each email's recipient and error text.
function toHiddenOrder(o: OrderRow, emails: Record<string, any> = {}) {
  return {
    ref: o.id,
    createdAt: o.createdAt,
    paidAt: o.paidAt,
    payment: o.status,
    fulfilment: o.fulfilment,
    fulfilmentUpdatedAt: o.fulfilmentUpdatedAt,
    items: o.items.map((i) => ({ id: i.id, name: i.name, qty: i.qty, unit: i.unitPence / 100, note: "" })),
    subtotal: o.subtotalPence / 100,
    delivery: o.deliveryPence / 100,
    total: o.totalPence / 100,
    refunded: o.refundedPence / 100,
    refundedAt: o.refundedAt,
    stockConflict: o.stockConflict,
    tracking: { carrier: o.trackingCarrier, number: o.trackingNumber, url: o.trackingUrl },
    emails: Object.fromEntries(Object.entries(emails).map(([key, e]) => [key, { status: e?.status, test: e?.test, sentAt: e?.sentAt, kind: e?.kind, ...(e?.refund ? { refund: e.refund } : {}) }])),
    customerHidden: true,
  };
}

// Decided from where this code is running (never from the request or a setting).
// If the live site can't be confirmed, details are hidden.
const showCustomerDetails = () => isLiveSite();

const withEmails = async (rows: OrderRow[]) => {
  const show = showCustomerDetails();
  const map = await emailStatus(rows.map((r) => r.id)).catch((err) => { console.error("email status", err); return new Map(); });
  const plaques = await plaquesForAdmin(rows); // QR codes and permissions; no customer details
  return rows.map((r) => ({
    ...(show ? toAdminOrder(r, map.get(r.id) || {}) : toHiddenOrder(r, map.get(r.id) || {})),
    ...(plaques.has(r.id) ? { plaque: plaques.get(r.id) } : {}),
    // Weekly plaques: worked out from the payment time already on the order
    ...(weeklyBought(r) ? { weekly: {
      bought: weeklyBought(r), productionDue: r.paidAt && workingDaysAfter(r.paidAt, WEEKLY_DAYS),
      // Sent with a personalised plaque, it has that plaque's delivery date instead
      deliveryDue: r.paidAt && !plaquesBought(r) ? deliveryDue(r.paidAt) : null,
      availableUntil: r.fulfilment === "dispatched" && r.fulfilmentUpdatedAt ? availableUntil(r.fulfilmentUpdatedAt) : null,
    } } : {}),
  }));
};

/* ---------- Handler ---------- */

export default async (req: Request, context: Context) => {
  const admin = await authorise(req, context);
  if (admin instanceof Response) return admin;

  // Deploy previews only: replaces copied customer details with test data, once per
  // preview database, before anything reads orders (see lib/preview-cleanup.ts).
  await ensurePreviewCleanup();

  const path = new URL(req.url).pathname.replace(/^\/api\/admin\/?/, "").replace(/\/$/, "");
  const method = req.method;

  try {
    if (path === "me" && method === "GET") return json({ email: admin.email, emailMode: emailMode() });

    // Read-only: the database branch ID this deploy is connected to and the preview
    // clean-up status, for the Orders tab. Admins only (checked above); changes nothing.
    if (path === "database" && method === "GET") return json(await cleanupStatus());

    /* Products */
    if (path === "products" && method === "GET") {
      const rows = await listProducts();
      return json({ categories: CATEGORIES, products: rows.map(toPublic) });
    }

    if (path === "products" && method === "POST") {
      const parsed = parseProduct(await req.json());
      if ("error" in parsed) return json({ error: parsed.error }, 400);
      const base = slugify(parsed.data.name);
      const taken = new Set((await db.select({ id: products.id }).from(products)).map((r) => r.id));
      let id = base;
      for (let n = 2; taken.has(id); n++) id = `${base}-${n}`;
      const [{ max }] = await db.select({ max: sql<number>`coalesce(max(${products.sortOrder}), 0)` }).from(products);
      const [row] = await db.insert(products).values({ id, ...parsed.data, sortOrder: Number(max) + 10 }).returning();
      await refreshShop();
      return json({ product: toPublic(row) }, 201);
    }

    // Manual shop order: the full list of product IDs, first to last, from the admin's
    // drag-and-drop list. Only each product's existing sort_order number changes (10, 20,
    // 30…), in one update; nothing else about any product is touched. New products are
    // still added after the highest number (above), so they appear at the bottom.
    // ("product-order", not "products/order", so it can never clash with a product's ID.)
    if (path === "product-order" && method === "PUT") {
      const body = await req.json().catch(() => null);
      const ids: unknown = body?.ids;
      if (!Array.isArray(ids) || !ids.length || ids.length > 1000 || !ids.every((v) => typeof v === "string") || new Set(ids).size !== ids.length) {
        return json({ error: "The new order could not be read. Please refresh the page and try again." }, 400);
      }
      const current = (await db.select({ id: products.id }).from(products)).map((r) => r.id);
      const wanted = new Set(ids as string[]);
      if (current.length !== wanted.size || !current.every((id) => wanted.has(id))) {
        return json({ error: "Products were added or removed since this page was opened. Please refresh the page and arrange them again." }, 409);
      }
      const positions = sql.join((ids as string[]).map((id, i) => sql`when ${id} then ${(i + 1) * 10}::integer`), sql` `);
      await db.update(products).set({ sortOrder: sql`(case ${products.id} ${positions} end)` }).where(inArray(products.id, ids as string[]));
      await refreshShop();
      return json({ ok: true });
    }

    const productMatch = /^products\/([a-z0-9-]+)$/.exec(path);
    if (productMatch && (method === "PUT" || method === "DELETE")) {
      const id = productMatch[1];
      const [existing] = await db.select().from(products).where(eq(products.id, id));
      if (!existing) return json({ error: "Product not found." }, 404);

      if (method === "DELETE") {
        await db.delete(products).where(eq(products.id, id));
        await deletePhotos(uploadKeys(existing.images));
        await refreshShop();
        return json({ ok: true });
      }

      const body = await req.json();
      const parsed = parseProduct(body);
      if ("error" in parsed) return json({ error: parsed.error }, 400);
      // A sale may have reduced stock since the editor was opened. stockWas is the stock
      // the editor started from: if the admin didn't change the number, stock isn't written
      // at all; if they did, it's only saved while the stored stock is still stockWas
      // (checked inside the update itself, so a sale at the same moment can't slip through).
      const { stock, ...rest } = parsed.data;
      const known = Number.isInteger(body.stockWas);
      const stockWas: number = known ? body.stockWas : existing.stock;
      // No stockWas: an Admin page opened before this check existed. It can't say whether
      // the number was edited, so it may only save if stock is the same.
      if (!known && stock !== existing.stock) {
        return json({ error: "The stock number may be out of date. Nothing has been saved. Please refresh the page and make your changes again." }, 409);
      }
      const changed = stock !== stockWas;
      const [row] = await db.update(products)
        .set({ ...rest, ...(changed ? { stock } : {}), updatedAt: new Date() })
        .where(changed ? and(eq(products.id, id), eq(products.stock, stockWas)) : eq(products.id, id))
        .returning();
      if (!row) {
        const [now] = await db.select({ stock: products.stock }).from(products).where(eq(products.id, id));
        if (!now) return json({ error: "Product not found." }, 404);
        return json({
          error: `Stock has changed from ${stockWas} to ${now.stock} since you opened this product, most likely because of a sale. Nothing has been saved yet. Check the stock number, then press Save again.`,
          currentStock: now.stock,
        }, 409);
      }
      // Remove photos that were taken off this product
      const kept = new Set(uploadKeys(row.images));
      await deletePhotos(uploadKeys(existing.images).filter((k) => !kept.has(k)));
      await refreshShop();
      return json({ product: toPublic(row) });
    }

    /* Orders (read-only except the fulfilment status; payment status is set only by the Stripe webhook) */
    if (path === "orders" && method === "GET") {
      const rows = await db.select().from(orders).orderBy(desc(orders.createdAt)).limit(1000);
      return json({ orders: await withEmails(rows), customerDetailsHidden: !showCustomerDetails(), emailMode: emailMode(), paymentMode: paymentMode() || "unavailable" });
    }

    // "Send test email": a sample confirmation for a made-up order, always to the test
    // inbox with [TEST] in the subject. Touches no order, payment, stock or status.
    if (path === "emails/test" && method === "POST") {
      try {
        const sent = await sendSampleConfirmation();
        return json({ ok: true, to: sent.to, subject: sent.subject, emailMode: emailMode() });
      } catch (err: any) {
        console.error("sample email failed", err?.message || err);
        return json({ error: `The test email couldn't be sent: ${String(err?.message || err).slice(0, 200)}` }, 502);
      }
    }

    // "Send test dispatch email": a sample dispatch notification for the same made-up
    // order, always to the test inbox with [TEST] in the subject. Touches nothing stored.
    if (path === "emails/test-dispatch" && method === "POST") {
      try {
        const sent = await sendSampleDispatch();
        return json({ ok: true, to: sent.to, subject: sent.subject, emailMode: emailMode() });
      } catch (err: any) {
        console.error("sample dispatch email failed", err?.message || err);
        return json({ error: `The test dispatch email couldn't be sent: ${String(err?.message || err).slice(0, 200)}` }, 502);
      }
    }

    // Personalised video plaques: the video, its QR codes and the steps up to "made"
    const plaqueMatch = /^orders\/([A-Za-z0-9-]{1,40})\/((?:plaque|codes)(?:\/[0-9a-z]+)?)$/.exec(path);
    if (plaqueMatch) {
      const result = await handlePlaque(plaqueMatch[1], plaqueMatch[2], method, await req.json().catch(() => ({})));
      if ("error" in result) return json({ error: result.error }, result.status);
      const [row] = await db.select().from(orders).where(eq(orders.id, plaqueMatch[1]));
      const [order] = await withEmails([row]);
      return json({ order, ...result });
    }

    const orderMatch = /^orders\/([A-Za-z0-9-]{1,40})$/.exec(path);
    if (orderMatch && method === "PUT") {
      const body = await req.json().catch(() => ({}));
      const changes: Partial<OrderRow> = {};
      if (body?.fulfilment !== undefined) {
        const fulfilment = str(body.fulfilment, 20);
        // Orders with a personalised video plaque have their own steps (lib/plaques.ts)
        const [o] = await db.select({ items: orders.items, fulfilment: orders.fulfilment }).from(orders).where(eq(orders.id, orderMatch[1]));
        if (o && plaquesBought(o)) {
          if (fulfilment !== "dispatched" || !["made", "dispatched"].includes(o.fulfilment)) return json({ error: "Mark the plaque as made before dispatching the order." }, 409);
        } else if (!FULFILMENT.includes(fulfilment) && !(fulfilment === "made" && o && weeklyBought(o))) return json({ error: "Please choose a valid order status." }, 400);
        changes.fulfilment = fulfilment;
        // A plaque's 12 and 24 months run from dispatch, so saving "dispatched" again (for
        // example with new tracking details) keeps the original date
        if (!(o && fulfilment === "dispatched" && o.fulfilment === "dispatched" && (plaquesBought(o) || weeklyBought(o)))) changes.fulfilmentUpdatedAt = new Date();
      }
      // Optional tracking details, included in the dispatch email
      if (body?.tracking && typeof body.tracking === "object") {
        const url = str(body.tracking.url, 500);
        if (url && !safeUrl(url)) return json({ error: "The tracking link must start with https://" }, 400);
        changes.trackingCarrier = str(body.tracking.carrier, 60);
        changes.trackingNumber = str(body.tracking.number, 80);
        changes.trackingUrl = url;
      }
      if (!Object.keys(changes).length) return json({ error: "Nothing to update." }, 400);
      const [before] = await db.select({ fulfilment: orders.fulfilment }).from(orders).where(eq(orders.id, orderMatch[1]));
      const [row] = await db.update(orders)
        .set(changes)
        .where(and(eq(orders.id, orderMatch[1]), inArray(orders.status, ["paid", "refunded"])))
        .returning();
      if (!row) {
        const [exists] = await db.select({ id: orders.id }).from(orders).where(eq(orders.id, orderMatch[1]));
        return exists
          ? json({ error: "Only paid orders can be moved through the order stages." }, 409)
          : json({ error: "Order not found." }, 404);
      }
      // Marked Dispatched: email the customer (at most once per order; refunded orders aren't emailed).
      // A failed email doesn't undo the status change; it is retried automatically.
      let dispatchEmail: string | null = null;
      if (changes.fulfilment === "dispatched" && before?.fulfilment !== "dispatched" && row.status === "paid") {
        dispatchEmail = await sendDispatchEmail(row.id);
      }
      const [order] = await withEmails([row]);
      return json({ order, dispatchEmail });
    }

    /* Photo upload (already resized in the browser) */
    if (path === "photos" && method === "POST") {
      const store = writableStore("product-photos");
      if (!store) return json({ error: READ_ONLY_MESSAGE }, 409);
      const type = (req.headers.get("content-type") || "").split(";")[0];
      const ext = PHOTO_TYPES[type];
      if (!ext) return json({ error: "Photos must be JPEG, PNG or WebP." }, 400);
      const buf = await req.arrayBuffer();
      if (!buf.byteLength || buf.byteLength > PHOTO_MAX) return json({ error: "That photo is too large." }, 400);
      const key = `${crypto.randomUUID()}.${ext}`;
      const { modified } = await store.set(key, buf, { metadata: { contentType: type }, onlyIfNew: true });
      if (!modified) return json({ error: "That photo couldn't be saved. Please try again." }, 409);
      return json({ src: `/uploads/${key}` }, 201);
    }

    /* Past Projects gallery (up to 60 photos, already resized in the browser) */
    if (path === "past-projects" && method === "GET") return json(pastProjectsBody(await getPastPhotos()));

    const pastMatch = /^past-projects(?:\/([^/]+))?$/.exec(path);
    if (pastMatch && (method === "POST" || method === "PUT" || method === "DELETE")) {
      // Older production deploys share the live database, so they can't change the gallery
      const store = writableStore("product-photos");
      if (!store) return json({ error: READ_ONLY_MESSAGE }, 409);
      const id = pastMatch[1];

      // Add a photo (shown first in the gallery)
      if (!id && method === "POST") {
        if ((await getPastPhotos()).length >= PAST_PROJECTS_MAX) return json({ error: GALLERY_FULL }, 409);
        const key = await savePhoto(req, store);
        if (key instanceof Response) return key;
        const photo: PastPhoto = { id: crypto.randomUUID(), src: `/uploads/${key}`, addedAt: new Date().toISOString() };
        const { after } = await changePastPhotos((list) => (list.length >= PAST_PROJECTS_MAX ? null : [photo, ...list]));
        if (!after) { await store.delete(key); return json({ error: GALLERY_FULL }, 409); }
        await refreshPastProjects();
        return json({ ...pastProjectsBody(after), photo }, 201);
      }

      if (!id || !isPastPhotoId(id)) return json({ error: "Photo not found." }, 404);

      // Replace a photo: the new one takes the same place in the gallery
      if (method === "PUT") {
        if (!(await getPastPhotos()).some((p) => p.id === id)) return json({ error: PHOTO_GONE }, 404);
        const key = await savePhoto(req, store);
        if (key instanceof Response) return key;
        const src = `/uploads/${key}`;
        const { before, after } = await changePastPhotos((list) =>
          list.some((p) => p.id === id) ? list.map((p) => (p.id === id ? { ...p, src } : p)) : null);
        if (!after) { await store.delete(key); return json({ error: PHOTO_GONE }, 404); }
        await deletePhotos(uploadKeys(before.filter((p) => p.id === id).map((p) => p.src)));
        await refreshPastProjects();
        return json({ ...pastProjectsBody(after), photo: after.find((p) => p.id === id) });
      }

      // Delete a photo
      if (method === "DELETE") {
        const { before, after } = await changePastPhotos((list) =>
          list.some((p) => p.id === id) ? list.filter((p) => p.id !== id) : null);
        if (!after) return json({ error: PHOTO_GONE }, 404);
        await deletePhotos(uploadKeys(before.filter((p) => p.id === id).map((p) => p.src)));
        await refreshPastProjects();
        return json(pastProjectsBody(after));
      }
    }

    /* QR codes on plaques */
    if (path === "qr" || path.startsWith("qr/")) return await handleQr(path, method, req);

    /* Homepage video */
    if (path === "video" && method === "GET") return json({ video: await getVideoSettings() });

    // Every homepage video change is refused on older production deploys: they share the
    // live database, so they would change the live homepage.
    if (path.startsWith("video") && method !== "GET" && !writableStore("homepage-video")) {
      return json({ error: READ_ONLY_MESSAGE }, 409);
    }

    if (path === "video" && method === "PUT") {
      const body = await req.json();
      const current = await getVideoSettings();
      let next = { ...current };
      if (typeof body.enabled === "boolean") next.enabled = body.enabled;
      if (body.restoreOriginal === true) {
        if (current.uploadId) await deleteVideo(current.uploadId);
        if (current.poster?.startsWith("/uploads/")) await deletePhotos([current.poster.slice("/uploads/".length)]);
        next = { ...DEFAULT_VIDEO, enabled: next.enabled };
      }
      await saveVideoSettings(next);
      return json({ video: next });
    }

    // Starts a video upload. The server picks the ID and records that it started it,
    // so parts can only be sent to uploads started here, never to an existing video.
    if (path === "video/upload" && method === "POST") {
      const store = writableStore("homepage-video")!;
      const uploadId = crypto.randomUUID();
      const { modified } = await store.setJSON(`${uploadId}/upload`, { startedAt: new Date().toISOString() }, { onlyIfNew: true });
      if (!modified) return json({ error: "The upload couldn't start. Please try again." }, 409);
      return json({ uploadId, chunkSize: VIDEO_CHUNK }, 201);
    }

    const chunkMatch = /^video\/upload\/([^/]+)\/(\d{1,2})$/.exec(path);
    if (chunkMatch && method === "PUT") {
      const [, uploadId, idx] = chunkMatch;
      if (!UPLOAD_ID.test(uploadId)) return json({ error: "This upload wasn't started here. Please try again." }, 404);
      if (Number(idx) * VIDEO_CHUNK >= VIDEO_MAX) return json({ error: "The video is too large." }, 400);
      const buf = await req.arrayBuffer();
      if (!buf.byteLength || buf.byteLength > VIDEO_CHUNK) return json({ error: "Upload part has the wrong size." }, 400);
      const store = writableStore("homepage-video")!;
      if (await store.getMetadata(`${uploadId}/manifest`)) {
        return json({ error: "This video has already been published and can't be changed." }, 409);
      }
      if (!(await store.getMetadata(`${uploadId}/upload`))) {
        return json({ error: "This upload wasn't started here. Please try again." }, 404);
      }
      // Write-once: a part that has already arrived is never replaced. A repeat of the
      // same part (the browser retrying after a dropped connection) keeps the first copy.
      const { modified } = await store.set(`${uploadId}/${Number(idx)}`, buf, { onlyIfNew: true });
      return json({ ok: true, alreadyReceived: !modified });
    }

    if (path === "video/publish" && method === "POST") {
      const body = await req.json();
      const uploadId = str(body.uploadId, 60);
      const size = Number(body.size);
      if (!UPLOAD_ID.test(uploadId) || !Number.isInteger(size) || size <= 0 || size > VIDEO_MAX) {
        return json({ error: "Upload details are not valid." }, 400);
      }
      const chunks = Math.ceil(size / VIDEO_CHUNK);
      const store = writableStore("homepage-video")!;
      if (!(await store.getMetadata(`${uploadId}/upload`))) return json({ error: "Upload details are not valid." }, 400);
      for (let i = 0; i < chunks; i++) {
        const meta = await store.getMetadata(`${uploadId}/${i}`);
        if (!meta) return json({ error: "Part of the video didn't upload. Please try again." }, 400);
      }
      const poster = typeof body.poster === "string" && /^\/uploads\/[a-z0-9-]+\.(jpg|webp)$/.test(body.poster) ? body.poster : DEFAULT_VIDEO.poster;
      // Write-once: a published video's details can never be replaced
      const { modified } = await store.setJSON(`${uploadId}/manifest`, { size, chunkSize: VIDEO_CHUNK, chunks, type: "video/mp4" }, { onlyIfNew: true });
      if (!modified) return json({ error: "This video has already been published." }, 409);
      const current = await getVideoSettings();
      const next = {
        enabled: current.enabled, custom: true, uploadId, size,
        src: `/media/video/${uploadId}.mp4`, poster, updatedAt: new Date().toISOString(),
      };
      await saveVideoSettings(next);
      if (current.uploadId && current.uploadId !== uploadId) await deleteVideo(current.uploadId);
      if (current.poster?.startsWith("/uploads/") && current.poster !== poster) {
        await deletePhotos([current.poster.slice("/uploads/".length)]);
      }
      return json({ video: next });
    }

    return json({ error: "Not found" }, 404);
  } catch (err) {
    console.error("admin-api error", err);
    return json({ error: "Something went wrong. Please try again." }, 500);
  }
};

async function saveVideoSettings(value: object) {
  await db.insert(siteSettings).values({ key: "homepage_video", value })
    .onConflictDoUpdate({ target: siteSettings.key, set: { value, updatedAt: new Date() } });
  await refreshShop();
}

/* ---------- Past Projects gallery ---------- */

const GALLERY_FULL = `All ${PAST_PROJECTS_MAX} spaces are in use. Delete or replace a photo to add another.`;
const PHOTO_GONE = "That photo is no longer in the gallery. Please refresh the page.";

const pastProjectsBody = (photos: PastPhoto[]) => ({ photos, max: PAST_PROJECTS_MAX, used: photos.length });

// Saves one uploaded photo (the request body) as a new file. Returns its key, or the
// error response to send back. Same checks as product photo uploads.
async function savePhoto(req: Request, store: NonNullable<ReturnType<typeof writableStore>>): Promise<string | Response> {
  const type = (req.headers.get("content-type") || "").split(";")[0];
  const ext = PHOTO_TYPES[type];
  if (!ext) return json({ error: "Photos must be JPEG, PNG or WebP." }, 400);
  const buf = await req.arrayBuffer();
  if (!buf.byteLength || buf.byteLength > PHOTO_MAX) return json({ error: "That photo is too large." }, 400);
  const key = `${crypto.randomUUID()}.${ext}`;
  const { modified } = await store.set(key, buf, { metadata: { contentType: type }, onlyIfNew: true });
  if (!modified) return json({ error: "That photo couldn't be saved. Please try again." }, 409);
  return key;
}

// Changes the gallery list in one transaction. The row is locked, so two changes made
// at the same moment (e.g. two admin tabs) are applied one after the other and never
// lose a photo or go over the limit. `change` returns the new list, or null for no change.
async function changePastPhotos(change: (photos: PastPhoto[]) => PastPhoto[] | null) {
  return db.transaction(async (tx) => {
    await tx.insert(siteSettings).values({ key: PAST_PROJECTS_KEY, value: { photos: [] } }).onConflictDoNothing();
    const [row] = await tx.select().from(siteSettings).where(eq(siteSettings.key, PAST_PROJECTS_KEY)).for("update");
    const before = cleanPastPhotos(row?.value);
    const after = change(before);
    if (after) {
      await tx.update(siteSettings).set({ value: { photos: after }, updatedAt: new Date() }).where(eq(siteSettings.key, PAST_PROJECTS_KEY));
    }
    return { before, after };
  });
}

async function refreshPastProjects() {
  try { await purgeCache({ tags: [PAST_PROJECTS_CACHE_TAG] }); } catch (err) { console.error("cache purge failed", err); }
}

// Removes an old video's files, only ever on the live site (see file-storage.ts)
async function deleteVideo(uploadId: string) {
  const store = deletableStore("homepage-video");
  if (!store) return;
  const { blobs } = await store.list({ prefix: `${uploadId}/` });
  await Promise.all(blobs.map((b) => store.delete(b.key)));
}

export const config: Config = { path: "/api/admin/*" };
