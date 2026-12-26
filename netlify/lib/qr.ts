// QR code plaques: the rules shared by the public redirect (functions/qr.mts) and the
// admin (lib/qr-admin.ts). No database and no network here, which keeps scans cheap.
//
// https://rogersmade.co.uk/q/weekly          the one code on every weekly plaque
// https://rogersmade.co.uk/q/<16 characters> one personalised plaque
import { randomBytes } from "node:crypto";

export const QR_BASE = "https://rogersmade.co.uk/q/"; // what is engraved: never change this
export const WEEKLY = "weekly";
export const WEEKLY_VIDEOS = 5; // Monday to Friday

export type VideoFormat = "shorts" | "video";
export type Video = { id: string; format: VideoFormat };
export type WeeklySettings = { videos: (Video | null)[] };

/* ---------- Codes ---------- */

// 32 characters (no i, l, o or u, which are easily misread), 5 random bits each: 80 bits in all
const ALPHABET = "0123456789abcdefghjkmnpqrstvwxyz";
export const QR_CODE = /^[0-9a-hjkmnp-tv-z]{16}$/;
export const newQrCode = () => [...randomBytes(16)].map((b) => ALPHABET[b & 31]).join("");

/* ---------- YouTube ---------- */

export const YOUTUBE_ID = /^[A-Za-z0-9_-]{11}$/;
const YOUTUBE_HOSTS = new Set(["youtube.com", "www.youtube.com", "m.youtube.com"]);

// The video in a pasted YouTube link, or null if it isn't one. Only the ID is ever kept.
export function parseYouTubeLink(input: unknown): Video | null {
  let text = String(input ?? "").trim();
  if (text.length > 500) return null;
  if (/^(www\.|m\.)?(youtube\.com|youtu\.be)\//i.test(text)) text = "https://" + text;
  let url: URL;
  try { url = new URL(text); } catch { return null; }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  if (url.username || url.password || url.port) return null;
  const host = url.hostname.toLowerCase();
  const parts = url.pathname.split("/").filter(Boolean);
  let id = "";
  let format: VideoFormat = "video";
  if (host === "youtu.be" && parts.length === 1) id = parts[0];
  else if (host === "studio.youtube.com" && parts[0] === "video") id = parts[1] || "";
  else if (YOUTUBE_HOSTS.has(host)) {
    if (parts[0] === "watch" && parts.length === 1) id = url.searchParams.get("v") || "";
    else if (parts[0] === "shorts" && parts.length === 2) { id = parts[1]; format = "shorts"; }
  }
  return YOUTUBE_ID.test(id) ? { id, format } : null;
}

export const isVideo = (v: unknown): v is Video =>
  !!v && typeof v === "object" && YOUTUBE_ID.test(String((v as Video).id)) && ["shorts", "video"].includes((v as Video).format);

// The only place a destination is ever built, and it can only be YouTube
export function youTubeUrl(v: Video) {
  if (!isVideo(v)) throw new Error("Not a valid YouTube video");
  return v.format === "shorts" ? `https://www.youtube.com/shorts/${v.id}` : `https://www.youtube.com/watch?v=${v.id}`;
}

/* ---------- Which weekday video is playing (UK time) ---------- */

const DAY = 24 * 60 * 60 * 1000;
const LONDON = new Intl.DateTimeFormat("en-GB", {
  timeZone: "Europe/London", hourCycle: "h23",
  year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", second: "numeric",
});

// The clock in London at `at`, written as if it were UTC, so dates can be compared simply
function londonClock(at: number) {
  const p: Record<string, number> = {};
  for (const { type, value } of LONDON.formatToParts(at)) if (type !== "literal") p[type] = Number(value);
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
}
export const londonDay = (at: number) => Math.floor(londonClock(at) / DAY); // whole days since 1 January 1970

// The moment a London day starts (00:00 there). The clocks never change at midnight in the UK.
export function startOfLondonDay(day: number) {
  const guess = day * DAY;
  return guess - (londonClock(guess) - guess);
}

// Which video plays at `now` (0 = Monday's … 4 = Friday's) and when that next changes.
// Friday's plays on through the weekend. Worked out from the date alone, so there is
// nothing to run or update.
export function weekdayNow(now = Date.now()) {
  const day = londonDay(now);
  const weekday = (day + 3) % 7; // 0 = Monday; 1 January 1970 was a Thursday
  const current = Math.min(weekday, WEEKLY_VIDEOS - 1);
  return {
    current,
    next: (current + 1) % WEEKLY_VIDEOS,
    changesAt: startOfLondonDay(day + (weekday >= 4 ? 7 - weekday : 1)),
  };
}

/* ---------- Published copies (file storage) ---------- */

// Only what a scan needs. A code with no file here shows the "not available" page.
export const codeKey = (id: string) => `code/${id}`;
export const WEEKLY_KEY = "weekly";
export const qrTag = (code: string) => `qr-${code}`;
export const QR_TAG = "qr";

export const weeklyReady = (w: WeeklySettings) =>
  Array.isArray(w.videos) && w.videos.length === WEEKLY_VIDEOS && w.videos.every(isVideo);

/* ---------- Which products are QR plaques ---------- */

export const QR_TYPES = ["", "weekly", "personalised"];
