// The admin's side of the QR codes: the weekday videos (QR Codes tab) and the personalised
// video plaques (inside each order). Only ever called by admin-api.mts, after it has checked
// the login and the admin role.
//
// The database is the master record. After every change, what a scan needs is copied to
// file storage (active codes only) and the cached answer for that code is cleared, so
// scans never open the database and changes show straight away.
import { randomBytes } from "node:crypto";
import { purgeCache } from "@netlify/cache";
import { asc, eq, inArray, sql } from "drizzle-orm";
import { db } from "../../db/index.js";
import { orders, products, qrCodes, siteSettings, type PlaqueLog, type VideoChange } from "../../db/schema.js";
import { READ_ONLY_MESSAGE, qrStore, storageMode, writableStore } from "./file-storage.js";
import { isLiveSite } from "./deploy.js";
import { isGenuineDeployPreview, lastCleanupOutcome } from "./preview-cleanup.js";
import { queueVideoEmail, sendPaidOrderEmails, sendVideoEmail, type SendResult } from "./emails.js";
import {
  CHANGE_DAYS, CHANGE_REASONS, CONTENT_CHARGE, PERMISSION_VERSION, PERSONALISED_NOTE, PREPARING, REJECT_REASONS, REMINDER_DAYS, UNDO, WEEKLY_NOTE,
  availableUntil, daysAfter, daysPassed, deliveryDue, freeReplacementUntil, plaquesBought, readPermissions, stageFromCodes, workingDaysAfter,
} from "./plaques.js";
import {
  QR_BASE, QR_CODE, QR_TAG, WEEKLY, WEEKLY_KEY, WEEKLY_VIDEOS, codeKey, isVideo,
  newQrCode, parseYouTubeLink, qrTag, weekdayNow, weeklyReady, youTubeUrl, type Video, type WeeklySettings,
} from "./qr.js";
import { json } from "./shared.js";

type QrRow = typeof qrCodes.$inferSelect;
type OrderRow = typeof orders.$inferSelect;
type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
type Body = Record<string, unknown>;

const SETTINGS_KEY = "qr_weekly";
const PUBLISHED_MARK = "published"; // previews: this deploy's own storage has been filled
const str = (v: unknown, max: number) => String(v ?? "").trim().slice(0, max);
const DAYS = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday"];

const BAD_LINK = "That isn't a YouTube video link. Copy the link from YouTube, for example https://youtu.be/…";
const PUBLISH_FAILED = "Saved, but the live QR code couldn't be updated. It may still show the old video. Open the QR Codes tab and press “Publish again”.";
const READ_ONLY = READ_ONLY_MESSAGE.replace("Photos and the homepage video", "QR codes");

/* ---------- Who may see what ---------- */

// A preview's database starts as a copy of the live one. Until its private details are
// confirmed replaced (lib/preview-cleanup.ts), personalised codes are not shown or published.
const detailsAllowed = () => isLiveSite() || ["cleaned", "already-cleaned"].includes(lastCleanupOutcome() || "");
const NOT_CLEANED = "Personalised QR codes can't be used on this version of the site, because it may hold copies of real customers' details.";
// Sample plaques and test orders: only on a private preview whose own copy of the database has
// been cleaned, which also proves it isn't the live database
const canAddTestData = () => isGenuineDeployPreview((globalThis as any).Netlify?.context?.deploy) && detailsAllowed();

/* ---------- Weekday videos: reading ---------- */

export async function getWeekly(): Promise<WeeklySettings> {
  const [row] = await db.select().from(siteSettings).where(eq(siteSettings.key, SETTINGS_KEY));
  const list = Array.isArray((row?.value as any)?.videos) ? (row!.value as any).videos : [];
  return { videos: Array.from({ length: WEEKLY_VIDEOS }, (_, i) => (isVideo(list[i]) ? { id: list[i].id, format: list[i].format } : null)) };
}

function weeklyForAdmin(w: WeeklySettings) {
  const now = weeklyReady(w) ? weekdayNow() : null;
  return {
    address: QR_BASE + WEEKLY,
    videos: w.videos.map((v) => (v ? { url: youTubeUrl(v) } : null)),
    playing: now && { current: DAYS[now.current], next: DAYS[now.next], changesAt: new Date(now.changesAt).toISOString() },
  };
}

// A new preview deploy has empty storage of its own, so fill it from the preview's database
async function fillPreviewStorage() {
  if (detailsAllowed() && storageMode() === "isolated" && !(await qrStore().getMetadata(PUBLISHED_MARK).catch(() => null))) await publishEverything();
}

async function overview() {
  await fillPreviewStorage();
  return {
    live: isLiveSite(),
    canAddSamples: canAddTestData(),
    weekly: weeklyForAdmin(await getWeekly()),
  };
}

/* ---------- Publishing ---------- */

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

// Netlify allows two clears of the same tag every five seconds, so one retry covers quick
// repeated saves
async function clearCached(tag: string) {
  try { await purgeCache({ tags: [tag] }); } catch { await wait(3000); await purgeCache({ tags: [tag] }); }
}

async function publish(tag: string, key: string, value: object | null) {
  try {
    if (value) await qrStore().setJSON(key, value); else await qrStore().delete(key);
    await clearCached(tag);
    return true;
  } catch (err) {
    console.error(`qr: could not publish ${key === WEEKLY_KEY ? "the weekly code" : "a personalised code"}`, err);
    return false;
  }
}

const publishWeekly = (w: WeeklySettings) => publish(qrTag(WEEKLY), WEEKLY_KEY, weeklyReady(w) ? w : null);
const videoOf = (r: Pick<QrRow, "youtubeId" | "videoFormat">): Video | null => {
  const v = { id: r.youtubeId, format: r.videoFormat };
  return isVideo(v) ? v : null;
};
const publishCode = (r: QrRow) => publish(qrTag(r.id), codeKey(r.id), r.status === "active" ? videoOf(r) : null);

// Rebuilds every published copy from the database
async function publishEverything() {
  try {
    const store = qrStore();
    const weekly = await getWeekly();
    if (weeklyReady(weekly)) await store.setJSON(WEEKLY_KEY, weekly); else await store.delete(WEEKLY_KEY);
    const rows = await db.select().from(qrCodes);
    for (let i = 0; i < rows.length; i += 20) {
      await Promise.all(rows.slice(i, i + 20).map((r) => {
        const video = r.status === "active" ? videoOf(r) : null;
        return video ? store.setJSON(codeKey(r.id), video) : store.delete(codeKey(r.id));
      }));
    }
    await store.setJSON(PUBLISHED_MARK, { at: new Date().toISOString() });
    await clearCached(QR_TAG);
    return true;
  } catch (err) {
    console.error("qr: could not publish everything", err);
    return false;
  }
}

/* ---------- Checking a video with YouTube ---------- */

// Asked once, when a new link is saved. The shape tells a Short from an ordinary video. A
// video YouTube doesn't know is refused; anything else it won't confirm is only a warning,
// because it also refuses this lookup for good videos that have embedding switched off.
async function readVideo(url: unknown): Promise<{ video: Video; warning?: string } | { error: string }> {
  const video = parseYouTubeLink(url);
  if (!video) return { error: BAD_LINK };
  try {
    const res = await fetch(`https://www.youtube.com/oembed?format=json&url=${encodeURIComponent(`https://www.youtube.com/shorts/${video.id}`)}`, { signal: AbortSignal.timeout(5000) });
    if (res.ok) {
      const info: any = await res.json().catch(() => null);
      const w = Number(info?.width), h = Number(info?.height);
      if (w > 0 && h > 0) video.format = h >= w ? "shorts" : "video";
      return { video };
    }
    if (res.status === 404 || res.status === 400) return { error: "YouTube couldn't find this video. Check the link, and that the video has finished uploading." };
    if (res.status === 401 || res.status === 403) return { video, warning: "YouTube wouldn't confirm this video. It may be private (it must be Unlisted), or have embedding switched off, which is fine. Scan the code or use Test link to check." };
  } catch { /* YouTube unavailable: say so below */ }
  return { video, warning: "YouTube couldn't be reached to check this video. Scan the code or use Test link to check it." };
}

/* ---------- QR Codes tab ---------- */

export async function handleQr(path: string, method: string, req: Request): Promise<Response> {
  if (path === "qr" && method === "GET") return json(await overview());

  // Older versions of the live site share its database, so they can look but not change
  if (!writableStore("qr-codes")) return json({ error: READ_ONLY }, 409);
  if (path === "qr/weekly" && method === "PUT") return saveWeekly((await req.json().catch(() => ({}))) as Body);
  if (!detailsAllowed()) return json({ error: NOT_CLEANED }, 409);
  if (path === "qr/publish" && method === "POST") {
    return (await publishEverything()) ? json({ ok: true }) : json({ error: "The QR codes couldn't be published. Please try again in a moment." }, 502);
  }
  if (path === "qr/samples" && method === "POST") return addSamples();
  if (path === "qr/test-order" && method === "POST") return addTestOrder();
  return json({ error: "Not found" }, 404);
}

async function saveWeekly(body: Body) {
  const given = Array.isArray(body.videos) ? body.videos : [];
  const before = await getWeekly();
  const warnings: string[] = [];
  const videos: (Video | null)[] = [];
  for (let i = 0; i < WEEKLY_VIDEOS; i++) {
    const url = str(given[i], 500);
    if (!url) { videos.push(null); continue; }
    // Only ask YouTube about videos that changed
    const kept = before.videos[i];
    if (kept && parseYouTubeLink(url)?.id === kept.id) { videos.push(kept); continue; }
    const read = await readVideo(url);
    if ("error" in read) return json({ error: `${DAYS[i]}: ${read.error}` }, 400);
    if (read.warning) warnings.push(`${DAYS[i]}: ${read.warning}`);
    videos.push(read.video);
  }
  const value: WeeklySettings = { videos };
  if (JSON.stringify(value) === JSON.stringify(before)) return json({ weekly: weeklyForAdmin(value), warnings: [], published: true, unchanged: true });
  // Never let a half-finished save switch off every weekly plaque already sold
  if (weeklyReady(before) && !weeklyReady(value)) {
    return json({ error: "The weekly QR code is set up, so it always needs a video for every weekday. Replace a video instead of clearing it." }, 400);
  }
  await db.insert(siteSettings).values({ key: SETTINGS_KEY, value })
    .onConflictDoUpdate({ target: siteSettings.key, set: { value, updatedAt: new Date() } });
  const published = await publishWeekly(value);
  return json({ weekly: weeklyForAdmin(value), warnings: published ? warnings : [PUBLISH_FAILED, ...warnings], published });
}

/* ---------- Personalised plaques: what an order shows ---------- */

// Added to each order that has personalised plaques. One query for all of them, and none at
// all when there aren't any.
export async function plaquesForAdmin(rows: OrderRow[]) {
  const out = new Map<string, object>();
  const withPlaques = rows.filter((o) => plaquesBought(o) > 0);
  if (!withPlaques.length) return out;
  const allowed = detailsAllowed();
  await fillPreviewStorage();
  const codes = allowed
    ? await db.select().from(qrCodes).where(inArray(qrCodes.orderId, withPlaques.map((o) => o.id))).orderBy(asc(qrCodes.createdAt), asc(qrCodes.id))
    : [];
  for (const o of withPlaques) {
    const p = o.videoPermissions;
    out.set(o.id, {
      bought: plaquesBought(o),
      live: isLiveSite(),
      codesHidden: allowed ? null : NOT_CLEANED,
      permissions: p && { version: p.version, agreedAt: p.agreedAt, wording: p.wording, marketing: p.marketing, marketingWithdrawnAt: p.marketingWithdrawnAt || null },
      productionStartedAt: o.productionStartedAt,
      productionDue: o.productionStartedAt && workingDaysAfter(o.productionStartedAt),
      deliveryDue: o.productionStartedAt && deliveryDue(o.productionStartedAt),
      ...changesForAdmin(o),
      freeReplacementUntil: o.fulfilment === "dispatched" && o.fulfilmentUpdatedAt ? freeReplacementUntil(o.fulfilmentUpdatedAt) : null,
      availableUntil: o.fulfilment === "dispatched" && o.fulfilmentUpdatedAt ? availableUntil(o.fulfilmentUpdatedAt) : null,
      contentCharge: CONTENT_CHARGE,
      codes: codes.filter((c) => c.orderId === o.id).map((c) => {
        const video = videoOf(c);
        return { id: c.id, address: QR_BASE + c.id, status: c.status, url: video && youTubeUrl(video), checkedAt: c.checkedAt, testedAt: c.testedAt, replacementUsedAt: c.replacementUsedAt, changes: c.changes || [], createdAt: c.createdAt };
      }),
    });
  }
  return out;
}

// The original approval, the free change before dispatch, and a change still being waited for
function changesForAdmin(o: OrderRow) {
  const log = o.plaqueLog || {}, p = log.pending;
  return {
    firstApprovedAt: log.firstApprovedAt || o.productionStartedAt,
    lastApprovedAt: log.lastApprovedAt || o.productionStartedAt,
    changesUsed: log.changes || 0,
    missedDelivery: log.missed || null,
    pending: p ? {
      askedAt: p.at,
      sendBy: daysAfter(new Date(p.at), CHANGE_DAYS),
      canRemind: !p.remindedAt && daysPassed(p.at, CHANGE_DAYS),
      remindedAt: p.remindedAt || null,
      continueAfter: p.remindedAt ? daysAfter(new Date(p.remindedAt), REMINDER_DAYS) : null,
      canContinue: !!log.lastApprovedAt && !!p.remindedAt && daysPassed(p.remindedAt, REMINDER_DAYS),
    } : null,
  };
}

/* ---------- Personalised plaques: actions inside an order ---------- */

export type PlaqueResult = { error: string; status: number } | { warnings: string[]; published: boolean; email?: SendResult };
class Refusal extends Error { constructor(message: string, public status = 409) { super(message); } }

const TICK = "Please tick the box to confirm you've checked the video.";
const AGREE = "Please tick the box to confirm the customer has agreed to this change, including any price.";
const PAID_ONLY = "This can only be done for a paid order that hasn't been refunded.";

// Runs one change with the order locked, so two at once (e.g. a double click) can't both act
async function withOrder<T>(ref: string, change: (tx: Tx, order: OrderRow, codes: QrRow[]) => Promise<T>) {
  return db.transaction(async (tx) => {
    const [order] = await tx.select().from(orders).where(eq(orders.id, ref)).for("update");
    if (!order) throw new Refusal("Order not found.", 404);
    if (!plaquesBought(order)) throw new Refusal("This order has no personalised video plaque.");
    return change(tx, order, await tx.select().from(qrCodes).where(eq(qrCodes.orderId, ref)));
  });
}

const setStage = (tx: Tx, o: OrderRow, fulfilment: string, extra: Partial<OrderRow> = {}) =>
  tx.update(orders).set({ fulfilment, fulfilmentUpdatedAt: new Date(), ...extra }).where(eq(orders.id, o.id));

// While the codes are being prepared, the order's status follows them
async function followCodes(tx: Tx, o: OrderRow) {
  if (!PREPARING.includes(o.fulfilment) || !o.productionStartedAt) return;
  const stage = stageFromCodes(plaquesBought(o), await tx.select().from(qrCodes).where(eq(qrCodes.orderId, o.id)));
  if (stage !== o.fulfilment) await setStage(tx, o, stage);
}

// The log to save when the clock stops: notes a latest delivery date that has already passed,
// so starting the 30 days again never hides that the order was late
function stopClock(o: OrderRow): PlaqueLog {
  const started = o.productionStartedAt?.toISOString(), due = o.productionStartedAt && deliveryDue(o.productionStartedAt);
  const log: PlaqueLog = { ...(started ? { firstApprovedAt: started, lastApprovedAt: started } : {}), ...o.plaqueLog };
  return { ...log, ...(due && due.passed && !log.missed ? { missed: due.latest } : {}) };
}

// The log to save when a video is approved, keeping what "Undo" needs to put things back
function approvedLog(o: OrderRow, now: Date, approvedAt = now.toISOString()): PlaqueLog {
  const { before: _, ...log } = o.plaqueLog || {}, { pending: _p, ...rest } = log;
  return { ...rest, firstApprovedAt: log.firstApprovedAt || approvedAt, lastApprovedAt: approvedAt, before: { stage: o.fulfilment, log } };
}

export async function handlePlaque(ref: string, path: string, method: string, body: Body): Promise<PlaqueResult> {
  if (!writableStore("qr-codes")) return { error: READ_ONLY, status: 409 };
  if (!detailsAllowed()) return { error: NOT_CLEANED, status: 409 };
  try {
    if (path === "plaque" && method === "POST") return await orderAction(ref, body);
    if (path === "codes" && method === "POST") return await createCode(ref, body);
    const m = /^codes\/([0-9a-z]{16})$/.exec(path);
    if (m && QR_CODE.test(m[1]) && method === "PUT") return await replaceVideo(ref, m[1], body);
    if (m && QR_CODE.test(m[1]) && method === "POST") return await codeAction(ref, m[1], str(body.action, 20));
    return { error: "Not found", status: 404 };
  } catch (err) {
    if (err instanceof Refusal) return { error: err.message, status: err.status };
    throw err;
  }
}

async function orderAction(ref: string, body: Body): Promise<PlaqueResult> {
  const action = str(body.action, 30);
  let emailId: string | null | undefined;
  await withOrder(ref, async (tx, o) => {
    const now = new Date();
    if (action === "withdraw-marketing") {
      const p = o.videoPermissions;
      if (!p?.marketing || p.marketingWithdrawnAt) throw new Refusal("There's no marketing permission to withdraw.");
      await tx.update(orders).set({ videoPermissions: { ...p, marketingWithdrawnAt: now.toISOString() } }).where(eq(orders.id, ref));
      return;
    }
    if (o.status !== "paid") throw new Refusal(PAID_ONLY);
    const from = (...stages: string[]) => {
      if (!stages.includes(o.fulfilment)) throw new Refusal("This order has already moved on. Press Refresh to see where it's up to.");
    };
    if (action === "received") {
      from("awaiting_video", "video_replacement");
      await setStage(tx, o, "video_received");
    } else if (action === "approve") {
      // The seven working days and the 30 days for delivery start here: paid, video received,
      // video checked, and every required permission on record
      from("video_received");
      if (body.checked !== true) throw new Refusal(TICK, 400);
      if (!o.videoPermissions) throw new Refusal("This order has no record of the customer's permissions, so the video can't be approved.");
      await setStage(tx, o, "permissions_confirmed", { productionStartedAt: now, plaqueLog: approvedLog(o, now) });
      await followCodes(tx, { ...o, fulfilment: "permissions_confirmed", productionStartedAt: now });
    } else if (action === "reject") {
      from("video_received", ...PREPARING);
      const reason = str(body.reason, 20);
      if (!Object.hasOwn(REJECT_REASONS, reason)) throw new Refusal("Please choose why the video can't be used.", 400);
      // Never counted as the customer's change. If the video refused had been approved, there's
      // no approved video to fall back on. If a new one was being waited for, the customer gets
      // a fresh reminder before the order can go ahead without it.
      const { lastApprovedAt, pending, before: _, ...log } = stopClock(o);
      await setStage(tx, o, "video_replacement", { productionStartedAt: null, plaqueLog: {
        ...log, ...(lastApprovedAt && o.fulfilment === "video_received" ? { lastApprovedAt } : {}),
        ...(pending ? { pending: { at: pending.at, stage: pending.stage, startedAt: pending.startedAt, rejected: true as const } } : {}),
      } });
      await tx.update(qrCodes).set({ testedAt: null }).where(eq(qrCodes.orderId, ref));
      emailId = await queueVideoEmail(tx, ref, { reason, note: str(body.note, 500) });
    } else if (action === "change") {
      // The customer asked for a different video before dispatch: one is free for each plaque,
      // and any more must have been agreed with them first. It goes through the same approval:
      // the clock stops, and starts again when the new one is approved. No email: they know.
      from("video_received", ...PREPARING, "made");
      const { before: _, ...log } = stopClock(o), used = log.changes || 0;
      if (log.pending) throw new Refusal("A change is already in progress for this order.");
      if (used >= plaquesBought(o) && body.agreed !== true) throw new Refusal(AGREE, 400);
      await setStage(tx, o, "video_replacement", { productionStartedAt: null, plaqueLog: {
        ...log, changes: used + 1, pending: { at: now.toISOString(), stage: o.fulfilment, ...(o.productionStartedAt ? { startedAt: o.productionStartedAt.toISOString() } : {}) },
      } });
      await tx.update(qrCodes).set({ testedAt: null }).where(eq(qrCodes.orderId, ref));
    } else if (action === "remind") {
      // Pressed by the owner once the 14 days are up. The customer then has 7 more days.
      from("video_replacement");
      const log = o.plaqueLog, p = log?.pending;
      if (!p) throw new Refusal("There's no change of video to send a reminder about.");
      if (p.remindedAt) throw new Refusal("The reminder has already been sent.");
      if (!daysPassed(p.at, CHANGE_DAYS, now)) throw new Refusal(`The customer has until the end of ${daysAfter(new Date(p.at), CHANGE_DAYS)} to send the new video.`);
      await tx.update(orders).set({ plaqueLog: { ...log, pending: { ...p, remindedAt: now.toISOString() } } }).where(eq(orders.id, ref));
      emailId = await queueVideoEmail(tx, ref, { reason: "reminder", note: "", sendBy: daysAfter(now, REMINDER_DAYS), canContinue: !!log?.lastApprovedAt });
    } else if (action === "continue") {
      // The new video never came: go ahead with the last approved one. The clock starts again
      // today, because it stopped while waiting for the customer.
      from("video_replacement");
      const log = o.plaqueLog, p = log?.pending;
      if (!p) throw new Refusal("There's no change of video to give up waiting for.");
      if (!log?.lastApprovedAt) throw new Refusal("No earlier video has been approved for this order.");
      if (!p.remindedAt || !daysPassed(p.remindedAt, REMINDER_DAYS, now)) throw new Refusal(`Send the reminder first, then give the customer ${REMINDER_DAYS} more days.`);
      if (!o.videoPermissions || body.checked !== true) throw new Refusal("Please tick the box to confirm you still have permission to use the last approved video.", 400);
      await setStage(tx, o, "permissions_confirmed", { productionStartedAt: now, plaqueLog: approvedLog(o, now, log.lastApprovedAt) });
      await followCodes(tx, { ...o, fulfilment: "permissions_confirmed", productionStartedAt: now });
    } else if (action === "made") {
      from("ready");
      await setStage(tx, o, "made");
    } else if (action === "undo") {
      const back = UNDO[o.fulfilment], log = o.plaqueLog || {}, p = log.pending;
      if (!back) throw new Refusal("There's no step to undo.");
      if (o.fulfilment === "permissions_confirmed") {
        // The approval (or going ahead with the last approved video) was a mistake
        await setStage(tx, o, log.before?.stage || back, { productionStartedAt: null, plaqueLog: log.before?.log || {} });
      } else if (o.fulfilment === "video_replacement" && p && !p.rejected) {
        // The customer's change was recorded by mistake: put back the count and the original clock
        const { pending: _, ...rest } = log, startedAt = p.startedAt ? new Date(p.startedAt) : null;
        await setStage(tx, o, startedAt ? "permissions_confirmed" : "video_received", { productionStartedAt: startedAt, plaqueLog: { ...rest, changes: (log.changes || 1) - 1 } });
        if (startedAt) await followCodes(tx, { ...o, fulfilment: "permissions_confirmed", productionStartedAt: startedAt });
      } else if (o.fulfilment === "video_received" && p) {
        await setStage(tx, o, "video_replacement"); // still waiting for the changed video
      } else {
        const { rejected: _, ...waiting } = p || {} as NonNullable<typeof p>;
        await setStage(tx, o, back, back === "video_received" ? { productionStartedAt: null, ...(p ? { plaqueLog: { ...log, pending: waiting } } : {}) } : {});
      }
    } else throw new Refusal("Not found", 404);
  });
  return { warnings: [], published: true, ...(emailId === undefined ? {} : { email: emailId ? await sendVideoEmail(ref, emailId) : "skipped" }) };
}

async function createCode(ref: string, body: Body): Promise<PlaqueResult> {
  if (body.checked !== true) return { error: TICK, status: 400 };
  const read = await readVideo(body.url);
  if ("error" in read) return { error: read.error, status: 400 };
  const row = await withOrder(ref, async (tx, o, codes) => {
    if (o.status !== "paid") throw new Refusal("QR codes can only be created for a paid order that hasn't been refunded.");
    const bought = plaquesBought(o);
    if (codes.length >= bought) throw new Refusal(bought === 1 ? "This order has one plaque, and it already has its QR code." : `This order has ${bought} plaques, and they all have QR codes already.`);
    if (!PREPARING.includes(o.fulfilment) || !o.productionStartedAt) throw new Refusal("Approve the video first, then create the QR code.");
    const [made] = await tx.insert(qrCodes).values({ id: newQrCode(), orderId: ref, youtubeId: read.video.id, videoFormat: read.video.format, checkedAt: new Date() }).returning();
    await followCodes(tx, o);
    return made;
  });
  return publishResult(row, read.warning);
}

const findCode = (codes: QrRow[], id: string) => {
  const row = codes.find((c) => c.id === id);
  if (!row) throw new Refusal("QR code not found on this order.", 404);
  return row;
};

async function replaceVideo(ref: string, id: string, body: Body): Promise<PlaqueResult> {
  const link = parseYouTubeLink(body.url);
  if (!link) return { error: BAD_LINK, status: 400 };
  const [current] = await db.select().from(qrCodes).where(eq(qrCodes.id, id));
  if (current?.orderId === ref && current.youtubeId === link.id) return { error: "That's the video this code already opens.", status: 400 };
  if (body.checked !== true) return { error: TICK, status: 400 };
  const read = await readVideo(body.url);
  if ("error" in read) return { error: read.error, status: 400 };
  const row = await withOrder(ref, async (tx, o, codes) => {
    if (o.status !== "paid") throw new Refusal(PAID_ONLY);
    const code = findCode(codes, id);
    // After dispatch, the reason is recorded. Only a change that isn't fixing a fault uses this
    // plaque's one free change, and only while it's still available (12 months). Once it isn't,
    // the customer must have agreed to the change, and any price, first.
    let uses = false, change: VideoChange | null = null;
    if (o.fulfilment === "dispatched") {
      const reason = CHANGE_REASONS.find((r) => r === body.reason);
      if (!reason) throw new Refusal("Please choose why the video is being changed.", 400);
      uses = reason !== "fault" && !code.replacementUsedAt && !!o.fulfilmentUpdatedAt && freeReplacementUntil(o.fulfilmentUpdatedAt) > new Date();
      if (reason !== "fault" && !uses && body.agreed !== true) throw new Refusal(AGREE, 400);
      change = { at: new Date().toISOString(), reason, ...(uses ? { usedFree: true as const } : {}) };
    }
    const [saved] = await tx.update(qrCodes).set({
      youtubeId: read.video.id, videoFormat: read.video.format, checkedAt: new Date(), testedAt: null, updatedAt: new Date(),
      ...(uses ? { replacementUsedAt: new Date() } : {}),
      ...(change ? { changes: [...(code.changes || []), change].slice(-50) } : {}),
    }).where(eq(qrCodes.id, id)).returning();
    await followCodes(tx, o);
    return saved;
  });
  return publishResult(row, read.warning);
}

async function codeAction(ref: string, id: string, action: string): Promise<PlaqueResult> {
  const row = await withOrder(ref, async (tx, o, codes) => {
    const code = findCode(codes, id);
    const now = new Date();
    let set: Partial<QrRow>;
    if (action === "tested") {
      if (o.status !== "paid") throw new Refusal(PAID_ONLY);
      if (code.status !== "active") throw new Refusal("Switch the QR code back on before testing it.");
      set = { testedAt: now };
    } else if (action === "deactivate") set = { status: "deactivated" };
    else if (action === "reactivate") {
      if (o.status !== "paid") throw new Refusal(PAID_ONLY);
      if (!videoOf(code)) throw new Refusal("This QR code has no video. Add one first.");
      set = { status: "active" };
    } else if (action === "delete") {
      // Always switched off first, so nobody can still be watching through a deleted code.
      // Everything about the customer goes. Only the random code stays, marked as retired,
      // so it can never be given to anyone else.
      if (code.status !== "deactivated") throw new Refusal("Deactivate the QR code first, then delete it.");
      set = { status: "deleted", orderId: null, youtubeId: "", videoFormat: "video", checkedAt: null, testedAt: null, replacementUsedAt: null, changes: null };
    } else throw new Refusal("Not found", 404);
    const [saved] = await tx.update(qrCodes).set({ ...set, updatedAt: now }).where(eq(qrCodes.id, id)).returning();
    await followCodes(tx, o);
    return saved;
  });
  if (action === "tested") return { warnings: [], published: true }; // nothing a scan uses has changed
  return publishResult(row);
}

async function publishResult(row: QrRow, warning?: string): Promise<PlaqueResult> {
  const published = await publishCode(row);
  return { warnings: [published ? "" : PUBLISH_FAILED, warning || ""].filter(Boolean), published };
}

/* ---------- Sample plaques (deploy previews only) ---------- */

// Two example products so the listings can be inspected before the real ones exist. Only
// possible on a deploy preview whose own database copy has been confirmed as separate from
// the live one, so they can never appear in the live shop.
async function addSamples() {
  if (!canAddTestData()) return json({ error: "Samples can only be added on a private preview." }, 409);
  const [{ max }] = await db.select({ max: sql<number>`coalesce(max(${products.sortOrder}), 0)` }).from(products);
  const shared = {
    category: "qr-code-plaques", pricePence: 100, deliveryPence: 100, stock: 5, badge: "SAMPLE",
    images: ["/assets/images/products/personalised-oak-house-sign-1.jpg"],
    details: [["Size", "SAMPLE: to be confirmed"]] as [string, string][],
  };
  await db.insert(products).values([
    { ...shared, id: "sample-weekly-motivational-qr-plaque", name: "SAMPLE – Weekly Motivational QR Plaque", qrType: "weekly", sortOrder: Number(max) + 10,
      deliveryNote: WEEKLY_NOTE,
      summary: "An oak plaque with a QR code that opens a different motivational video each weekday.",
      description: ["SAMPLE LISTING for checking the page. The price, photo and size are placeholders."] },
    { ...shared, id: "sample-personalised-video-qr-plaque", name: "SAMPLE – Personalised Video QR Plaque", qrType: "personalised", sortOrder: Number(max) + 20,
      deliveryNote: PERSONALISED_NOTE,
      personalisation: "The wording you'd like on your plaque, and the occasion if there is one.",
      summary: "An oak plaque with its own QR code that opens your personal video message.",
      description: ["SAMPLE LISTING for checking the page. The price, photo and size are placeholders."] },
  ]).onConflictDoNothing();
  await purgeCache({ tags: ["shop"] }).catch((err) => console.error("cache purge failed", err));
  return json({ ok: true }, 201);
}

// A made-up paid order for two personalised plaques, so the order steps can be tried without
// going through checkout. Its confirmation goes to the test inbox like every preview email,
// and marks the order as this preview's own, so its later emails are sent there too.
async function addTestOrder() {
  if (!canAddTestData()) return json({ error: "Test orders can only be added on a private preview." }, 409);
  const ref = "RM-TEST-" + randomBytes(3).toString("hex").toUpperCase();
  await db.insert(orders).values({
    id: ref, status: "paid", paidAt: new Date(), fulfilment: "awaiting_video",
    items: [{ id: "sample-personalised-video-qr-plaque", name: "SAMPLE – Personalised Video QR Plaque", qty: 2, unitPence: 100, video: true }],
    subtotalPence: 200, deliveryPence: 100, totalPence: 300,
    customerName: "Test Customer", email: "test.customer@example.invalid",
    address: { line1: "1 Test Street", line2: "", town: "Testville", county: "", postcode: "ZZ99 9ZZ", country: "United Kingdom" },
    videoPermissions: readPermissions({ version: PERMISSION_VERSION, own: true, youtube: true, children: true, delivery: true, marketing: false }),
  });
  await sendPaidOrderEmails(ref);
  return json({ ref }, 201);
}
