// Past Projects gallery: up to 60 photos, managed in the admin and shown on the public
// Past Projects page. Photos use the same file storage as product photos, so deploy
// previews keep their uploads to themselves and never change or delete live photos.
// Every change needs an admin login. Netlify Blobs and Netlify Identity are stand-ins here.
// Run with: npm test
import { beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { eq } from "drizzle-orm";
import { db } from "./support/test-db.ts";
import { area, resetBlobs } from "./support/fake-blobs.ts";
import { siteSettings } from "../db/schema.ts";
import adminApi from "../netlify/functions/admin-api.mts";
import pastProjects from "../netlify/functions/past-projects.mts";
import media from "../netlify/functions/media.mts";

const MAIN = "https://rogersmade.co.uk";
const LIVE = { context: "production", published: true, id: "livedeploy" };
const PREVIEW = { context: "deploy-preview", published: false, id: "previewdeploy" };
const OLD_PROD = { context: "production", published: false, id: "olddeploy" };
const LIVE_PHOTOS = "site:product-photos";
const PREVIEW_PHOTOS = `deploy:${PREVIEW.id}:product-photos`;

globalThis.fetch = (async (input: any, init: any = {}) => {
  const url = new URL(String(input?.url || input));
  if (url.pathname !== "/.netlify/identity/user") throw new Error(`Unexpected network call in a test: ${url}`);
  const auth = init.headers?.Authorization;
  if (auth === "Bearer customer.token") {
    return new Response(JSON.stringify({ id: "u2", email: "someone@example.com", app_metadata: { roles: [] } }), { status: 200, headers: { "Content-Type": "application/json" } });
  }
  if (auth !== "Bearer admin.token") return new Response("{}", { status: 401, headers: { "Content-Type": "application/json" } });
  return new Response(JSON.stringify({ id: "admin-1", email: "owner@example.com", app_metadata: { roles: ["admin"] } }), { status: 200, headers: { "Content-Type": "application/json" } });
}) as typeof fetch;

const runOn = (deploy: unknown) => { (globalThis as any).Netlify = { context: { deploy } }; };
const bytes = (text: string) => new TextEncoder().encode(text);

function api(deploy: unknown, path: string, method = "GET", body?: Uint8Array, opts: { type?: string; token?: string | null } = {}) {
  runOn(deploy);
  const headers: Record<string, string> = { "Content-Type": opts.type || "image/jpeg" };
  if (opts.token !== null) headers.Authorization = `Bearer ${opts.token || "admin.token"}`;
  return adminApi(new Request(`${MAIN}/api/admin/${path}`, { method, headers, body }), { deploy, site: { url: MAIN } } as any);
}

async function upload(deploy: unknown, text: string) {
  const res = await api(deploy, "past-projects", "POST", bytes(text));
  assert.equal(res.status, 201, `upload of "${text}" accepted`);
  return res.json();
}

async function publicList(deploy: unknown) {
  runOn(deploy);
  const res = await pastProjects();
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("Netlify-Cache-Tag"), "past-projects");
  return (await res.json()).photos as { src: string }[];
}

async function served(deploy: unknown, src: string) {
  runOn(deploy);
  return media(new Request(`${MAIN}${src}`), { params: { key: src.slice("/uploads/".length) } } as any);
}

const keyOf = (src: string) => src.slice("/uploads/".length);

beforeEach(async () => {
  resetBlobs();
  await db.delete(siteSettings).where(eq(siteSettings.key, "past_projects"));
});

describe("admin login is required for every gallery change", () => {
  for (const [label, token] of [["no login", null], ["an expired login", "expired.token"], ["a non-admin account", "customer.token"]] as const) {
    test(`${label}: uploads, replacements and deletions are refused and nothing is stored`, async () => {
      const { photo } = await upload(LIVE, "existing");
      const before = [...area(LIVE_PHOTOS).keys()];
      for (const [path, method] of [["past-projects", "POST"], [`past-projects/${photo.id}`, "PUT"], [`past-projects/${photo.id}`, "DELETE"], ["past-projects", "GET"]]) {
        const res = await api(LIVE, path, method, method === "POST" || method === "PUT" ? bytes("attack") : undefined, { token });
        assert.ok(res.status === 401 || res.status === 403, `${method} ${path} refused (${res.status})`);
      }
      assert.deepEqual([...area(LIVE_PHOTOS).keys()], before, "storage unchanged");
      assert.equal((await publicList(LIVE)).length, 1, "gallery unchanged");
    });
  }
});

describe("on the live site", () => {
  test("an uploaded photo is stored permanently in the live photo storage and shown on the public page", async () => {
    const r = await upload(LIVE, "workshop table");
    assert.equal(r.used, 1);
    assert.equal(r.max, 60);
    assert.match(r.photo.src, /^\/uploads\/[0-9a-f-]+\.jpg$/);
    assert.ok(area(LIVE_PHOTOS).has(keyOf(r.photo.src)), "saved in the live photo storage");
    assert.deepEqual(await publicList(LIVE), [{ src: r.photo.src }]);
    const file = await served(LIVE, r.photo.src);
    assert.equal(file.status, 200);
    assert.deepEqual(new Uint8Array(await file.arrayBuffer()), bytes("workshop table"));
  });

  test("new photos appear first; the admin count matches", async () => {
    const a = await upload(LIVE, "a");
    const b = await upload(LIVE, "b");
    const list = await publicList(LIVE);
    assert.deepEqual(list.map((p) => p.src), [b.photo.src, a.photo.src]);
    const res = await api(LIVE, "past-projects");
    const body = await res.json();
    assert.equal(body.used, 2);
    assert.equal(body.photos.length, 2);
  });

  test("the gallery holds at most 60 photos: the 61st is refused and leaves no file behind", async () => {
    for (let i = 0; i < 60; i++) await upload(LIVE, `photo ${i}`);
    const files = area(LIVE_PHOTOS).size;
    const res = await api(LIVE, "past-projects", "POST", bytes("one too many"));
    assert.equal(res.status, 409);
    assert.match((await res.json()).error, /All 60 spaces are in use/);
    assert.equal(area(LIVE_PHOTOS).size, files, "no extra file stored");
    assert.equal((await publicList(LIVE)).length, 60);
  });

  test("uploads arriving at the same moment never go over 60", async () => {
    for (let i = 0; i < 58; i++) await upload(LIVE, `photo ${i}`);
    const results = await Promise.all([1, 2, 3, 4].map((n) => api(LIVE, "past-projects", "POST", bytes(`race ${n}`))));
    assert.deepEqual(results.map((r) => r.status).sort(), [201, 201, 409, 409]);
    assert.equal((await publicList(LIVE)).length, 60);
    assert.equal(area(LIVE_PHOTOS).size, 60, "refused uploads leave no files");
  });

  test("replacing a photo keeps its place, shows the new photo and removes the old file", async () => {
    const a = await upload(LIVE, "a");
    const b = await upload(LIVE, "b");
    const c = await upload(LIVE, "c");
    const res = await api(LIVE, `past-projects/${b.photo.id}`, "PUT", bytes("b, better photo"));
    assert.equal(res.status, 200);
    const { photo } = await res.json();
    assert.equal(photo.id, b.photo.id);
    assert.notEqual(photo.src, b.photo.src);
    assert.deepEqual((await publicList(LIVE)).map((p) => p.src), [c.photo.src, photo.src, a.photo.src]);
    assert.equal(area(LIVE_PHOTOS).has(keyOf(b.photo.src)), false, "old file removed");
    assert.deepEqual(new Uint8Array(await (await served(LIVE, photo.src)).arrayBuffer()), bytes("b, better photo"));
  });

  test("replacing works even when the gallery is full", async () => {
    let first: any;
    for (let i = 0; i < 60; i++) first = await upload(LIVE, `photo ${i}`);
    const res = await api(LIVE, `past-projects/${first.photo.id}`, "PUT", bytes("replacement"));
    assert.equal(res.status, 200);
    assert.equal((await res.json()).used, 60);
  });

  test("deleting a photo removes it from the page and frees a space", async () => {
    const a = await upload(LIVE, "a");
    const b = await upload(LIVE, "b");
    const res = await api(LIVE, `past-projects/${a.photo.id}`, "DELETE");
    assert.equal(res.status, 200);
    assert.equal((await res.json()).used, 1);
    assert.deepEqual((await publicList(LIVE)).map((p) => p.src), [b.photo.src]);
    assert.equal(area(LIVE_PHOTOS).has(keyOf(a.photo.src)), false, "file removed");
    assert.equal((await served(LIVE, a.photo.src)).status, 404);
  });

  test("an unknown photo can't be replaced or deleted, and nothing is stored", async () => {
    await upload(LIVE, "a");
    const files = area(LIVE_PHOTOS).size;
    const unknown = "00000000-0000-4000-8000-000000000000";
    assert.equal((await api(LIVE, `past-projects/${unknown}`, "PUT", bytes("x"))).status, 404);
    assert.equal((await api(LIVE, `past-projects/${unknown}`, "DELETE")).status, 404);
    assert.equal((await api(LIVE, "past-projects/not-an-id", "DELETE")).status, 404);
    assert.equal(area(LIVE_PHOTOS).size, files);
  });

  test("only JPEG, PNG and WebP photos up to 5 MB are accepted", async () => {
    assert.equal((await api(LIVE, "past-projects", "POST", bytes("<svg/>"), { type: "image/svg+xml" })).status, 400);
    assert.equal((await api(LIVE, "past-projects", "POST", new Uint8Array(0))).status, 400);
    assert.equal((await api(LIVE, "past-projects", "POST", new Uint8Array(5 * 1024 * 1024 + 1))).status, 400);
    assert.equal(area(LIVE_PHOTOS).size, 0);
    assert.deepEqual(await publicList(LIVE), []);
  });

  test("deleting a gallery photo never touches product photos", async () => {
    area(LIVE_PHOTOS).set("11111111-2222-4333-8444-555555555555.jpg", { bytes: bytes("product photo"), metadata: { contentType: "image/jpeg" } });
    const a = await upload(LIVE, "a");
    await api(LIVE, `past-projects/${a.photo.id}`, "DELETE");
    assert.ok(area(LIVE_PHOTOS).has("11111111-2222-4333-8444-555555555555.jpg"));
  });
});

describe("deploy previews and older deploys never change live photos", () => {
  test("a deploy preview keeps its uploads to itself, and deleting or replacing there never removes a live file", async () => {
    // The preview's database is a copy of the live one, so it lists the live photo too
    const live = await upload(LIVE, "live photo");
    const liveKeys = [...area(LIVE_PHOTOS).keys()];
    const mine = await upload(PREVIEW, "preview photo");
    assert.ok(area(PREVIEW_PHOTOS).has(keyOf(mine.photo.src)), "saved in the preview's own storage");
    assert.equal(area(LIVE_PHOTOS).has(keyOf(mine.photo.src)), false);
    assert.equal((await served(PREVIEW, mine.photo.src)).status, 200, "the preview shows its own upload");
    assert.equal((await served(PREVIEW, live.photo.src)).status, 200, "and still shows live photos");

    const replaced = await api(PREVIEW, `past-projects/${live.photo.id}`, "PUT", bytes("preview replacement"));
    assert.equal(replaced.status, 200);
    const { photo } = await replaced.json();
    assert.ok(area(PREVIEW_PHOTOS).has(keyOf(photo.src)), "the replacement is in the preview's own storage");
    assert.equal((await api(PREVIEW, `past-projects/${mine.photo.id}`, "DELETE")).status, 200);
    assert.equal((await api(PREVIEW, `past-projects/${live.photo.id}`, "DELETE")).status, 200);
    assert.deepEqual([...area(LIVE_PHOTOS).keys()], liveKeys, "live files untouched");
    assert.equal((await served(LIVE, live.photo.src)).status, 200, "the live site still serves its photo");
  });

  test("an older production deploy can show the gallery but can't change it", async () => {
    const live = await upload(LIVE, "live photo");
    for (const [path, method] of [["past-projects", "POST"], [`past-projects/${live.photo.id}`, "PUT"], [`past-projects/${live.photo.id}`, "DELETE"]]) {
      const res = await api(OLD_PROD, path, method, method === "DELETE" ? undefined : bytes("x"));
      assert.equal(res.status, 409, `${method} refused`);
    }
    assert.deepEqual(await publicList(OLD_PROD), [{ src: live.photo.src }]);
    assert.equal(area(LIVE_PHOTOS).size, 1);
  });
});

describe("the public list", () => {
  test("is empty before any photo is uploaded, and never shows broken or extra entries", async () => {
    assert.deepEqual(await publicList(LIVE), []);
    const good = Array.from({ length: 65 }, (_, i) => ({ id: `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`, src: `/uploads/photo-${i}.jpg`, addedAt: "" }));
    await db.insert(siteSettings).values({ key: "past_projects", value: { photos: [{ id: "x", src: "https://evil.example/p.jpg" }, ...good] } });
    const list = await publicList(LIVE);
    assert.equal(list.length, 60);
    assert.ok(list.every((p) => /^\/uploads\//.test(p.src)));
  });
});
