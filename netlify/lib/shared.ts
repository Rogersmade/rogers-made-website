import { asc, desc, eq } from "drizzle-orm";
import { db } from "../../db/index.js";
import { products, siteSettings } from "../../db/schema.js";

// Shop categories (not edited in the admin; change here if ever needed)
export const CATEGORIES = [
    {
      "id": "lamps",
      "name": "Lamps & Lighting",
      "summary": "Handmade oak lamps that bring warmth, colour and natural grain into a room."
    },
    {
      "id": "christmas",
      "name": "Christmas",
      "summary": "Handmade Christmas lamps and personalised oak decorations for the festive season."
    },
    {
      "id": "signs",
      "name": "Personalised Signs",
      "summary": "Names, numbers and words made into solid oak signs for homes, doors and desks."
    },
    {
      "id": "oak-gifts",
      "name": "Oak Gifts",
      "summary": "Keyrings, tealight holders and smaller pieces in solid oak, made to be given and used every day."
    },
    {
      "id": "furniture",
      "name": "Upcycled Furniture",
      "summary": "Vintage furniture, carefully restored and refinished by hand."
    },
    {
      "id": "bespoke",
      "name": "Bespoke Pieces",
      "summary": "One-off pieces designed around your space, your idea and your timber choice."
    },
    {
      "id": "moments-in-wood",
      "name": "Moments in Wood",
      "summary": "Your special moments, memories and ideas, designed with you and made by hand in wood."
    },
    {
      "id": "qr-code-plaques",
      "name": "QR Code Plaques",
      "summary": "Oak plaques with a QR code that opens a video: weekly motivation, or a personal message of your own."
    }
  ];

export const DEFAULT_VIDEO = {
  enabled: true,
  src: "/assets/video/rogers-made-workshop.mp4",
  poster: "/assets/video/rogers-made-workshop-poster.webp",
  custom: false,
};
export type VideoSettings = typeof DEFAULT_VIDEO & { uploadId?: string; size?: number; updatedAt?: string };

// Uploaded files live in Netlify Blobs; which storage a deploy may use is decided in file-storage.ts

export const VIDEO_CHUNK = 3 * 1024 * 1024; // keeps every request well under the function size limit
export const VIDEO_MAX = 20 * 1024 * 1024;
export const PHOTO_MAX = 5 * 1024 * 1024;
export const PHOTO_TYPES: Record<string, string> = { "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp" };

export type ProductRow = typeof products.$inferSelect;

// Shape used by the website (same fields as the old products.js)
export function toPublic(p: ProductRow) {
  return {
    id: p.id,
    name: p.name,
    category: p.category,
    price: p.pricePence / 100,
    delivery: p.deliveryPence / 100,
    deliveryNote: p.deliveryNote || undefined,
    stock: p.stock,
    personalisation: p.personalisation || undefined,
    summary: p.summary,
    description: p.description,
    features: p.features.length ? p.features : undefined,
    featuresTitle: p.featuresTitle || undefined,
    images: p.images,
    details: p.details,
    badge: p.badge,
    qrType: p.qrType || undefined,
  };
}

export async function listProducts() {
  return db.select().from(products).orderBy(asc(products.sortOrder), desc(products.createdAt));
}

export async function getVideoSettings(): Promise<VideoSettings> {
  const [row] = await db.select().from(siteSettings).where(eq(siteSettings.key, "homepage_video"));
  return { ...DEFAULT_VIDEO, ...((row?.value as object) || {}) };
}

export const json = (data: unknown, status = 200) =>
  Response.json(data, { status, headers: { "Cache-Control": "no-store" } });
