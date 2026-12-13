// Public: the product page (/product?id=...). Serves product.html with that product's own
// title, description, canonical address, social-sharing tags and Google structured data
// already in the HTML, so search engines and link previews never depend on JavaScript.
// The page itself (photos, price, basket) is still built by assets/js/main.js as before.
//
// Cost: each response is kept in Netlify's CDN cache (one copy per product, whatever
// tracking codes such as ?fbclid= are added), so visitors are normally served from the
// cache without running this function or touching the database. The cache is cleared
// only by a new deploy or when product data changes (the same "shop" cache tag as
// /api/shop-data.js and /sitemap.xml), and the next visit then looks up that one product.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Config } from "@netlify/functions";
import { eq } from "drizzle-orm";
import { db } from "../../db/index.js";
import { products } from "../../db/schema.js";
import { OLD_PRODUCT_IDS, PRODUCT_ID, notFoundHead, productPath, productSeo, withHead } from "../lib/product-seo.js";

// product.html is bundled with this function (included_files in netlify.toml)
let template: string | undefined;
function productTemplate() {
  if (template) return template;
  const here = dirname(fileURLToPath(import.meta.url));
  const places = [process.env.LAMBDA_TASK_ROOT || "", process.cwd(), join(here, "../.."), here].filter(Boolean);
  for (const dir of places) {
    try { return (template = readFileSync(join(dir, "product.html"), "utf8")); } catch { /* try the next place */ }
  }
  throw new Error("product.html is missing from the product-page function bundle");
}

const CACHED = {
  "Cache-Control": "public, max-age=0, must-revalidate",
  "Netlify-CDN-Cache-Control": "public, max-age=31536000, durable",
  "Netlify-Cache-Tag": "shop",
  // One cached copy per product ID; any other query parameters are ignored
  "Netlify-Vary": "query=id",
};
const HTML = { "Content-Type": "text/html; charset=UTF-8" };

const redirect = (id: string) => new Response(null, { status: 301, headers: { ...CACHED, Location: productPath(id) } });

export default async (req: Request) => {
  const url = new URL(req.url);
  const id = (url.searchParams.get("id") || "").trim();

  // One address per product: /product.html?id=x and renamed products move permanently
  if (url.pathname.endsWith(".html") && id) return redirect(OLD_PRODUCT_IDS[id] || id);
  if (OLD_PRODUCT_IDS[id]) return redirect(OLD_PRODUCT_IDS[id]);

  let page: string;
  try {
    page = productTemplate();
  } catch (err) {
    console.error("product-page:", err);
    return new Response("This page is temporarily unavailable. Please try again shortly.", {
      status: 503, headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store", "Netlify-Vary": "query=id", "Retry-After": "60" },
    });
  }

  if (!PRODUCT_ID.test(id)) {
    return new Response(withHead(page, notFoundHead), { status: 404, headers: { ...HTML, ...CACHED } });
  }

  try {
    const [row] = await db.select().from(products).where(eq(products.id, id));
    if (!row) return new Response(withHead(page, notFoundHead), { status: 404, headers: { ...HTML, ...CACHED } });
    return new Response(withHead(page, productSeo(row).head), { headers: { ...HTML, ...CACHED } });
  } catch (err) {
    // Database unavailable: still serve the normal page (it loads products itself), uncached
    console.error("product-page: product lookup failed", err);
    return new Response(page, { status: 503, headers: { ...HTML, "Cache-Control": "no-store", "Netlify-Vary": "query=id", "Retry-After": "60" } });
  }
};

// No method filter: link-preview bots also send HEAD requests
export const config: Config = { path: ["/product", "/product.html"] };
