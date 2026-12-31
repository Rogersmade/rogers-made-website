// Product photos: the main photo is asked for early in the page's HTML, with exactly the
// addresses main.js uses (otherwise it would be downloaded twice), other gallery photos wait
// for the customer, and browser caching rules for photos aren't overridden. Run with: npm test
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { db } from "./support/test-db.ts";
import { products } from "../db/schema.ts";
import productPage from "../netlify/functions/product-page.mts";
import { PHOTO_SIZES, PHOTO_WIDTHS, preloadPhoto } from "../netlify/lib/product-seo.ts";

const read = (path: string) => readFileSync(new URL("../" + path, import.meta.url), "utf8");
const mainJs = read("assets/js/main.js");

describe("main product photo", () => {
  test("every product page asks for its first photo, and only that one, in the HTML", async () => {
    for (const row of await db.select().from(products)) {
      const html = await (await productPage(new Request(`https://rogersmade.co.uk/product?id=${row.id}`))).text();
      const preloads = html.match(/<link rel="preload"[^>]*>/g) || [];
      assert.equal(preloads.length, 1, row.id);
      const first = typeof row.images[0] === "string" ? row.images[0] : row.images[0].src;
      assert.equal(preloads[0], preloadPhoto(first), row.id);
      assert.ok(preloads[0].includes(`url=${encodeURIComponent(first)}&amp;w=1200&amp;q=75 1200w`), row.id);
      assert.match(preloads[0], /as="image".*fetchpriority="high"/);
    }
  });

  test("the sizes match main.js, so the photo is downloaded once", () => {
    assert.ok(mainJs.includes(`var PHOTO_WIDTHS = [${PHOTO_WIDTHS.join(", ")}];`));
    assert.ok(mainJs.includes(`var PHOTO_SIZES = "${PHOTO_SIZES}";`));
    assert.ok(mainJs.includes(`"/.netlify/images?url=" + encodeURIComponent(src) + "&w=" + width + "&q=75"`));
  });

  test("no preload for a missing product or a photo on another website", async () => {
    const html = await (await productPage(new Request("https://rogersmade.co.uk/product?id=nope"))).text();
    assert.ok(!html.includes('rel="preload"'));
    assert.equal(preloadPhoto("https://example.com/a.jpg"), "");
    assert.ok(!preloadPhoto('/uploads/"><script>.jpg').includes("<script>"));
  });

  test("other gallery photos are never fetched ahead of time", () => {
    assert.ok(!mainJs.includes("new Image()"));
  });
});

test("photo caching rules in netlify.toml don't overlap with a shorter one", () => {
  const rules = [...read("netlify.toml").matchAll(/for = "(\/assets\/[^"]*)"\s+\[headers\.values\]\s+Cache-Control = "([^"]*)"/g)];
  const matching = (path: string) => rules.filter(([, rule]) => path.startsWith(rule.replace("*", ""))).map((m) => m[2]);
  for (const path of ["/assets/images/hero/workshop-700.webp", "/assets/video/rogers-made-workshop-poster.webp"]) {
    assert.deepEqual(matching(path), ["public, max-age=604800, stale-while-revalidate=2592000"], path);
  }
  for (const path of ["/assets/js/main.js", "/assets/css/styles.css"]) {
    assert.deepEqual(matching(path), ["public, max-age=3600, must-revalidate"], path);
  }
});
