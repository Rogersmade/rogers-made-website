// Uploaded files (product photos and the homepage video) are kept apart per deploy.
// Only the published live site writes to, or deletes from, the live storage. Deploy
// previews, agent previews and branch deploys save uploads in storage that belongs to
// that one deploy, and can still show the live files. Older production deploys can show
// live files but can't change any. Video uploads are write-once and their IDs are
// chosen by the server. Netlify Blobs and Netlify Identity are in-memory stand-ins here.
// Run with: npm test
import { beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { eq } from "drizzle-orm";
import { db } from "./support/test-db.ts";
import { area, areaNames, resetBlobs } from "./support/fake-blobs.ts";
import { products, siteSettings } from "../db/schema.ts";
import adminApi from "../netlify/functions/admin-api.mts";
import media from "../netlify/functions/media.mts";

const MAIN = "https://rogersmade.co.uk";
const LIVE = { context: "production", published: true, id: "livedeploy" };
const PREVIEW = { context: "deploy-preview", published: false, id: "previewdeploy" };
const BRANCH = { context: "branch-deploy", published: false, id: "branchdeploy" };
const OLD_PROD = { context: "production", published: false, id: "olddeploy" };
const TEST_DEPLOYS = { "deploy preview": PREVIEW, "branch deploy": BRANCH };

const LIVE_PHOTOS = "site:product-photos";
const LIVE_VIDEO = "site:homepage-video";
const own = (deploy: { id: string }, name: string) => `deploy:${deploy.id}:${name}`;

// An existing live homepage video, uploaded before this change (older ID style)
const LIVE_VIDEO_ID = "v1abcdef-livevideo01";
const LIVE_VIDEO_BYTES = new TextEncoder().encode("live homepage video bytes");
const LIVE_PHOTO_KEY = "11111111-2222-4333-8444-555555555555.jpg";
const LIVE_PHOTO_BYTES = new TextEncoder().encode("live product photo");
const LIVE_POSTER_KEY = "aaaaaaaa-2222-4333-8444-555555555555.jpg";

globalThis.fetch = (async (input: any, init: any = {}) => {
  const url = new URL(String(input?.url || input));
  if (url.pathname !== "/.netlify/identity/user") throw new Error(`Unexpected network call in a test: ${url}`);
  if (init.headers?.Authorization !== "Bearer admin.token") return new Response("{}", { status: 401, headers: { "Content-Type": "application/json" } });
  return new Response(JSON.stringify({ id: "admin-1", email: "owner@example.com", app_metadata: { roles: ["admin"] } }), { status: 200, headers: { "Content-Type": "application/json" } });
}) as typeof fetch;

const runOn = (deploy: unknown) => { (globalThis as any).Netlify = deploy === undefined ? undefined : { context: { deploy } }; };

function api(deploy: unknown, path: string, method = "GET", body?: unknown, type = "application/json") {
  runOn(deploy);
  const req = new Request(`${MAIN}/api/admin/${path}`, {
    method,
    headers: { Authorization: "Bearer admin.token", "Content-Type": type },
    body: body === undefined ? undefined : body instanceof Uint8Array ? body : JSON.stringify(body),
  });
  return adminApi(req, { deploy, site: { url: MAIN } } as any);
}

function fetchMedia(deploy: unknown, path: string) {
  runOn(deploy);
  const params = path.startsWith("/uploads/") ? { key: path.slice("/uploads/".length) } : { file: path.slice("/media/video/".length) };
  return media(new Request(`${MAIN}${path}`), { params } as any);
}

const bytesOf = async (res: Response) => new Uint8Array(await res.arrayBuffer());
const photo = (text: string) => new TextEncoder().encode(text);

// The full upload a browser does: start, send the parts, publish
async function uploadVideo(deploy: unknown, bytes: Uint8Array, poster?: string) {
  const start = await api(deploy, "video/upload", "POST");
  assert.equal(start.status, 201, "upload starts");
  const { uploadId } = await start.json();
  const part = await api(deploy, `video/upload/${uploadId}/0`, "PUT", bytes, "application/octet-stream");
  assert.equal(part.status, 200, "part accepted");
  const published = await api(deploy, "video/publish", "POST", { uploadId, size: bytes.byteLength, poster });
  assert.equal(published.status, 200, "video published");
  return { uploadId, video: (await published.json()).video };
}

const liveVideoSetting = () => ({
  enabled: true, custom: true, uploadId: LIVE_VIDEO_ID, size: LIVE_VIDEO_BYTES.byteLength,
  src: `/media/video/${LIVE_VIDEO_ID}.mp4`, poster: `/uploads/${LIVE_POSTER_KEY}`,
});

beforeEach(async () => {
  resetBlobs();
  // What's already in live storage: one product photo, the poster and the homepage video
  area(LIVE_PHOTOS).set(LIVE_PHOTO_KEY, { bytes: LIVE_PHOTO_BYTES, metadata: { contentType: "image/jpeg" } });
  area(LIVE_PHOTOS).set(LIVE_POSTER_KEY, { bytes: photo("live poster"), metadata: { contentType: "image/jpeg" } });
  area(LIVE_VIDEO).set(`${LIVE_VIDEO_ID}/0`, { bytes: LIVE_VIDEO_BYTES, metadata: {} });
  area(LIVE_VIDEO).set(`${LIVE_VIDEO_ID}/manifest`, {
    bytes: photo(JSON.stringify({ size: LIVE_VIDEO_BYTES.byteLength, chunkSize: 3 * 1024 * 1024, chunks: 1, type: "video/mp4" })), metadata: {},
  });
  await db.delete(siteSettings).where(eq(siteSettings.key, "homepage_video"));
  await db.insert(siteSettings).values({ key: "homepage_video", value: liveVideoSetting() });
});

const liveSnapshot = () => JSON.stringify([LIVE_PHOTOS, LIVE_VIDEO].map((n) => [...area(n).entries()].map(([k, e]) => [k, [...e.bytes]])));

describe("test deploys never write to the live file storage", () => {
  for (const [name, deploy] of Object.entries(TEST_DEPLOYS)) {
    test(`${name}: an uploaded photo is kept in this deploy's own storage, not the live storage`, async () => {
      const before = liveSnapshot();
      const res = await api(deploy, "photos", "POST", photo("preview photo"), "image/jpeg");
      assert.equal(res.status, 201);
      const { src } = await res.json();
      const key = src.slice("/uploads/".length);
      assert.ok(area(own(deploy, "product-photos")).has(key), "saved in this deploy's storage");
      assert.equal(area(LIVE_PHOTOS).has(key), false, "not in live storage");
      assert.equal(liveSnapshot(), before, "live storage unchanged");

      // This deploy shows it; the live site doesn't have it
      assert.deepEqual(await bytesOf(await fetchMedia(deploy, src)), photo("preview photo"));
      assert.equal((await fetchMedia(LIVE, src)).status, 404);
    });

    test(`${name}: a new homepage video doesn't touch the live video`, async () => {
      const before = liveSnapshot();
      const { uploadId, video } = await uploadVideo(deploy, photo("preview video"));
      assert.equal(liveSnapshot(), before, "live storage unchanged, old live video not deleted");
      assert.equal(area(LIVE_VIDEO).has(`${uploadId}/manifest`), false, "not in live storage");
      assert.ok(area(own(deploy, "homepage-video")).has(`${uploadId}/manifest`));

      // This deploy plays its own video; the live site still plays the live one unchanged
      assert.deepEqual(await bytesOf(await fetchMedia(deploy, video.src)), photo("preview video"));
      assert.equal((await fetchMedia(LIVE, video.src)).status, 404);
      assert.deepEqual(await bytesOf(await fetchMedia(LIVE, `/media/video/${LIVE_VIDEO_ID}.mp4`)), LIVE_VIDEO_BYTES);
    });

    test(`${name}: still shows the existing live photos and homepage video`, async () => {
      const pic = await fetchMedia(deploy, `/uploads/${LIVE_PHOTO_KEY}`);
      assert.equal(pic.status, 200);
      assert.deepEqual(await bytesOf(pic), LIVE_PHOTO_BYTES);
      assert.deepEqual(await bytesOf(await fetchMedia(deploy, `/media/video/${LIVE_VIDEO_ID}.mp4`)), LIVE_VIDEO_BYTES);
    });

    test(`${name}: restoring the original video, or deleting a product, never deletes live files`, async () => {
      const before = liveSnapshot();
      assert.equal((await api(deploy, "video", "PUT", { restoreOriginal: true })).status, 200);
      const created = await api(deploy, "products", "POST", {
        name: "Preview test lamp", category: "lamps", price: 10, stock: 1, images: [`/uploads/${LIVE_PHOTO_KEY}`],
      });
      assert.equal(created.status, 201);
      const { product } = await created.json();
      assert.equal((await api(deploy, `products/${product.id}`, "DELETE")).status, 200);
      assert.equal(liveSnapshot(), before, "live storage unchanged");
    });
  }

  test("a deploy with no storage of its own refuses uploads instead of using live storage", async () => {
    const before = liveSnapshot();
    for (const deploy of [{ context: "dev", published: false, id: "" }, undefined]) {
      assert.equal((await api(deploy, "photos", "POST", photo("x"), "image/jpeg")).status, 500);
      assert.equal((await api(deploy, "video/upload", "POST")).status, 500);
    }
    assert.equal(liveSnapshot(), before);
    // ...and can still show live files
    assert.equal((await fetchMedia(undefined, `/uploads/${LIVE_PHOTO_KEY}`)).status, 200);
  });
});

describe("homepage video uploads are write-once, with IDs chosen by the server", () => {
  test("the server picks the upload ID", async () => {
    const res = await api(LIVE, "video/upload", "POST");
    assert.equal(res.status, 201);
    const { uploadId } = await res.json();
    assert.match(uploadId, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  });

  test("parts sent to an ID the server didn't start are refused", async () => {
    const madeUp = "0f0f0f0f-1111-4222-8333-444455556666";
    assert.equal((await api(LIVE, `video/upload/${madeUp}/0`, "PUT", photo("x"), "application/octet-stream")).status, 404);
    assert.equal((await api(LIVE, "video/publish", "POST", { uploadId: madeUp, size: 1 })).status, 400);
    assert.equal(area(LIVE_VIDEO).has(`${madeUp}/0`), false);
  });

  for (const [name, deploy] of Object.entries({ "live site": LIVE, "deploy preview": PREVIEW, "older production deploy": OLD_PROD })) {
    test(`${name}: overwriting the existing live video (by its public ID) is rejected`, async () => {
      const before = liveSnapshot();
      const part = await api(deploy, `video/upload/${LIVE_VIDEO_ID}/0`, "PUT", photo("overwrite!"), "application/octet-stream");
      assert.ok([404, 409].includes(part.status), `part refused (${part.status})`);
      const pub = await api(deploy, "video/publish", "POST", { uploadId: LIVE_VIDEO_ID, size: 10 });
      assert.ok([400, 409].includes(pub.status), `publish refused (${pub.status})`);
      assert.equal(liveSnapshot(), before, "live video unchanged");
      assert.deepEqual(await bytesOf(await fetchMedia(LIVE, `/media/video/${LIVE_VIDEO_ID}.mp4`)), LIVE_VIDEO_BYTES);
    });
  }

  test("a published video uploaded with a server ID can't be overwritten or published again", async () => {
    const { uploadId, video } = await uploadVideo(LIVE, photo("new live video"));
    const part = await api(LIVE, `video/upload/${uploadId}/0`, "PUT", photo("overwrite!"), "application/octet-stream");
    assert.equal(part.status, 409);
    const again = await api(LIVE, "video/publish", "POST", { uploadId, size: 10 });
    assert.equal(again.status, 409);
    assert.deepEqual(await bytesOf(await fetchMedia(LIVE, video.src)), photo("new live video"));
  });

  test("a repeated part (a browser retry) keeps the first copy", async () => {
    const { uploadId } = await (await api(LIVE, "video/upload", "POST")).json();
    await api(LIVE, `video/upload/${uploadId}/0`, "PUT", photo("first"), "application/octet-stream");
    const retry = await api(LIVE, `video/upload/${uploadId}/0`, "PUT", photo("second"), "application/octet-stream");
    assert.equal(retry.status, 200);
    assert.equal((await retry.json()).alreadyReceived, true);
    assert.deepEqual([...area(LIVE_VIDEO).get(`${uploadId}/0`)!.bytes], [...photo("first")]);
  });
});

describe("the published live site still manages its own files", () => {
  test("photo uploads go to live storage and are served on the live site", async () => {
    const res = await api(LIVE, "photos", "POST", photo("new live photo"), "image/png");
    assert.equal(res.status, 201);
    const { src } = await res.json();
    assert.match(src, /^\/uploads\/[a-f0-9-]+\.png$/);
    assert.ok(area(LIVE_PHOTOS).has(src.slice("/uploads/".length)));
    const served = await fetchMedia(LIVE, src);
    assert.equal(served.headers.get("content-type"), "image/png");
    assert.deepEqual(await bytesOf(served), photo("new live photo"));
    assert.deepEqual(areaNames().filter((n) => n.startsWith("deploy:")), [], "nothing in any deploy's own storage");
  });

  test("replacing the homepage video publishes the new one and removes the old video and poster", async () => {
    const poster = (await (await api(LIVE, "photos", "POST", photo("new poster"), "image/jpeg")).json()).src;
    const { video } = await uploadVideo(LIVE, photo("replacement video"), poster);
    assert.equal(video.poster, poster);
    assert.deepEqual(await bytesOf(await fetchMedia(LIVE, video.src)), photo("replacement video"));
    assert.equal(area(LIVE_VIDEO).has(`${LIVE_VIDEO_ID}/manifest`), false, "old video removed");
    assert.equal(area(LIVE_PHOTOS).has(LIVE_POSTER_KEY), false, "old poster removed");
    const [row] = await db.select().from(siteSettings).where(eq(siteSettings.key, "homepage_video"));
    assert.equal((row.value as any).src, video.src);
  });

  test("restoring the original video removes the uploaded one", async () => {
    const res = await api(LIVE, "video", "PUT", { restoreOriginal: true });
    assert.equal(res.status, 200);
    assert.equal((await res.json()).video.custom, false);
    assert.equal([...area(LIVE_VIDEO).keys()].length, 0);
    assert.equal(area(LIVE_PHOTOS).has(LIVE_POSTER_KEY), false);
  });

  test("the video banner can still be switched off and on", async () => {
    const res = await api(LIVE, "video", "PUT", { enabled: false });
    assert.equal(res.status, 200);
    assert.equal((await res.json()).video.enabled, false);
  });

  test("photos taken off a product, or on a deleted product, are removed from live storage", async () => {
    const other = "22222222-2222-4333-8444-555555555555.jpg";
    area(LIVE_PHOTOS).set(other, { bytes: photo("second"), metadata: {} });
    const created = await api(LIVE, "products", "POST", {
      name: "Live test lamp", category: "lamps", price: 10, stock: 1, images: [`/uploads/${LIVE_PHOTO_KEY}`, `/uploads/${other}`],
    });
    const { product } = await created.json();
    await api(LIVE, `products/${product.id}`, "PUT", { ...product, images: [`/uploads/${other}`] });
    assert.equal(area(LIVE_PHOTOS).has(LIVE_PHOTO_KEY), false, "removed photo deleted");
    await api(LIVE, `products/${product.id}`, "DELETE");
    assert.equal(area(LIVE_PHOTOS).has(other), false, "deleted product's photo deleted");
    await db.delete(products).where(eq(products.id, product.id));
  });
});

describe("older production deploys can't change live files", () => {
  test("photo uploads and every homepage video change are refused", async () => {
    const before = liveSnapshot();
    const refused = [
      await api(OLD_PROD, "photos", "POST", photo("x"), "image/jpeg"),
      await api(OLD_PROD, "video/upload", "POST"),
      await api(OLD_PROD, "video/upload/0f0f0f0f-1111-4222-8333-444455556666/0", "PUT", photo("x"), "application/octet-stream"),
      await api(OLD_PROD, "video/publish", "POST", { uploadId: "0f0f0f0f-1111-4222-8333-444455556666", size: 1 }),
      await api(OLD_PROD, "video", "PUT", { restoreOriginal: true }),
      await api(OLD_PROD, "video", "PUT", { enabled: false }),
    ];
    for (const res of refused) {
      assert.equal(res.status, 409);
      assert.match((await res.json()).error, /only be changed on the live site/);
    }
    assert.equal(liveSnapshot(), before);
    const [row] = await db.select().from(siteSettings).where(eq(siteSettings.key, "homepage_video"));
    assert.deepEqual(row.value, liveVideoSetting(), "live homepage video setting unchanged");
    assert.deepEqual(areaNames().filter((n) => n.startsWith("deploy:")), [], "nothing saved anywhere");
  });

  test("deleting a product there leaves its live photos in place", async () => {
    const created = await api(OLD_PROD, "products", "POST", {
      name: "Old deploy lamp", category: "lamps", price: 10, stock: 1, images: [`/uploads/${LIVE_PHOTO_KEY}`],
    });
    const { product } = await created.json();
    assert.equal((await api(OLD_PROD, `products/${product.id}`, "DELETE")).status, 200);
    assert.ok(area(LIVE_PHOTOS).has(LIVE_PHOTO_KEY));
  });

  test("still shows the live photos and homepage video, and can read the video setting", async () => {
    assert.deepEqual(await bytesOf(await fetchMedia(OLD_PROD, `/uploads/${LIVE_PHOTO_KEY}`)), LIVE_PHOTO_BYTES);
    assert.deepEqual(await bytesOf(await fetchMedia(OLD_PROD, `/media/video/${LIVE_VIDEO_ID}.mp4`)), LIVE_VIDEO_BYTES);
    assert.equal((await api(OLD_PROD, "video")).status, 200);
  });
});
