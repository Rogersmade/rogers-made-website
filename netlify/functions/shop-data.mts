// Public: the product list and homepage settings, loaded by the shop pages
// as a normal script (window.ROGERS_PRODUCTS etc.). Cached on Netlify's CDN
// and refreshed instantly whenever something is saved in the admin.
import type { Config } from "@netlify/functions";
import { CATEGORIES, listProducts, getVideoSettings, toPublic } from "../lib/shared.js";

export default async () => {
  try {
    const [rows, video] = await Promise.all([listProducts(), getVideoSettings()]);
    const site = { video: { enabled: video.enabled, src: video.src, poster: video.poster } };
    const body =
      "window.ROGERS_CATEGORIES=" + JSON.stringify(CATEGORIES) + ";\n" +
      "window.ROGERS_PRODUCTS=" + JSON.stringify(rows.map(toPublic)) + ";\n" +
      "window.ROGERS_SITE=" + JSON.stringify(site) + ";\n";
    return new Response(body, {
      headers: {
        "Content-Type": "application/javascript; charset=utf-8",
        "Cache-Control": "public, max-age=0, must-revalidate",
        "Netlify-CDN-Cache-Control": "public, max-age=31536000, durable",
        "Netlify-Cache-Tag": "shop",
      },
    });
  } catch (err) {
    console.error("shop-data failed", err);
    return new Response('console.error("Products could not be loaded");window.ROGERS_PRODUCTS=[];', {
      status: 503,
      headers: { "Content-Type": "application/javascript; charset=utf-8", "Cache-Control": "no-store" },
    });
  }
};

export const config: Config = { path: "/api/shop-data.js", method: ["GET"] };
