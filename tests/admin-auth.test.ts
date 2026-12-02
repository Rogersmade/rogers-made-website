// Admin login checks, including from a private deploy preview. On a private preview,
// Netlify's visitor protection answers every request the server makes to the
// preview's own address with a 401 login page, so the login token must be checked at
// the site's main public address instead. Netlify Identity is a stand-in here.
// Run with: npm test
import { beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import "./support/test-db.ts";
import adminApi from "../netlify/functions/admin-api.mts";

const MAIN = "https://rogersmade.co.uk";
const PREVIEW = "https://deploy-preview-15--rogers-made-website.netlify.app";
const PREVIEW_DEPLOY = { context: "deploy-preview", published: false, id: "pr15" };
const LIVE_DEPLOY = { context: "production", published: true, id: "live" };

const USERS: Record<string, unknown> = {
  "Bearer admin.token": { id: "admin-1", email: "owner@example.com", app_metadata: { roles: ["admin"] } },
  "Bearer customer.token": { id: "user-2", email: "someone@example.com", app_metadata: { roles: [] } },
  "Bearer other.token": { id: "user-3", email: "editor@example.com", app_metadata: { roles: ["editor"] } },
};

let identityCalls: { url: string; auth: string }[] = [];
let identityDown = false;
globalThis.fetch = (async (input: any, init: any = {}) => {
  const url = new URL(String(input?.url || input));
  if (url.pathname !== "/.netlify/identity/user") throw new Error(`Unexpected network call in a test: ${url}`);
  const auth = String(init.headers?.Authorization || "");
  identityCalls.push({ url: url.href, auth });
  if (identityDown) throw new TypeError("fetch failed");
  // Private preview: Netlify's visitor protection answers before Identity sees the request
  if (url.hostname.endsWith("--rogers-made-website.netlify.app")) {
    return new Response("<!DOCTYPE html><title>Login Redirect</title>", { status: 401, headers: { "Content-Type": "text/html; charset=utf-8" } });
  }
  if (url.origin !== MAIN) throw new Error(`Login token sent somewhere unexpected: ${url.origin}`);
  const user = USERS[auth];
  return user
    ? new Response(JSON.stringify(user), { status: 200, headers: { "Content-Type": "application/json" } })
    : new Response(JSON.stringify({ code: 401, msg: "Invalid token: token is expired" }), { status: 401, headers: { "Content-Type": "application/json" } });
}) as typeof fetch;

function call(host: string, path: string, opts: { auth?: string; method?: string; body?: unknown; site?: unknown; deploy?: unknown } = {}) {
  const deploy = opts.deploy ?? PREVIEW_DEPLOY;
  (globalThis as any).Netlify = { context: { deploy } };
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (opts.auth !== undefined) headers.Authorization = opts.auth;
  const req = new Request(`${host}/api/admin/${path}`, { method: opts.method || "GET", headers, body: opts.body === undefined ? undefined : JSON.stringify(opts.body) });
  const context = { deploy, ...("site" in opts ? { site: opts.site } : { site: { id: "site-1", name: "rogers-made-website", url: MAIN } }) };
  return adminApi(req, context as any);
}

beforeEach(() => { identityCalls = []; identityDown = false; });

describe("admin login from a private deploy preview", () => {
  test("a valid admin login works: the token is checked at the main site's Identity, never the protected preview", async () => {
    const res = await call(PREVIEW, "me", { auth: "Bearer admin.token" });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.email, "owner@example.com");
    assert.equal(body.emailMode.live, false, "the preview still runs in test email mode");
    assert.deepEqual(identityCalls, [{ url: `${MAIN}/.netlify/identity/user`, auth: "Bearer admin.token" }], "token passed through unchanged, only to the main site");
  });

  test("an expired or invalid token is still refused", async () => {
    const res = await call(PREVIEW, "me", { auth: "Bearer expired.token" });
    assert.equal(res.status, 401);
    assert.equal((await res.json()).error, "Your login has expired. Please log in again.");
  });

  test("a logged-in user without the admin role is still refused, for reads and changes", async () => {
    for (const auth of ["Bearer customer.token", "Bearer other.token"]) {
      for (const [method, path, body] of [["GET", "orders"], ["GET", "products"], ["POST", "products", { name: "X" }], ["DELETE", "products/christmas-led-lamp"], ["POST", "emails/test", {}]] as const) {
        const res = await call(PREVIEW, path, { auth, method, body });
        assert.equal(res.status, 403, `${auth} ${method} ${path}`);
        assert.equal((await res.json()).error, "This account does not have admin access.");
      }
    }
  });

  test("a missing or malformed login is refused without contacting Identity", async () => {
    for (const auth of [undefined, "", "admin.token", "Basic YWRtaW46eA==", "Bearer ", "Bearer bad token", "Bearer <script>"]) {
      const res = await call(PREVIEW, "me", { auth });
      assert.equal(res.status, 401, String(auth));
    }
    assert.equal(identityCalls.length, 0);
  });

  test("if Identity can't be reached, the admin is told and nothing is allowed", async () => {
    identityDown = true;
    const res = await call(PREVIEW, "me", { auth: "Bearer admin.token" });
    assert.equal(res.status, 503);
  });

  test("this is the original problem: checking at the preview's own address is blocked by its protection", async () => {
    // With no main address from Netlify, the request's own address is the fallback,
    // and on a private preview that check can't reach Identity, so it's refused (never allowed)
    const res = await call(PREVIEW, "me", { auth: "Bearer admin.token", site: undefined });
    assert.equal(res.status, 401);
    assert.deepEqual(identityCalls.map((c) => c.url), [`${PREVIEW}/.netlify/identity/user`]);
  });

  test("an unusable main address falls back to the request's own address", async () => {
    for (const site of [{}, { url: "" }, { url: "not a url" }, { url: "http://rogersmade.co.uk" }, { url: "javascript:alert(1)" }]) {
      identityCalls = [];
      await call(PREVIEW, "me", { auth: "Bearer admin.token", site });
      assert.deepEqual(identityCalls.map((c) => c.url), [`${PREVIEW}/.netlify/identity/user`], JSON.stringify(site));
    }
  });
});

describe("admin login on the live site is unchanged", () => {
  test("admin works, non-admins and bad tokens are refused", async () => {
    const ok = await call(MAIN, "me", { auth: "Bearer admin.token", deploy: LIVE_DEPLOY });
    assert.equal(ok.status, 200);
    assert.equal((await ok.json()).emailMode.live, true);
    assert.equal((await call(MAIN, "me", { auth: "Bearer customer.token", deploy: LIVE_DEPLOY })).status, 403);
    assert.equal((await call(MAIN, "me", { auth: "Bearer expired.token", deploy: LIVE_DEPLOY })).status, 401);
    assert.ok(identityCalls.every((c) => c.url === `${MAIN}/.netlify/identity/user`));
  });

  test("without a main address from Netlify, the live site checks at its own address, as before", async () => {
    const res = await call(MAIN, "me", { auth: "Bearer admin.token", deploy: LIVE_DEPLOY, site: undefined });
    assert.equal(res.status, 200);
    assert.deepEqual(identityCalls.map((c) => c.url), [`${MAIN}/.netlify/identity/user`]);
  });
});
