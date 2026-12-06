// Public: sitemap for search engines, built from the pages and the current product
// list. Cached on Netlify's CDN and refreshed whenever a product is saved in the admin
// (same "shop" cache tag as the product data).
import type { Config } from "@netlify/functions";
import { listProducts } from "../lib/shared.js";

const BASE = "https://rogersmade.co.uk";
const PAGES = ["/", "/shop", "/workshop", "/past-projects", "/my-story", "/delivery-returns", "/terms", "/privacy"];
const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

export default async () => {
  let products: { id: string; updatedAt: Date }[] = [];
  try { products = await listProducts(); } catch (err) { console.error("sitemap: products unavailable", err); }
  const urls = [
    ...PAGES.map((p) => `<url><loc>${BASE}${p}</loc></url>`),
    ...products.map((p) => `<url><loc>${esc(`${BASE}/product?id=${encodeURIComponent(p.id)}`)}</loc><lastmod>${p.updatedAt.toISOString().slice(0, 10)}</lastmod></url>`),
  ];
  return new Response(`<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls.join("\n")}\n</urlset>\n`, {
    headers: {
      "Content-Type": "application/xml; charset=utf-8",
      "Cache-Control": "public, max-age=0, must-revalidate",
      "Netlify-CDN-Cache-Control": "public, max-age=86400, durable",
      "Netlify-Cache-Tag": "shop",
    },
  });
};

export const config: Config = { path: "/sitemap.xml", method: ["GET"] };
