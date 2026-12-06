// Public: the Past Projects photo list, loaded by the Past Projects page. Cached on
// Netlify's CDN and refreshed straight away whenever a photo is added, replaced or
// deleted in the admin (cache tag "past-projects").
import type { Config } from "@netlify/functions";
import { PAST_PROJECTS_CACHE_TAG, getPastPhotos } from "../lib/past-projects.js";

export default async () => {
  try {
    const photos = (await getPastPhotos()).map((p) => ({ src: p.src }));
    return new Response(JSON.stringify({ photos }), {
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "public, max-age=0, must-revalidate",
        "Netlify-CDN-Cache-Control": "public, max-age=31536000, durable",
        "Netlify-Cache-Tag": PAST_PROJECTS_CACHE_TAG,
      },
    });
  } catch (err) {
    console.error("past-projects failed", err);
    return new Response(JSON.stringify({ error: "Photos could not be loaded" }), {
      status: 503,
      headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" },
    });
  }
};

export const config: Config = { path: "/api/past-projects.json", method: ["GET"] };
