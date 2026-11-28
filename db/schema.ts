import { sql } from "drizzle-orm";
import { pgTable, text, integer, jsonb, timestamp, boolean, check } from "drizzle-orm/pg-core";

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
// fulfilment = order progress set in the admin: new | processing | dispatched | completed
export type OrderItem = { id: string; name: string; qty: number; unitPence: number; note?: string };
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
});
