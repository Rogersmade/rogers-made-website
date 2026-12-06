// Past Projects gallery: an ordered list of up to 60 photographs, managed in the admin.
// The photo files are kept in the same storage as product photos and served from the
// same /uploads/<key> address (see file-storage.ts and media.mts). The list itself is
// one row in the site_settings table (key "past_projects"), like the homepage video.
import { eq } from "drizzle-orm";
import { db } from "../../db/index.js";
import { siteSettings } from "../../db/schema.js";

export const PAST_PROJECTS_KEY = "past_projects";
export const PAST_PROJECTS_MAX = 60;
export const PAST_PROJECTS_CACHE_TAG = "past-projects";

export type PastPhoto = { id: string; src: string; addedAt: string };

const PHOTO_SRC = /^\/uploads\/[a-z0-9-]+\.(jpg|png|webp)$/;
const PHOTO_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

// Only well-formed entries are ever used, and never more than the maximum
export function cleanPastPhotos(value: unknown): PastPhoto[] {
  const list = Array.isArray((value as { photos?: unknown })?.photos) ? (value as { photos: unknown[] }).photos : [];
  return list
    .filter((p: any) => p && typeof p.id === "string" && PHOTO_ID.test(p.id) && typeof p.src === "string" && PHOTO_SRC.test(p.src))
    .map((p: any) => ({ id: p.id, src: p.src, addedAt: String(p.addedAt || "") }))
    .slice(0, PAST_PROJECTS_MAX);
}

export async function getPastPhotos(): Promise<PastPhoto[]> {
  const [row] = await db.select().from(siteSettings).where(eq(siteSettings.key, PAST_PROJECTS_KEY));
  return cleanPastPhotos(row?.value);
}

export const isPastPhotoId = (id: string) => PHOTO_ID.test(id);
