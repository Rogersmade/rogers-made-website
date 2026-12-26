// Personalised video plaques: the rules shared by checkout, the admin and the emails.
// Pure functions and wording only (no database or network), so they can be tested directly.
import type { OrderItem, VideoPermissions } from "../../db/schema.js";
import { londonDay, startOfLondonDay } from "./qr.js";

/* ---------- What the customer agrees to at checkout ---------- */

// The exact wording shown on checkout.html (a test checks that they match). The full text is
// saved with each order, so changing it here never changes what an earlier customer agreed to.
// Always give new wording a new version.
export const PERMISSION_VERSION = "2026-12-23b";
export const PERMISSION_WORDING = {
  own: "I own this video, or have permission to use it, including any music. Everyone featured in it has agreed to it being used for this plaque.",
  youtube: "I give Rogers Made permission to upload the video to YouTube as an unlisted video and make it available through my plaque's QR code. I understand that unlisted isn't private: anyone with the link or the plaque can watch it and share it.",
  children: "No children appear in the video. This means anyone under 18, including in the background.",
  marketing: "Rogers Made may also use my video to promote its work, for example on its website and social media. Everyone recognisable in the video has agreed to this. I can withdraw this permission at any time.",
  delivery: "I agree that my personalised plaque will be delivered within 30 days of Rogers Made approving my video and having all the required permissions, not within 30 days of my order. Anything else in this order is sent with it, so the same delivery period applies.",
};

// The record to save with the order, or null if any of the four required confirmations is
// missing or was given for different wording. Only a real `true` counts as agreement.
export function readPermissions(given: unknown, now = new Date()): VideoPermissions | null {
  const g = (given && typeof given === "object" ? given : {}) as Record<string, unknown>;
  if (g.version !== PERMISSION_VERSION || g.own !== true || g.youtube !== true || g.children !== true || g.delivery !== true) return null;
  return {
    version: PERMISSION_VERSION, agreedAt: now.toISOString(), wording: PERMISSION_WORDING,
    own: true, youtube: true, children: true, marketing: g.marketing === true, delivery: true,
  };
}

/* ---------- Which orders these rules apply to ---------- */

// Marked on the order's own items at checkout, so later product changes can't affect it
export const plaquesBought = (o: { items: Pick<OrderItem, "qty" | "video">[] }) =>
  (Array.isArray(o.items) ? o.items : []).reduce((n, i) => n + (i.video ? i.qty : 0), 0);
export const weeklyBought = (o: { items: Pick<OrderItem, "qty" | "weekly">[] }) =>
  (Array.isArray(o.items) ? o.items : []).reduce((n, i) => n + (i.weekly ? i.qty : 0), 0);

/* ---------- Order statuses ---------- */

// Kept in the order's existing fulfilment status. "qr_tested" is passed through: once every
// code has been tested, the order goes straight on to "ready".
export const PLAQUE_STAGES = [
  "awaiting_video", "video_received", "video_replacement", "permissions_confirmed",
  "qr_created", "qr_tested", "ready", "made", "dispatched",
] as const;

// "Undo last step", for a button pressed by mistake
export const UNDO: Record<string, string> = {
  video_received: "awaiting_video", video_replacement: "video_received", permissions_confirmed: "video_received",
  made: "ready", dispatched: "made",
};

// Stages in which QR codes are being prepared, and the stage that follows from the codes
export const PREPARING = ["permissions_confirmed", "qr_created", "qr_tested", "ready"];
export function stageFromCodes(bought: number, codes: { status: string; testedAt: Date | null }[]) {
  const kept = codes.filter((c) => c.status !== "deleted");
  if (kept.length < bought) return "permissions_confirmed";
  return kept.every((c) => c.status === "active" && c.testedAt) ? "ready" : "qr_created";
}

/* ---------- Why a video can't be used ---------- */

export const REJECT_REASONS: Record<string, string> = {
  too_long: "It's longer than 40 seconds.",
  children: "It shows someone under 18. I can't accept videos with children in them, including in the background.",
  unsuitable: "It isn't suitable for a plaque.",
  unusable: "It couldn't be used properly, for example because the file wouldn't play or the picture or sound wasn't clear enough.",
};

/* ---------- Production and delivery times ---------- */

// Production (making the plaque) and delivery are always described separately. The 7 working
// days end when the plaque is marked as made; delivery comes after that.
// The weekly plaque has no video to approve, so its 5 working days start when Stripe confirms
// the payment (orders.paid_at).

export const TURNAROUND_DAYS = 7;
export const WEEKLY_DAYS = 5;
// The latest an order can arrive, in calendar days: from payment for weekly plaques, and from
// video approval for a personalised plaque and everything ordered with it
export const DELIVERY_DAYS = 30;
// Short versions, used as the products' delivery notes (200 characters at most). The admin page
// suggests the same wording (assets/js/admin.js; a test checks that they match).
export const PERSONALISED_NOTE = "Up to 7 working days to make, starting once I've approved your video and have the required permissions. Delivery time is additional: normally 2–4 working days after dispatch by Royal Mail or Evri.";
export const WEEKLY_NOTE = "Up to 5 working days to make, starting when your order is successfully paid. Delivery time is additional: normally 2–4 working days after dispatch by Royal Mail or Evri.";
// Full versions, for the emails and the product page (assets/js/main.js)
export const PRODUCTION = "Your personalised plaque takes up to 7 working days to make, starting once I've approved your video and received the required permissions.";
export const WEEKLY_PRODUCTION = "Your weekly motivational plaque takes up to 5 working days to make, starting when your order is successfully paid.";
export const WORKING_DAYS = "Working days are Monday to Friday, not including bank holidays in England.";
export const SENT_TOGETHER = "Everything in this order is sent together, once your personalised video plaque is finished.";
export const DISPATCH = "Once your plaque is finished, it will be dispatched using Royal Mail or Evri. Delivery is additional to production time and normally takes 2–4 working days after dispatch.";
export const LATEST = "You'll receive it no later than 30 days after I approve your video and have all the required permissions. The 30 days start from video approval, not from the day you order.";
export const WEEKLY_LATEST = "You'll receive it no later than 30 days after your payment is successful.";

/* ---------- Changing the video ---------- */

// Before dispatch: how long the customer has to send the new video, then how long after the
// reminder before the order can go ahead with the last approved video
export const CHANGE_DAYS = 14;
export const REMINDER_DAYS = 7;
// After dispatch: the most a replacement can cost when YouTube or Rogers Made removed the video because of
// its content, the free change is gone and it's within the 24 months
export const CONTENT_CHARGE = "£5";
export const CHANGE_REASONS = ["customer", "content", "fault"] as const;

const DAY = 24 * 60 * 60 * 1000;
const dayOf = (y: number, m: number, d: number) => Date.UTC(y, m - 1, d) / DAY;
const weekday = (day: number) => (day + 3) % 7; // 0 = Monday (1 January 1970 was a Thursday)

function easterSunday(y: number) {
  const a = y % 19, b = Math.floor(y / 100), c = y % 100, d = Math.floor(b / 4), e = b % 4;
  const g = Math.floor((8 * b + 13) / 25), h = (19 * a + b - d - g + 15) % 30;
  const i = Math.floor(c / 4), k = c % 4, l = (32 + 2 * e + 2 * i - h - k) % 7;
  const m = Math.floor((a + 11 * h + 19 * l) / 433), month = Math.floor((h + l - 7 * m + 90) / 25);
  return dayOf(y, month, (h + l - 7 * m + 33 * month + 19) % 32);
}

// The usual bank holidays in England. A one-off extra one isn't known here, which only makes
// the date shown in the admin a day early, never late.
function bankHolidays(y: number) {
  const easter = easterSunday(y);
  const firstMonday = (m: number) => { const d = dayOf(y, m, 1); return d + ((7 - weekday(d)) % 7); };
  const lastMonday = (last: number) => last - weekday(last);
  const days = new Set([easter - 2, easter + 1, firstMonday(5), lastMonday(dayOf(y, 5, 31)), lastMonday(dayOf(y, 8, 31))]);
  // New Year's Day, Christmas Day and Boxing Day move to the next free weekday
  for (let d of [dayOf(y, 1, 1), dayOf(y, 12, 25), dayOf(y, 12, 26)]) {
    while (weekday(d) > 4 || days.has(d)) d++;
    days.add(d);
  }
  return days;
}

const isWorkingDay = (day: number) => weekday(day) < 5 && !bankHolidays(new Date(day * DAY).getUTCFullYear()).has(day);
const dateOf = (day: number) => new Date(day * DAY).toISOString().slice(0, 10);

// The last of `count` working days after the UK day of `from`, as "2027-01-05"
export function workingDaysAfter(from: Date, count = TURNAROUND_DAYS) {
  let day = londonDay(from.getTime());
  for (let left = count; left > 0;) if (isWorkingDay(++day)) left--;
  return dateOf(day);
}

// `count` calendar days after the UK day of `from`. Weekends and bank holidays count.
export const daysAfter = (from: Date, count: number) => dateOf(londonDay(from.getTime()) + count);

// The latest delivery date, and the last working day on or before it (parcels may not be
// delivered on the date itself if it's a weekend or bank holiday)
export function deliveryDue(from: Date, now = new Date()) {
  const latest = londonDay(from.getTime()) + DELIVERY_DAYS;
  let working = latest;
  while (!isWorkingDay(working)) working--;
  return { latest: dateOf(latest), workingDay: dateOf(working), passed: londonDay(now.getTime()) > latest };
}

// True once the whole UK day `count` days after `from` has ended
export const daysPassed = (from: Date | string, count: number, now = new Date()) =>
  londonDay(now.getTime()) > londonDay(new Date(from).getTime()) + count;

// The end of the UK day that is `years` after dispatch
function yearsAfter(dispatched: Date, years: number) {
  const d = new Date(londonDay(dispatched.getTime()) * DAY);
  d.setUTCFullYear(d.getUTCFullYear() + years);
  return new Date(startOfLondonDay(d.getTime() / DAY + 1) - 1);
}
// After dispatch, each plaque has one free change of video if asked for within 12 months. The
// one free change before dispatch is separate (orders.plaque_log).
export const freeReplacementUntil = (dispatched: Date) => yearsAfter(dispatched, 1);
// The video is available for at least 24 months from dispatch
export const availableUntil = (dispatched: Date) => yearsAfter(dispatched, 2);
