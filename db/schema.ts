import { sql } from "drizzle-orm";
import { pgTable, text, integer, jsonb, timestamp, boolean, check, index } from "drizzle-orm/pg-core";

// One row per shop product. Prices are stored in pence to avoid rounding errors.
export const products = pgTable("products", {
  id: text().primaryKey(),
  name: text().notNull(),
  category: text().notNull(),
  pricePence: integer("price_pence").notNull(),
  deliveryPence: integer("delivery_pence").notNull().default(0),
  deliveryNote: text("delivery_note").notNull().default(""),
  stock: integer().notNull().default(0),
  personalisation: text().notNull().default(""),
  summary: text().notNull().default(""),
  description: jsonb().$type<string[]>().notNull().default([]),
  features: jsonb().$type<string[]>().notNull().default([]),
  featuresTitle: text("features_title").notNull().default(""),
  images: jsonb().$type<(string | { src: string; fit?: string })[]>().notNull().default([]),
  details: jsonb().$type<[string, string][]>().notNull().default([]),
  badge: text().notNull().default(""),
  sortOrder: integer("sort_order").notNull().default(0),
  // "" for ordinary products, "weekly" or "personalised" for QR code plaques. Decides the
  // instructions, WhatsApp link and email wording, so none of it depends on the product's name.
  qrType: text("qr_type").notNull().default(""),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
}, (t) => [check("products_stock_not_negative", sql`${t.stock} >= 0`)]);

// Small key/value settings, e.g. the homepage video.
export const siteSettings = pgTable("site_settings", {
  key: text().primaryKey(),
  value: jsonb().notNull(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
});

// One row per online checkout. Created as "pending" just before the customer is
// sent to Stripe: a pending order reserves its items, so nobody else can check out
// the same last piece. Marked "paid" (and stock reduced) only once Stripe confirms
// payment; released (expired/failed) when Stripe says the checkout ended unpaid.
// status = payment status: pending | paid | failed | expired | refunded
// fulfilment = order progress set in the admin: new | processing | dispatched | completed,
//   or one of PLAQUE_STAGES (lib/plaques.ts) for orders with a personalised video plaque;
//   orders with a weekly plaque can also be marked as made
// video: true marks a personalised video plaque and weekly: true a weekly motivational plaque,
// as they were when the order was placed
export type OrderItem = { id: string; name: string; qty: number; unitPence: number; note?: string; video?: true; weekly?: true };
// What the customer agreed to at checkout for a personalised video plaque, with the exact
// wording they saw. Never sent to Stripe.
export type VideoPermissions = {
  version: string; agreedAt: string; wording: { own: string; youtube: string; children: string; marketing: string; delivery?: string };
  own: true; youtube: true; children: true; marketing: boolean; marketingWithdrawnAt?: string;
  delivery?: true; // the delivery period, which starts when the video is approved
};
// Dates behind a personalised order's video, changed only by the admin's plaque steps
// (lib/qr-admin.ts). All times are ISO text. Nothing personal is kept here.
export type PlaqueLog = {
  firstApprovedAt?: string; // the original approval: never replaced by a later one
  lastApprovedAt?: string; // the last video approved, while it can still be used
  changes?: number; // changes the customer asked for before dispatch
  missed?: string; // a latest delivery date ("2027-01-05") that had passed before the clock was stopped
  // The customer has asked for a different video and it hasn't been approved yet
  pending?: { at: string; stage: string; startedAt?: string; rejected?: true; remindedAt?: string };
  before?: { stage: string; startedAt?: string; log: PlaqueLog }; // to undo the last approval
};
export const orders = pgTable("orders", {
  id: text().primaryKey(), // order reference, e.g. RM-261128-4F7K2Q
  stripeSessionId: text("stripe_session_id").unique(),
  status: text().notNull().default("pending"), // pending | paid | failed | expired | refunded
  items: jsonb().$type<OrderItem[]>().notNull(),
  subtotalPence: integer("subtotal_pence").notNull(),
  deliveryPence: integer("delivery_pence").notNull(),
  totalPence: integer("total_pence").notNull(),
  customerName: text("customer_name").notNull(),
  email: text().notNull(),
  phone: text().notNull().default(""),
  address: jsonb().$type<Record<string, string>>().notNull(),
  notes: text().notNull().default(""),
  paymentIntentId: text("payment_intent_id"),
  livemode: boolean().notNull().default(false),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  paidAt: timestamp("paid_at"),
  fulfilment: text().notNull().default("new"),
  fulfilmentUpdatedAt: timestamp("fulfilment_updated_at"),
  refundedPence: integer("refunded_pence").notNull().default(0),
  refundedAt: timestamp("refunded_at"),
  cancelToken: text("cancel_token"), // lets the customer's own browser release the reservation via Stripe's Back link
  stockConflict: boolean("stock_conflict").notNull().default(false), // paid, but there wasn't enough stock left
  // Optional tracking details added in the admin and included in the dispatch email
  trackingCarrier: text("tracking_carrier").notNull().default(""),
  trackingNumber: text("tracking_number").notNull().default(""),
  trackingUrl: text("tracking_url").notNull().default(""),
  // Orders with a personalised video plaque only
  videoPermissions: jsonb("video_permissions").$type<VideoPermissions>(),
  productionStartedAt: timestamp("production_started_at"), // when the current video was approved: the 7 working days and the 30 days start here
  plaqueLog: jsonb("plaque_log").$type<PlaqueLog>(),
});

// One row per personalised video plaque QR code: https://rogersmade.co.uk/q/<id>.
// The id is random, engraved on the plaque, never changed and never reused. This table is
// the master record; scans never read it. What a scan needs (the video ID and format of
// ACTIVE codes only) is copied to file storage when something is saved (lib/qr-admin.ts).
// Customer details stay in the order. changes: when and why the video was changed after dispatch. status: active | deactivated | deleted (details removed)
export type VideoChange = { at: string; reason: "customer" | "content" | "fault"; usedFree?: true };
export const qrCodes = pgTable("qr_codes", {
  id: text().primaryKey(),
  orderId: text("order_id").references(() => orders.id, { onDelete: "set null" }),
  youtubeId: text("youtube_id").notNull().default(""),
  videoFormat: text("video_format").notNull().default("video"), // shorts | video
  status: text().notNull().default("active"),
  checkedAt: timestamp("checked_at"), // when the owner confirmed this video is suitable
  testedAt: timestamp("tested_at"), // when the owner confirmed the code opens the right video
  replacementUsedAt: timestamp("replacement_used_at"), // the customer's one free change after dispatch
  changes: jsonb().$type<VideoChange[]>(),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
}, (t) => [index("qr_codes_order_id_idx").on(t.orderId)]);

// One row per order email (id = "<order ref>:<kind>"). The row is claimed before
// sending, so each email goes out at most once even if Stripe repeats an event or
// two requests arrive together. Failed sends are retried by retry-order-emails.
// kind: confirmation (to the customer) | owner_copy (to Rogers Made) | dispatch
//       | refund (to the customer) | refund_owner (to Rogers Made)
//       | video_replacement (to the customer: this video can't be used, or a reminder to send the new one)
// Refund emails are one pair per refund: id = "<order ref>:refund:<total refunded in pence>".
// status: queued | sending | sent | failed | skipped
export type RefundEmailDetails = { amountPence: number; totalRefundedPence: number; full: boolean; refundedAt: string };
// reason: why the video can't be used, or "reminder" for a new video that hasn't arrived
export type VideoEmailDetails = { reason: string; note: string; sendBy?: string; canContinue?: boolean };
export const orderEmails = pgTable("order_emails", {
  id: text().primaryKey(),
  orderId: text("order_id").notNull().references(() => orders.id, { onDelete: "cascade" }),
  kind: text().notNull(),
  recipient: text().notNull().default(""),
  test: boolean().notNull().default(false), // true when sent from a preview/dev site (redirected to Rogers Made)
  status: text().notNull().default("sending"),
  attempts: integer().notNull().default(0),
  resendId: text("resend_id"),
  error: text().notNull().default(""),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
  sentAt: timestamp("sent_at"),
  details: jsonb().$type<RefundEmailDetails | VideoEmailDetails>(), // refund and video emails only
});
