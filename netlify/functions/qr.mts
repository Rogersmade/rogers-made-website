// Public: where the QR codes on plaques point. /q/weekly opens today's motivational
// video and /q/<code> opens one personalised plaque's video, always on YouTube.
//
// Cost: a scan is answered from Netlify's CDN cache when it can be. Otherwise this small
// function reads one tiny file. It never opens the database (which would cost far more than
// everything else here), and there are no scheduled jobs: the weekly video is worked out
// from the date at the moment of the scan.
//
// Safety: the destination is built from a stored 11-character YouTube video ID that is
// checked again here. Nothing in the scanned address is ever used as a destination.
import type { Config, Context } from "@netlify/functions";
import { qrStore } from "../lib/file-storage.js";
import {
  QR_CODE, QR_TAG, WEEKLY, WEEKLY_KEY, codeKey, isVideo, qrTag, weekdayNow, weeklyReady, youTubeUrl,
  type Video, type WeeklySettings,
} from "../lib/qr.js";

// Saving in the admin clears the cached answer straight away (and says so if that fails), so
// this can be long: the longer it is, the fewer scans run this function at all.
const MAX_CACHE_SECONDS = 7 * 24 * 60 * 60;

const COMMON = {
  "X-Robots-Tag": "noindex, nofollow",
  "Referrer-Policy": "no-referrer",
  "Cache-Control": "public, max-age=0, must-revalidate", // phones always ask again
  "Netlify-Vary": "query=v", // ignore anything added to the address, e.g. ?fbclid=
};

const cached = (code: string, seconds: number): Record<string, string> =>
  seconds >= 1
    ? { "Netlify-CDN-Cache-Control": `public, durable, max-age=${Math.floor(seconds)}`, "Netlify-Cache-Tag": `${QR_TAG},${qrTag(code)}` }
    : { "Netlify-CDN-Cache-Control": "no-store" };

const go = (video: Video, code: string, seconds: number) =>
  new Response(null, { status: 302, headers: { ...COMMON, ...cached(code, seconds), Location: youTubeUrl(video) } });

export default async (req: Request, context: Context) => {
  if (req.method !== "GET" && req.method !== "HEAD") return new Response("Method not allowed", { status: 405, headers: { Allow: "GET, HEAD" } });
  const code = String(context.params.code || "").toLowerCase();
  if (code !== WEEKLY && !QR_CODE.test(code)) return page(404, { ...COMMON, "Cache-Control": "no-store" });

  try {
    if (code === WEEKLY) {
      const settings = (await qrStore().get(WEEKLY_KEY, { type: "json" })) as WeeklySettings | null;
      if (!settings || !weeklyReady(settings)) return page(404, { ...COMMON, ...cached(code, MAX_CACHE_SECONDS) });
      // Never cached past the next change at midnight UK time, so yesterday's video can't linger
      const now = Date.now();
      const { current, changesAt } = weekdayNow(now);
      return go(settings.videos[current]!, code, (changesAt - now) / 1000);
    }
    const video = await qrStore().get(codeKey(code), { type: "json" });
    return isVideo(video) ? go(video, code, MAX_CACHE_SECONDS) : page(404, { ...COMMON, ...cached(code, MAX_CACHE_SECONDS) });
  } catch (err) {
    console.error("qr: could not look up the video", err);
    return page(503, { ...COMMON, "Cache-Control": "no-store", "Retry-After": "30" });
  }
};

// The same page whether a code is unknown, waiting for its video, switched off or deleted,
// so it gives nothing away about any of them.
function page(status: 404 | 503, headers: Record<string, string>) {
  const text = status === 404
    ? "This video isn't available. Please contact Rogers Made."
    : "This video couldn't be opened just now. Please wait a moment and scan again.";
  return new Response(`<!doctype html><html lang="en-GB"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>Video not available | Rogers Made</title>
<style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#11110f;color:#f5f1e9;font:17px/1.6 Arial,sans-serif;text-align:center}main{padding:32px 24px;max-width:420px}b{display:block;margin-bottom:20px;color:#d0aa7d;letter-spacing:.24em;font-size:14px}a{display:inline-block;margin-top:14px;padding:13px 22px;border:1px solid #c49a6c;color:#d0aa7d;text-decoration:none}</style></head>
<body><main><b>ROGERS MADE</b><p>${text}</p><a href="/#contact">Contact Rogers Made</a></main></body></html>`, {
    status, headers: { "Content-Type": "text/html; charset=utf-8", ...headers },
  });
}

// About one scan a second per visitor before Netlify answers 429 without running this
// (the second of the project's two code-based rate limits; the other is checkout's).
export const config: Config = {
  path: "/q/:code",
  rateLimit: { windowLimit: 60, windowSize: 60, aggregateBy: ["ip", "domain"] },
};
