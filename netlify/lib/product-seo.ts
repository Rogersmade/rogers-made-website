// Search and social-sharing information for product pages, written into the page's
// <head> on the server so Google, Facebook, WhatsApp etc. see each product's own
// title, description, photo and structured data without running any JavaScript.
// Everything here comes from the product's saved details: nothing is made up.
import { CATEGORIES, type ProductRow } from "./shared.js";

export const SITE = "https://rogersmade.co.uk";
export const BRAND = "Rogers Made";
const GENERIC_DESCRIPTION = "Handmade wooden pieces from Rogers Made, designed and made by hand in a UK workshop.";

// Product IDs are made by the admin from the product name (see slugify in admin-api).
export const PRODUCT_ID = /^[a-z0-9-]{1,80}$/;

// Products that were renamed or merged. Keep in step with OLD_IDS in assets/js/main.js
// (which still handles these IDs in baskets saved in visitors' browsers).
export const OLD_PRODUCT_IDS: Record<string, string> = {
  "oak-house-number-plaque": "personalised-oak-house-sign",
  "christmas-tree-of-life-light": "christmas-led-lamp",
  "christmas-moon-sleigh-light": "christmas-led-lamp",
  "christmas-star-tree-light": "christmas-led-lamp",
};

export const productPath = (id: string) => `/product?id=${encodeURIComponent(id)}`;
export const productUrl = (id: string) => SITE + productPath(id);

const attr = (value: unknown) =>
  String(value ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");

// JSON that is safe inside <script>: no "</script>" or HTML comment can be formed
const scriptJson = (value: unknown) =>
  JSON.stringify(value).replace(/</g, "\\u003c").replace(/>/g, "\\u003e").replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029");

const imageSrc = (im: unknown) => (typeof im === "string" ? im : (im as { src?: string } | null)?.src || "");

// Full https address of a photo exactly as stored (for Google)
export function absoluteImage(src: string) {
  if (/^https:\/\//.test(src)) return src;
  return src.startsWith("/") ? SITE + src : "";
}

// Photo for link previews: resized to 1200px wide JPEG through Netlify Image CDN, so
// WhatsApp and Facebook (which skip large files) always show it. Transformed once, then cached.
export function shareImage(src: string) {
  if (src.startsWith("/")) return `${SITE}/.netlify/images?url=${encodeURIComponent(src)}&w=1200&fm=jpg&q=80`;
  return absoluteImage(src);
}

// The main product photo, asked for in the page's <head> so it starts loading straight away
// instead of after the shop data and scripts. The addresses must match the ones main.js
// builds (imgUrl, PHOTO_WIDTHS and PHOTO_SIZES), or the photo would be downloaded twice.
export const PHOTO_WIDTHS = [800, 1200, 1600];
export const PHOTO_SIZES = "(max-width: 900px) 92vw, 50vw";
export function preloadPhoto(src: string) {
  if (!src.startsWith("/")) return "";
  const set = PHOTO_WIDTHS.map((w) => `/.netlify/images?url=${encodeURIComponent(src)}&w=${w}&q=75 ${w}w`).join(", ");
  return `<link rel="preload" as="image" imagesrcset="${attr(set)}" imagesizes="${PHOTO_SIZES}" fetchpriority="high">`;
}

const plain = (s: string) => s.replace(/\s+/g, " ").trim();

function shorten(text: string, max = 160) {
  if (text.length <= max) return text;
  const cut = text.slice(0, max - 1);
  return cut.slice(0, Math.max(cut.lastIndexOf(" "), max - 30)).replace(/[\s,.;:–-]+$/, "") + "…";
}

// Mirrors stockHtml() in main.js: 0 = sold out, 99+ = made to order, otherwise in stock
function availability(stock: number) {
  if (stock <= 0) return "https://schema.org/SoldOut";
  if (stock >= 99) return "https://schema.org/MadeToOrder";
  return "https://schema.org/InStock";
}

const pounds = (pence: number) => (pence / 100).toFixed(2);

export function productSeo(p: ProductRow) {
  const url = productUrl(p.id);
  const category = CATEGORIES.find((c) => c.id === p.category);
  const paragraphs = (Array.isArray(p.description) ? p.description : []).map((t) => plain(String(t))).filter(Boolean);
  const summary = plain(p.summary || "");
  const description = summary ? shorten(summary) : paragraphs[0] ? shorten(paragraphs[0]) : GENERIC_DESCRIPTION;
  const images = (p.images || []).map(imageSrc).filter(Boolean);
  const photos = images.map(absoluteImage).filter(Boolean);
  const share = images.length ? shareImage(images[0]) : `${SITE}/assets/images/brand/rogers-made-logo-640.webp`;
  const title = `${p.name} | ${BRAND}`;
  const hasPrice = Number.isFinite(p.pricePence) && p.pricePence > 0;

  const product: Record<string, unknown> = {
    "@context": "https://schema.org",
    "@type": "Product",
    "@id": `${url}#product`,
    name: p.name,
    description: paragraphs.length ? paragraphs.join(" ") : description,
    url,
    sku: p.id,
    brand: { "@type": "Brand", name: BRAND },
  };
  if (photos.length) product.image = photos;
  if (category) product.category = category.name;
  if (hasPrice) {
    product.offers = {
      "@type": "Offer",
      url,
      price: pounds(p.pricePence),
      priceCurrency: "GBP",
      availability: availability(p.stock),
      seller: { "@type": "Organization", name: BRAND, url: `${SITE}/` },
      // The product page shows this delivery charge; Rogers Made delivers within the UK only
      shippingDetails: {
        "@type": "OfferShippingDetails",
        shippingRate: { "@type": "MonetaryAmount", value: pounds(Math.max(0, p.deliveryPence || 0)), currency: "GBP" },
        shippingDestination: { "@type": "DefinedRegion", addressCountry: "GB" },
      },
    };
  }

  // Same trail as the breadcrumb on the page (Home / Shop / Category), ending with the product
  const trail: { name: string; item: string }[] = [
    { name: "Home", item: `${SITE}/` },
    { name: "Shop", item: `${SITE}/shop` },
  ];
  if (category) trail.push({ name: category.name, item: `${SITE}/shop?category=${encodeURIComponent(category.id)}` });
  trail.push({ name: p.name, item: url });
  const breadcrumbs = {
    "@context": "https://schema.org",
    "@type": "BreadcrumbList",
    itemListElement: trail.map((t, i) => ({ "@type": "ListItem", position: i + 1, name: t.name, item: t.item })),
  };

  const preload = images.length ? preloadPhoto(images[0]) : "";
  const tags = [
    `<title>${attr(title)}</title>`,
    ...(preload ? [preload] : []),
    `<meta name="description" content="${attr(description)}">`,
    `<meta name="robots" content="index, follow, max-image-preview:large">`,
    `<link rel="canonical" href="${attr(url)}">`,
    `<meta property="og:type" content="product">`,
    `<meta property="og:site_name" content="${BRAND}">`,
    `<meta property="og:locale" content="en_GB">`,
    `<meta property="og:title" content="${attr(p.name)}">`,
    `<meta property="og:description" content="${attr(description)}">`,
    `<meta property="og:url" content="${attr(url)}">`,
    `<meta property="og:image" content="${attr(share)}">`,
    `<meta property="og:image:alt" content="${attr(p.name)}">`,
    ...(hasPrice
      ? [`<meta property="product:price:amount" content="${pounds(p.pricePence)}">`, `<meta property="product:price:currency" content="GBP">`]
      : []),
    `<meta name="twitter:card" content="summary_large_image">`,
    `<meta name="twitter:title" content="${attr(p.name)}">`,
    `<meta name="twitter:description" content="${attr(description)}">`,
    `<meta name="twitter:image" content="${attr(share)}">`,
    `<meta name="twitter:image:alt" content="${attr(p.name)}">`,
    `<script type="application/ld+json">${scriptJson(product)}</script>`,
    `<script type="application/ld+json">${scriptJson(breadcrumbs)}</script>`,
  ];
  return { title, description, url, shareImage: share, product, breadcrumbs, head: tags.join("\n") };
}

// For /product with a missing or unknown ID: the page still explains the piece can't
// be found, but search engines are told not to index it.
export const notFoundHead = [
  `<title>Product not found | ${BRAND}</title>`,
  `<meta name="description" content="${GENERIC_DESCRIPTION}">`,
  `<meta name="robots" content="noindex, follow">`,
].join("\n");

// Swaps the generic <title> and description in product.html for the given tags
export function withHead(template: string, head: string) {
  const html = template.replace(/[ \t]*<meta\s+name="description"[^>]*>\r?\n?/i, "");
  if (/<title>[\s\S]*?<\/title>/i.test(html)) return html.replace(/<title>[\s\S]*?<\/title>/i, () => head);
  return html.replace(/<\/head>/i, () => head + "\n</head>");
}
