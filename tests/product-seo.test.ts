// Product page search and sharing details: every product's own title, description,
// canonical address, Open Graph / Twitter tags and Google structured data are in the
// HTML the server sends (before any JavaScript runs). Uses the products seeded by the
// real migrations. Run with: npm test
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { eq } from "drizzle-orm";
import { db } from "./support/test-db.ts";
import { products } from "../db/schema.ts";
import productPage from "../netlify/functions/product-page.mts";
import sitemap from "../netlify/functions/sitemap.mts";

const SITE = "https://rogersmade.co.uk";
const NAME_SIGN = "personalised-oak-name-sign";
const template = readFileSync(new URL("../product.html", import.meta.url), "utf8");

async function get(path: string) {
  const res = await productPage(new Request(SITE + path));
  return { res, html: await res.text() };
}

const meta = (html: string, key: string) => {
  const m = new RegExp(`<meta (?:name|property)="${key}" content="([^"]*)">`).exec(html);
  return m ? m[1] : null;
};
const decode = (s: string | null) =>
  (s ?? "").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
const title = (html: string) => decode((/<title>([^<]*)<\/title>/.exec(html) || [])[1] ?? null);
const canonical = (html: string) => (/<link rel="canonical" href="([^"]*)">/.exec(html) || [])[1];
const jsonLd = (html: string) =>
  [...html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)].map((m) => JSON.parse(m[1]));
const head = (html: string) => html.slice(0, html.indexOf("</head>"));

describe("personalised oak name sign", async () => {
  const [row] = await db.select().from(products).where(eq(products.id, NAME_SIGN));
  const { res, html } = await get(`/product?id=${NAME_SIGN}`);
  const url = `${SITE}/product?id=${NAME_SIGN}`;

  test("served as a normal, cacheable page", () => {
    assert.equal(res.status, 200);
    assert.match(res.headers.get("content-type") || "", /text\/html/);
    assert.equal(res.headers.get("netlify-vary"), "query=id", "tracking codes such as ?fbclid= share one cached copy");
    assert.equal(res.headers.get("netlify-cache-tag"), "shop", "refreshed with the product data");
    assert.match(res.headers.get("netlify-cdn-cache-control") || "", /durable/);
  });

  test("title and description come from the product name and short summary", () => {
    assert.equal(title(html), `${row.name} | Rogers Made`);
    assert.equal(decode(meta(html, "description")), row.summary);
    assert.equal((html.match(/<title>/g) || []).length, 1, "only one title");
    assert.equal((html.match(/<meta name="description"/g) || []).length, 1, "only one description");
  });

  test("canonical address and robots instructions", () => {
    assert.equal(canonical(html), url);
    assert.equal(meta(html, "robots"), "index, follow, max-image-preview:large");
  });

  test("Open Graph and Twitter tags for link previews, with full https addresses", () => {
    assert.equal(meta(html, "og:type"), "product");
    assert.equal(decode(meta(html, "og:title")), row.name);
    assert.equal(decode(meta(html, "og:description")), row.summary);
    assert.equal(meta(html, "og:url"), url);
    const image = decode(meta(html, "og:image"));
    const first = typeof row.images[0] === "string" ? row.images[0] : row.images[0].src;
    assert.equal(image, `${SITE}/.netlify/images?url=${encodeURIComponent(first)}&w=1200&fm=jpg&q=80`, "first product photo");
    assert.equal(meta(html, "twitter:card"), "summary_large_image");
    assert.equal(decode(meta(html, "twitter:title")), row.name);
    assert.equal(decode(meta(html, "twitter:description")), row.summary);
    assert.equal(decode(meta(html, "twitter:image")), image);
    assert.equal(meta(html, "product:price:amount"), "24.00");
    assert.equal(meta(html, "product:price:currency"), "GBP");
  });

  test("valid Product and BreadcrumbList structured data matching the page", () => {
    const [product, crumbs] = jsonLd(html);
    assert.equal(product["@context"], "https://schema.org");
    assert.equal(product["@type"], "Product");
    assert.equal(product.name, row.name);
    assert.equal(product.description, row.description.join(" "));
    assert.equal(product.url, url);
    assert.deepEqual(product.brand, { "@type": "Brand", name: "Rogers Made" });
    assert.equal(product.category, "Personalised Signs");
    assert.equal(product.image.length, row.images.length);
    for (const im of product.image) assert.match(im, /^https:\/\/rogersmade\.co\.uk\/assets\/images\/products\/.+\.jpg$/);
    assert.equal(product.offers["@type"], "Offer");
    assert.equal(product.offers.price, (row.pricePence / 100).toFixed(2));
    assert.equal(product.offers.priceCurrency, "GBP");
    assert.equal(product.offers.availability, "https://schema.org/InStock");
    assert.equal(product.offers.url, url);
    assert.equal(product.offers.shippingDetails.shippingRate.value, (row.deliveryPence / 100).toFixed(2));
    assert.equal(product.offers.shippingDetails.shippingDestination.addressCountry, "GB");

    assert.equal(crumbs["@type"], "BreadcrumbList");
    assert.deepEqual(crumbs.itemListElement.map((c: any) => [c.position, c.name, c.item]), [
      [1, "Home", `${SITE}/`],
      [2, "Shop", `${SITE}/shop`],
      [3, "Personalised Signs", `${SITE}/shop?category=signs`],
      [4, row.name, url],
    ]);
  });

  test("the rest of the page is exactly product.html as before", () => {
    assert.equal(html.slice(html.indexOf("</head>")), template.slice(template.indexOf("</head>")));
    assert.ok(html.includes('<script src="/api/shop-data.js"></script>'));
    assert.ok(html.includes('<link rel="stylesheet" href="/assets/css/styles.css">'));
  });
});

describe("every product", () => {
  test("has its own title, description, canonical and sharing photo", async () => {
    const rows = await db.select().from(products);
    assert.ok(rows.length >= 5, "several products checked");
    const seen = { title: new Set(), description: new Set(), canonical: new Set(), image: new Set() };
    for (const row of rows) {
      const { res, html } = await get(`/product?id=${row.id}`);
      assert.equal(res.status, 200, row.id);
      assert.equal(title(html), `${row.name} | Rogers Made`, row.id);
      assert.equal(decode(meta(html, "description")), row.summary, row.id);
      assert.equal(canonical(html), `${SITE}/product?id=${row.id}`);
      assert.match(decode(meta(html, "og:image")), /^https:\/\//);
      const [product] = jsonLd(html);
      assert.equal(product.name, row.name);
      for (const im of product.image) assert.match(im, /^https:\/\//);
      seen.title.add(title(html)); seen.description.add(meta(html, "description"));
      seen.canonical.add(canonical(html)); seen.image.add(meta(html, "og:image"));
    }
    for (const [key, values] of Object.entries(seen)) assert.equal(values.size, rows.length, `unique ${key}`);
  });

  test("names with & are escaped in tags and kept in structured data", async () => {
    const { html } = await get("/product?id=oak-tealight-holder-blue-gold");
    assert.ok(html.includes("<title>Oak Tealight Holder – Blue &amp; Gold | Rogers Made</title>"));
    assert.equal(jsonLd(html)[0].name, "Oak Tealight Holder – Blue & Gold");
  });

  test("availability follows the stock shown on the page", async () => {
    const id = "personalised-oak-keyring";
    const [{ stock }] = await db.select({ stock: products.stock }).from(products).where(eq(products.id, id));
    try {
      await db.update(products).set({ stock: 0 }).where(eq(products.id, id));
      assert.equal(jsonLd((await get(`/product?id=${id}`)).html)[0].offers.availability, "https://schema.org/SoldOut");
      await db.update(products).set({ stock: 99 }).where(eq(products.id, id));
      assert.equal(jsonLd((await get(`/product?id=${id}`)).html)[0].offers.availability, "https://schema.org/MadeToOrder");
    } finally {
      await db.update(products).set({ stock }).where(eq(products.id, id));
    }
  });

  test("product text can never break out of the structured data script", async () => {
    const id = "seo-escape-test";
    const name = 'Oak </script><script>alert("x")</script> Bowl';
    await db.insert(products).values({ id, name, category: "oak-gifts", pricePence: 1000, summary: name, description: [name], images: ["/assets/images/products/a.jpg"] });
    try {
      const { html } = await get(`/product?id=${id}`);
      assert.ok(!head(html).includes("<script>alert"), "no injected script");
      assert.equal(jsonLd(html)[0].name, name);
      assert.equal(title(html), `${name} | Rogers Made`);
    } finally {
      await db.delete(products).where(eq(products.id, id));
    }
  });

  test("a product without a summary uses the start of its description", async () => {
    const id = "seo-no-summary-test";
    const long = "A solid oak bowl turned by hand from a single piece of timber. ".repeat(5).trim();
    await db.insert(products).values({ id, name: "Oak Bowl", category: "oak-gifts", pricePence: 1000, summary: "", description: [long], images: [] });
    try {
      const { html } = await get(`/product?id=${id}`);
      const description = decode(meta(html, "description"));
      assert.ok(description.length <= 160 && description.endsWith("…"));
      assert.ok(long.startsWith(description.slice(0, -1)));
      assert.match(decode(meta(html, "og:image")), /^https:\/\/rogersmade\.co\.uk\/assets\/images\/brand\//, "logo when there is no photo");
      assert.equal(jsonLd(html)[0].image, undefined, "no made-up photos");
    } finally {
      await db.delete(products).where(eq(products.id, id));
    }
  });
});

describe("one address per product", () => {
  test("/product.html moves permanently to /product", async () => {
    const { res } = await get(`/product.html?id=${NAME_SIGN}`);
    assert.equal(res.status, 301);
    assert.equal(res.headers.get("location"), `/product?id=${NAME_SIGN}`);
  });

  test("old product IDs move permanently to the new product, without tracking codes", async () => {
    const { res } = await get("/product?id=oak-house-number-plaque&utm_source=facebook");
    assert.equal(res.status, 301);
    assert.equal(res.headers.get("location"), "/product?id=personalised-oak-house-sign");
    const html = await get("/product.html?id=oak-house-number-plaque");
    assert.equal(html.res.headers.get("location"), "/product?id=personalised-oak-house-sign");
    assert.equal(res.headers.get("netlify-vary"), "query=id");
  });

  test("tracking codes keep the clean canonical address", async () => {
    const { res, html } = await get(`/product?id=${NAME_SIGN}&fbclid=abc123&utm_source=whatsapp`);
    assert.equal(res.status, 200);
    assert.equal(canonical(html), `${SITE}/product?id=${NAME_SIGN}`);
  });

  for (const path of ["/product?id=no-such-piece", "/product", "/product?id=", "/product?id=Not%20An%20ID", "/product.html"]) {
    test(`unknown or missing product (${path}) is a 404 that search engines don't index`, async () => {
      const { res, html } = await get(path);
      assert.equal(res.status, 404);
      assert.equal(meta(html, "robots"), "noindex, follow");
      assert.equal(title(html), "Product not found | Rogers Made");
      assert.equal(canonical(html), undefined);
      assert.ok(html.includes("data-product-detail"), "the page still tells visitors the piece can't be found");
    });
  }
});

describe("crawling", () => {
  const robots = readFileSync(new URL("../robots.txt", import.meta.url), "utf8");

  test("robots.txt lets crawlers load the public product data, and still blocks private pages", () => {
    for (const line of ["Allow: /api/shop-data.js", "Allow: /api/past-projects.json", "Disallow: /api/", "Disallow: /admin/", "Disallow: /basket", "Disallow: /checkout", "Disallow: /thank-you", "Sitemap: https://rogersmade.co.uk/sitemap.xml"]) {
      assert.ok(robots.split("\n").includes(line), line);
    }
  });

  test("sitemap lists every product at the same address as its canonical", async () => {
    const xml = await (await sitemap()).text();
    for (const row of await db.select().from(products)) {
      const { html } = await get(`/product?id=${row.id}`);
      assert.ok(xml.includes(`<loc>${canonical(html)}</loc>`), row.id);
    }
  });
});
