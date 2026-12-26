// QR codes on plaques: the public redirect, the weekday videos, the QR Codes tab's server
// side and the preview safeguards. Orders are in plaque-orders.test.ts. Nothing here touches the
// network, the live site or real storage. Every customer is made up. Run with: npm test
import { beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { client } from "./support/test-db.ts";
import { area, resetBlobs } from "./support/fake-blobs.ts";
import { cacheState, purged } from "./support/no-cache.ts";
import qr, { config as qrConfig } from "../netlify/functions/qr.mts";
import adminApi from "../netlify/functions/admin-api.mts";
import { QR_CODE, isVideo, newQrCode, parseYouTubeLink, weekdayNow, youTubeUrl } from "../netlify/lib/qr.ts";
import { resetCleanupStateForTests, runPreviewCleanup } from "../netlify/lib/preview-cleanup.ts";

const SITE = "https://rogersmade.co.uk";
const LIVE = { context: "production", published: true, id: "live" };
const OLD_LIVE = { context: "production", published: false, id: "old" };
const PREVIEW = { context: "deploy-preview", published: false, id: "pr1" };
const BRANCH = { context: "branch-deploy", published: false, id: "br1" };
const LIVE_FILES = "site:qr-codes";
const PREVIEW_FILES = "deploy:pr1:qr-codes";
const runAs = (deploy: unknown) => { (globalThis as any).Netlify = { context: { deploy } }; };

let youtube: () => Response = () => Response.json({ width: 113, height: 200 });
let youtubeCalls: string[] = [];
let emails: any[] = [];
globalThis.fetch = (async (input: any, init: any = {}) => {
  const url = new URL(String(input?.url || input));
  if (url.pathname === "/.netlify/identity/user") {
    const roles = ({ "Bearer admin.token": ["admin"], "Bearer other.token": ["editor"] } as Record<string, string[]>)[init.headers?.Authorization];
    return roles ? Response.json({ id: "u", email: "owner@example.com", app_metadata: { roles } }) : Response.json({}, { status: 401 });
  }
  if (url.href.startsWith("https://www.youtube.com/oembed?")) { youtubeCalls.push(url.href); return youtube(); }
  if (url.href === "https://api.resend.com/emails") { emails.push(JSON.parse(init.body)); return Response.json({ id: "sent" }); }
  throw new Error(`Unexpected network call in a test: ${url}`);
}) as typeof fetch;

async function admin(path: string, method = "GET", body?: unknown, auth: string | null = "Bearer admin.token") {
  const res = await adminApi(new Request(`${SITE}/api/admin/${path}`, {
    method, headers: { "Content-Type": "application/json", ...(auth ? { Authorization: auth } : {}) }, body: body === undefined ? undefined : JSON.stringify(body),
  }), { site: { url: SITE } } as any);
  return { status: res.status, body: (await res.json()) as any };
}
const scan = (code: string, query = "", method = "GET") =>
  qr(new Request(`${SITE}/q/${code}${query}`, { method }), { params: { code } } as any);
const at = async <T>(iso: string, run: () => Promise<T>) => {
  const real = Date.now;
  Date.now = () => Date.parse(iso);
  try { return await run(); } finally { Date.now = real; }
};

const A = "AAAAAAAAAA1", B = "BBBBBBBBBB2";
const short = (id: string) => `https://www.youtube.com/shorts/${id}`;
const FIVE = ["v1v1v1v1v1a", "v2v2v2v2v2b", "v3v3v3v3v3c", "v4v4v4v4v4d", "v5v5v5v5v5e"];
const weeklyBody = () => ({ videos: FIVE.map(short) });

// A live personalised code, made the way the admin makes one: inside a paid, approved order
let made = 0;
async function makeCode(url = short(A)) {
  const ref = `RM-QR-${++made}`;
  await client.query(`insert into orders (id, status, items, subtotal_pence, delivery_pence, total_pence, customer_name, email, address, fulfilment, production_started_at, video_permissions)
    values ($1, 'paid', '[{"id":"p","name":"P","qty":1,"unitPence":1,"video":true}]', 1, 0, 1, 'Made Up', 'made.up@example.com', '{}', 'permissions_confirmed', now(), '{"marketing":false}')`, [ref]);
  const r = await admin(`orders/${ref}/codes`, "POST", { url, checked: true });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return { ref, id: r.body.order.plaque.codes[0].id as string, act: (action: string) => admin(`orders/${ref}/codes/${r.body.order.plaque.codes[0].id}`, "POST", { action }) };
}

beforeEach(async () => {
  resetBlobs(); resetCleanupStateForTests();
  purged.length = 0; cacheState.failures = 0; youtubeCalls = []; emails = [];
  youtube = () => Response.json({ width: 113, height: 200 });
  process.env.PREVIEW_CLEANUP_ENABLED = "true";
  process.env.RESEND_API_KEY = "test";
  await client.exec("delete from order_emails; delete from qr_codes; delete from orders; delete from site_settings; delete from products where qr_type <> ''; reset neon.branch_id");
  runAs(LIVE);
});

describe("YouTube links", () => {
  test("accepts real YouTube links and keeps only the video ID", () => {
    for (const [link, format] of [
      [`https://www.youtube.com/watch?v=${A}`, "video"], [`https://youtube.com/watch?v=${A}&t=5s`, "video"], [`https://m.youtube.com/watch?v=${A}`, "video"],
      [`https://youtu.be/${A}?si=abc`, "video"], [`youtu.be/${A}`, "video"], [`https://studio.youtube.com/video/${A}/edit`, "video"],
      [`https://www.youtube.com/shorts/${A}?feature=share`, "shorts"], [` www.youtube.com/shorts/${A} `, "shorts"],
    ]) assert.deepEqual(parseYouTubeLink(link), { id: A, format }, link);
  });

  test("refuses anything else, including lookalikes and other destinations", () => {
    for (const link of [
      "", "hello", A, "https://example.com/", `https://example.com/watch?v=${A}`, `https://youtube.com.evil.com/watch?v=${A}`, `https://evilyoutube.com/watch?v=${A}`,
      `https://youtube.com@evil.com/watch?v=${A}`, `https://user:pass@youtube.com/watch?v=${A}`, `https://youtube.com:8443/watch?v=${A}`,
      `https://evil.com/?u=https://youtube.com/watch?v=${A}`, `javascript:alert(1)//youtube.com/watch?v=${A}`, `data:text/html,${A}`, `//evil.com/${A}`,
      "https://www.youtube.com/watch?v=short", `https://www.youtube.com/watch?v=${A}x`, `https://www.youtube.com/shorts/${A}/extra`,
      "https://www.youtube.com/redirect?q=https://evil.com", "https://www.youtube.com/@RogersMade", "https://www.youtube.com/playlist?list=PL123", "https://youtu.be/../../evil",
    ]) assert.equal(parseYouTubeLink(link), null, link);
  });

  test("a destination can only ever be built from a valid video", () => {
    assert.equal(youTubeUrl({ id: A, format: "shorts" }), `https://www.youtube.com/shorts/${A}`);
    assert.equal(youTubeUrl({ id: A, format: "video" }), `https://www.youtube.com/watch?v=${A}`);
    for (const bad of [{ id: "https://evil", format: "shorts" }, { id: A, format: "evil" }, null]) {
      assert.equal(isVideo(bad), false);
      assert.throws(() => youTubeUrl(bad as any));
    }
  });
});

test("personal codes are 16 random characters and don't repeat", () => {
  const seen = new Set<string>();
  for (let i = 0; i < 20000; i++) { const c = newQrCode(); assert.match(c, QR_CODE); seen.add(c); }
  assert.equal(seen.size, 20000);
});

describe("weekday videos", () => {
  const T = (iso: string) => Date.parse(iso);
  const playing = (iso: string) => weekdayNow(T(iso)).current + 1;

  test("Monday to Friday play videos 1 to 5, Friday's plays all weekend, then Monday starts again", () => {
    assert.deepEqual(["2027-01-04", "2027-01-05", "2027-01-06", "2027-01-07", "2027-01-08", "2027-01-09", "2027-01-10", "2027-01-11"].map((d) => playing(`${d}T12:00:00Z`)), [1, 2, 3, 4, 5, 5, 5, 1]);
  });

  test("changes at midnight UK time on the right day, every day for twenty years", () => {
    const clock = new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/London", weekday: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
    const DAYS = ["Mon", "Tue", "Wed", "Thu", "Fri"];
    let now = T("2027-01-04T00:00:00Z"), expected = 0, changes = 0;
    while (now < T("2047-01-01T00:00:00Z")) {
      const w = weekdayNow(now);
      assert.equal(w.current, expected);
      assert.equal(w.next, (expected + 1) % 5);
      assert.equal(clock.format(now).replace(",", ""), `${DAYS[expected]} 00:00`);
      assert.equal(weekdayNow(w.changesAt - 1).current, expected, "still playing until the last moment");
      now = w.changesAt; expected = (expected + 1) % 5; changes++;
    }
    assert.ok(changes > 5200);
  });

  test("handles both clock changes and New Year", () => {
    // Clocks go forward on Sunday 28 March and back on Sunday 31 October 2027
    assert.deepEqual(["2027-03-28T22:59:59Z", "2027-03-28T23:00:00Z", "2027-03-29T22:59:59Z", "2027-03-29T23:00:00Z"].map(playing), [5, 1, 1, 2]);
    assert.deepEqual(["2027-10-31T23:59:59Z", "2027-11-01T00:00:00Z", "2027-11-01T23:59:59Z", "2027-11-02T00:00:00Z"].map(playing), [5, 1, 1, 2]);
    assert.deepEqual(["2027-12-31T23:59:59Z", "2028-01-02T23:59:59Z", "2028-01-03T00:00:00Z"].map(playing), [5, 5, 1]);
  });
});

describe("scanning", () => {
  test("weekly: opens today's video and is never cached past the next change", async () => {
    assert.equal((await scan("weekly")).status, 404, "nothing set up yet");
    assert.equal((await admin("qr/weekly", "PUT", weeklyBody())).status, 200);
    for (const [when, id, seconds] of [
      ["2027-01-11T00:00:00Z", FIVE[0], 86400], ["2027-01-12T12:00:00Z", FIVE[1], 43200], ["2027-01-14T23:59:00Z", FIVE[3], 60],
      ["2027-01-15T00:00:00Z", FIVE[4], 3 * 86400], ["2027-01-17T12:00:00Z", FIVE[4], 43200], ["2027-01-18T00:00:00Z", FIVE[0], 86400],
    ] as const) {
      const res = await at(when, () => scan("weekly"));
      assert.equal(res.status, 302);
      assert.equal(res.headers.get("location"), short(id));
      assert.equal(res.headers.get("netlify-cdn-cache-control"), `public, durable, max-age=${seconds}`, when);
    }
    const last = await at("2027-01-12T23:59:59.500Z", () => scan("weekly"));
    assert.equal(last.headers.get("netlify-cdn-cache-control"), "no-store");
  });

  test("a scan never opens the database", async () => {
    await admin("qr/weekly", "PUT", weeklyBody());
    const code = await makeCode();
    const query = client.query, exec = client.exec;
    (client as any).query = (client as any).exec = () => { throw new Error("database used"); };
    try {
      assert.equal((await scan("weekly")).status, 302);
      assert.equal((await scan(code.id)).status, 302);
      assert.equal((await scan("0000000000000000")).status, 404);
    } finally { client.query = query; client.exec = exec; }
    for (const f of ["../netlify/functions/qr.mts", "../netlify/lib/qr.ts", "../netlify/lib/file-storage.ts"]) {
      assert.ok(!/from "[^"]*db\//.test(readFileSync(new URL(f, import.meta.url), "utf8")), `${f} must not import the database`);
    }
  });

  test("nothing in the scanned address can change where it goes", async () => {
    const { id } = await makeCode();
    for (const q of ["?url=https://evil.com", "?v=evil", "?to=//evil.com&next=https://evil.com"]) assert.equal((await scan(id, q)).headers.get("location"), short(A));
    assert.equal((await scan(id.toUpperCase())).headers.get("location"), short(A));
    for (const bad of ["https:%2F%2Fevil.com", "..%2F..%2Fweekly", "code/x", "published", "short", `${id}x`, "iiiiiiiiiiiiiiii"]) {
      const res = await scan(bad);
      assert.equal(res.status, 404, bad);
      assert.equal(res.headers.get("location"), null);
    }
  });

  test("a tampered stored file can't send anyone away from YouTube", async () => {
    const store = area(LIVE_FILES), id = "abcdefghjkmnpqrs", put = (key: string, v: unknown) => store.set(key, { bytes: new TextEncoder().encode(JSON.stringify(v)), metadata: {} });
    for (const v of [{ id: "https://evil.com", format: "shorts" }, { url: "https://evil.com" }, "https://evil.com", { id: A, format: "../evil" }]) {
      put(`code/${id}`, v);
      assert.equal((await scan(id)).status, 404);
    }
    put("weekly", { videos: Array(5).fill({ id: "https://evil.com", format: "shorts" }) });
    assert.equal((await scan("weekly")).status, 404);
  });

  test("search engines are told to stay away, phones always ask again, and only reads are allowed", async () => {
    const { id } = await makeCode();
    for (const res of [await scan(id), await scan("0000000000000000"), await scan("bad")]) {
      assert.match(res.headers.get("x-robots-tag")!, /noindex/);
      assert.match(res.headers.get("cache-control")!, /no-store|max-age=0/);
    }
    assert.equal((await scan(id, "", "HEAD")).status, 302);
    assert.equal((await scan(id, "", "POST")).status, 405);
    assert.equal(qrConfig.path, "/q/:code");
    assert.equal("schedule" in qrConfig, false);
    assert.ok(qrConfig.rateLimit);
  });

  test("unknown, deactivated and deleted codes all look the same", async () => {
    const off = await makeCode(), gone = await makeCode();
    await off.act("deactivate");
    await gone.act("deactivate"); await gone.act("delete");
    const pages = await Promise.all([off.id, gone.id, "0000000000000000"].map(async (c) => { const r = await scan(c); return [r.status, await r.text()]; }));
    assert.equal(pages[0][0], 404);
    assert.match(String(pages[0][1]), /This video isn't available\. Please contact Rogers Made\./);
    for (const p of pages) assert.deepEqual(p, pages[0]);
  });

  test("if storage can't be read, the answer isn't cached", async () => {
    runAs({ context: "deploy-preview", published: false }); // no storage of its own
    const res = await scan("weekly");
    assert.equal(res.status, 503);
    assert.equal(res.headers.get("cache-control"), "no-store");
    assert.equal(res.headers.get("netlify-cdn-cache-control"), null);
  });
});

describe("admin: access", () => {
  test("every QR action needs an admin login", async () => {
    const { id, ref } = await makeCode();
    for (const [auth, status] of [[null, 401], ["Bearer expired.token", 401], ["Bearer other.token", 403]] as const) {
      for (const [path, method] of [["qr", "GET"], ["qr/weekly", "PUT"], ["qr/publish", "POST"], ["qr/samples", "POST"], [`orders/${ref}/plaque`, "POST"], [`orders/${ref}/codes`, "POST"], [`orders/${ref}/codes/${id}`, "PUT"], [`orders/${ref}/codes/${id}`, "POST"]]) {
        assert.equal((await admin(path, method, method === "GET" ? undefined : {}, auth)).status, status, `${method} ${path}`);
      }
    }
    assert.equal((await scan(id)).status, 302, "nothing changed");
  });

  test("older versions of the live site can't change anything", async () => {
    runAs(OLD_LIVE);
    const r = await admin("qr/weekly", "PUT", weeklyBody());
    assert.equal(r.status, 409);
    assert.match(r.body.error, /QR codes can only be changed on the live site/);
    assert.equal((await client.query("select 1 from site_settings where key = 'qr_weekly'")).rows.length, 0);
  });
});

describe("admin: weekday videos", () => {
  test("saves five videos and shows what's playing", async () => {
    const r = await at("2027-01-15T10:00:00Z", () => admin("qr/weekly", "PUT", weeklyBody()));
    assert.deepEqual(r.body.weekly.playing, { current: "Friday", next: "Monday", changesAt: "2027-01-18T00:00:00.000Z" });
    assert.equal(r.body.weekly.address, "https://rogersmade.co.uk/q/weekly");
    assert.equal(youtubeCalls.length, 5);
    assert.deepEqual(purged, [["qr-weekly"]], "only the weekly code's cache is cleared");
  });

  test("isn't live until all five videos are there, then can't be left incomplete", async () => {
    const part = { videos: [...FIVE.slice(0, 4).map(short), ""] };
    assert.equal((await admin("qr/weekly", "PUT", part)).body.weekly.playing, null);
    assert.equal((await scan("weekly")).status, 404);
    await admin("qr/weekly", "PUT", weeklyBody());
    const r = await admin("qr/weekly", "PUT", part);
    assert.equal(r.status, 400);
    assert.match(r.body.error, /needs a video for every weekday/);
    assert.equal((await scan("weekly")).status, 302, "plaques already sold keep working");
  });

  test("refuses links that aren't YouTube and videos YouTube doesn't know", async () => {
    const bad = weeklyBody(); bad.videos[1] = "https://evil.com";
    assert.match((await admin("qr/weekly", "PUT", bad)).body.error, /^Tuesday: That isn't a YouTube/);
    youtube = () => new Response("", { status: 400 });
    assert.match((await admin("qr/weekly", "PUT", weeklyBody())).body.error, /^Monday: YouTube couldn't find/);
  });

  test("changing one video keeps the same code and asks YouTube about that one only", async () => {
    const before = (await admin("qr/weekly", "PUT", weeklyBody())).body.weekly.address;
    youtubeCalls = [];
    const next = weeklyBody(); next.videos[2] = short(B);
    assert.equal((await admin("qr/weekly", "PUT", next)).body.weekly.address, before);
    assert.equal(youtubeCalls.length, 1);
    assert.equal((await at("2027-01-13T09:00:00Z", () => scan("weekly"))).headers.get("location"), short(B));
  });

  test("saving with nothing changed writes nothing, clears nothing and asks nobody", async () => {
    await admin("qr/weekly", "PUT", weeklyBody());
    const saved = (await client.query<any>("select updated_at from site_settings where key = 'qr_weekly'")).rows[0].updated_at;
    purged.length = 0; youtubeCalls = [];
    assert.equal((await admin("qr/weekly", "PUT", weeklyBody())).body.unchanged, true);
    assert.deepEqual([purged.length, youtubeCalls.length], [0, 0]);
    assert.deepEqual((await client.query<any>("select updated_at from site_settings where key = 'qr_weekly'")).rows[0].updated_at, saved);
  });
});

describe("products", () => {
  const product = { name: "Any name at all", category: "qr-code-plaques", price: 30, delivery: 4, stock: 3, images: ["/assets/images/products/personalised-oak-house-sign-1.jpg"], deliveryNote: "Within 5 working days" };

  test("the plaque type is a setting, kept through a rename and never guessed from the name", async () => {
    const made = await admin("products", "POST", { ...product, qrType: "personalised" });
    assert.equal(made.body.product.qrType, "personalised");
    const id = made.body.product.id;
    const renamed = await admin(`products/${id}`, "PUT", { ...product, name: "Completely different" });
    assert.deepEqual([renamed.body.product.id, renamed.body.product.qrType], [id, "personalised"]);
    const lookalike = await admin("products", "POST", { ...product, name: "Personalised Video QR Plaque" });
    assert.equal(lookalike.body.product.qrType, undefined);
    await client.query("delete from products where id = any($1)", [[id, lookalike.body.product.id]]);
  });

  test("a plaque can't be saved without a delivery time, or with an unknown type", async () => {
    assert.match((await admin("products", "POST", { ...product, qrType: "weekly", deliveryNote: "" })).body.error, /need a delivery note/);
    assert.equal((await admin("products", "POST", { ...product, qrType: "other" })).status, 400);
  });

  test("the update adds no plaque products to the shop and leaves existing ones ordinary", async () => {
    const { rows } = await client.query<any>("select count(*)::int as n, count(*) filter (where qr_type = '')::int as ordinary, count(*) filter (where category = 'qr-code-plaques')::int as plaques from products");
    assert.deepEqual(rows[0], { n: 11, ordinary: 11, plaques: 0 });
  });
});

describe("previews", () => {
  const seed = async () => {
    const { id } = await makeCode();
    await client.query("update qr_codes set id = 'abcdefghjkmnpqrs' where id = $1", [id]);
  };

  test("copied codes and videos are replaced before anything is shown", async () => {
    await seed();
    await client.exec("set neon.branch_id = 'br-preview-copy-0002'");
    runAs(PREVIEW);
    const r = await admin("orders");
    const text = JSON.stringify(r.body);
    for (const secret of ["abcdefghjkmnpqrs", "Made Up", A]) assert.ok(!text.includes(secret), secret);
    const [code] = r.body.orders.find((o: any) => o.plaque).plaque.codes;
    assert.deepEqual([code.id, code.status, code.url, code.testedAt], ["testc0de00000001", "deactivated", null, null]);
    assert.match(code.id, QR_CODE);
  });

  test("where the clean-up hasn't run, personalised codes stay hidden and can't be used", async () => {
    await seed();
    const ref = `RM-QR-${made}`;
    for (const deploy of [BRANCH, PREVIEW]) { // the preview here reports no database ID, so it is refused
      runAs(deploy);
      const p = (await admin("orders")).body.orders.find((o: any) => o.ref === ref).plaque;
      assert.deepEqual(p.codes, []);
      assert.ok(p.codesHidden);
      assert.equal((await admin(`orders/${ref}/codes`, "POST", {})).status, 409);
      assert.equal((await admin("qr/publish", "POST", {})).status, 409);
    }
  });

  test("a preview never reads or changes the live site's codes", async () => {
    const { id } = await makeCode();
    await admin("qr/weekly", "PUT", weeklyBody());
    const liveBefore = JSON.stringify([...area(LIVE_FILES).keys()]);
    await client.exec("set neon.branch_id = 'br-preview-copy-0002'");
    runAs(PREVIEW);
    assert.equal((await scan(id)).status, 404);
    assert.equal((await scan("weekly")).status, 404);
    await admin("qr");
    assert.equal((await scan("weekly")).status, 302, "the preview fills its own storage from its own database");
    const own = (await makeCode(short(B))).id;
    assert.equal((await scan(own)).headers.get("location"), short(B));
    assert.ok(area(PREVIEW_FILES).has(`code/${own}`));
    assert.equal(JSON.stringify([...area(LIVE_FILES).keys()]), liveBefore);
    runAs(LIVE);
    assert.equal((await scan(own)).status, 404);
  });

  test("sample plaques can only be added on a cleaned private preview", async () => {
    assert.equal((await admin("qr/samples", "POST", {})).status, 409, "never on the live site");
    assert.equal((await admin("qr")).body.canAddSamples, false);
    runAs(BRANCH);
    assert.equal((await admin("qr/samples", "POST", {})).status, 409);
    await client.exec("set neon.branch_id = 'br-preview-copy-0002'");
    runAs(PREVIEW);
    assert.equal((await admin("qr/samples", "POST", {})).status, 201);
    const { rows } = await client.query<any>("select name, qr_type from products where qr_type <> '' order by sort_order");
    assert.deepEqual(rows.map((r) => r.qr_type), ["weekly", "personalised"]);
    assert.ok(rows.every((r) => r.name.startsWith("SAMPLE")));
  });

  test("a test order for two personalised plaques can only be made on a cleaned private preview", async () => {
    const count = async () => (await client.query<any>("select count(*)::int as n from orders")).rows[0].n;
    const before = await count();
    assert.equal((await admin("qr/test-order", "POST", {})).status, 409, "never on the live site");
    runAs(BRANCH);
    assert.equal((await admin("qr/test-order", "POST", {})).status, 409);
    await client.exec("set neon.branch_id = 'br-mute-tree-am8u4dkc'");
    runAs(PREVIEW);
    assert.equal((await admin("qr/test-order", "POST", {})).status, 409, "never on the live database");
    assert.equal(await count(), before);

    resetCleanupStateForTests();
    await client.exec("set neon.branch_id = 'br-preview-copy-0002'");
    const made = await admin("qr/test-order", "POST", {});
    assert.equal(made.status, 201);
    assert.equal(await count(), before + 1);
    const o = (await admin("orders")).body.orders.find((x: any) => x.ref === made.body.ref);
    assert.equal(o.payment, "paid");
    assert.equal(o.fulfilment, "awaiting_video");
    assert.equal(o.plaque.bought, 2);
    assert.ok(o.plaque.permissions);
    const { rows } = await client.query<any>("select recipient, test from order_emails where order_id = $1 and recipient <> ''", [made.body.ref]);
    assert.ok(rows.length && rows.every((r) => r.test && r.recipient === "rogersrestore43@outlook.com"), "emails only go to the test inbox");
  });

  test("the clean-up still never runs on the live database", async () => {
    await seed();
    await client.exec("set neon.branch_id = 'br-mute-tree-am8u4dkc'");
    runAs(PREVIEW);
    assert.equal(await runPreviewCleanup(), "branch-id-is-production");
    assert.equal((await client.query<any>("select youtube_id from qr_codes")).rows[0].youtube_id, A);
  });
});
