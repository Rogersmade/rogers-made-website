import { pgTable, text, integer, jsonb, timestamp } from "drizzle-orm/pg-core";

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
});

// Small key/value settings, e.g. the homepage video.
export const siteSettings = pgTable("site_settings", {
  key: text().primaryKey(),
  value: jsonb().notNull(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
});
