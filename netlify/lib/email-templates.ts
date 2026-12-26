// Rogers Made order emails: who receives them and what they say.
// Pure functions only (no database or network), so they can be tested directly.
import { DISPATCH, LATEST, PRODUCTION, REJECT_REASONS, SENT_TOGETHER, WEEKLY_LATEST, WEEKLY_PRODUCTION, WORKING_DAYS, deliveryDue, plaquesBought, weeklyBought } from "./plaques.js";

export type EmailKind = "confirmation" | "owner_copy" | "dispatch" | "refund" | "refund_owner" | "video_replacement";

// Private emails for Rogers Made only (customer contact details, Stripe references).
// On every site these may only ever go to OWNER_EMAIL.
export const OWNER_KINDS: readonly EmailKind[] = ["owner_copy", "refund_owner"];
export const isOwnerKind = (kind: string) => (OWNER_KINDS as readonly string[]).includes(kind);

export type EmailOrder = {
  id: string;
  customerName: string;
  email: string;
  phone: string;
  address: Record<string, string>;
  notes: string;
  items: { name: string; qty: number; unitPence: number; note?: string; video?: true; weekly?: true }[];
  subtotalPence: number;
  deliveryPence: number;
  totalPence: number;
  paidAt: Date | null;
  stockConflict: boolean;
  trackingCarrier: string;
  trackingNumber: string;
  trackingUrl: string;
  paymentIntentId?: string | null; // Stripe PaymentIntent (pi_...), shown in the owner copy only
  livemode?: boolean; // whether that payment was a live (not test) Stripe payment
};

// The amount Stripe confirmed for the payment, for comparing with the order total.
// null/undefined pence means it couldn't be checked.
export type StripeAmount = { pence: number | null; currency?: string | null } | null | undefined;

export type Email = { subject: string; html: string; text: string };

/* ---------- Recipients ---------- */

// Every email from a deploy preview, branch deploy, unpublished deploy or local
// development goes here instead, whatever address is on the order. Deliberately a
// constant, not a setting, so no environment variable can point test emails elsewhere.
export const TEST_RECIPIENT = "rogersrestore43@outlook.com";

// Receives the private owner copy of every paid order and is the reply-to address on
// every email. Fixed in code: no setting or environment variable can change it.
export const OWNER_EMAIL = "rogersrestore43@outlook.com";

export type DeployInfo = { context?: string; published?: boolean } | null | undefined;

// Only the published production deploy (the live site) may email real customers.
// Anything else, including an unknown or missing deploy context, is test mode.
export const isLiveDeploy = (deploy: DeployInfo) => deploy?.context === "production" && deploy?.published === true;

// Returns where this email actually goes (or null if it can't be sent).
// Test mode: always TEST_RECIPIENT. Live: the customer, or the owner for their copy.
// `wasTest` is true when this email was first attempted in test mode; such an email
// is never later "upgraded" and re-sent to the customer.
export function recipientFor(kind: EmailKind, live: boolean, customerEmail: string, wasTest = false) {
  if (!live) return { to: TEST_RECIPIENT, test: true };
  if (wasTest) return null;
  if (isOwnerKind(kind)) return { to: OWNER_EMAIL, test: false };
  const to = customerEmail.trim();
  return to ? { to, test: false } : null;
}

// The owner copy and the owner refund notification contain the customer's full contact
// details and payment reference, so on every site they may only ever go to OWNER_EMAIL.
// Checked right before sending.
export function assertOwnerCopyRecipient(to: string[]) {
  if (to.length !== 1 || to[0].trim().toLowerCase() !== OWNER_EMAIL) throw new Error("Blocked: owner copy addressed to someone other than the Rogers Made inbox");
}

// Last line of defence, checked right before every call to Resend: in test mode the
// only address an email may go to is TEST_RECIPIENT, and its subject must say [TEST].
export function assertSendAllowed(live: boolean, to: string[], subject: string) {
  if (live) return;
  if (to.length !== 1 || to[0].trim().toLowerCase() !== TEST_RECIPIENT) throw new Error("Blocked: test-mode email to an address other than the test inbox");
  if (!subject.startsWith("[TEST] ")) throw new Error("Blocked: test-mode email without [TEST] in the subject");
}

/* ---------- Links ---------- */

// Every link in every email uses the public Rogers Made domain, never the address of
// whichever deploy is sending (netlify.app, deploy previews, localhost). Keeps links
// consistent with the sending domain, which Resend checks.
export const EMAIL_SITE_URL = "https://rogersmade.co.uk";

// The website's own logo (assets/images/brand/rogers-made-logo-640.webp, transparent
// round badge), delivered by Netlify Image CDN as a 320px PNG because several email
// clients, including Outlook, can't show WebP. Shown at 160px, so it's sharp on
// high-resolution screens.
export const EMAIL_LOGO_URL = `${EMAIL_SITE_URL}/.netlify/images?url=/assets/images/brand/rogers-made-logo-640.webp&w=320&fm=png`;

/* ---------- Helpers ---------- */

const C = { bg: "#11110f", card: "#1b1a17", line: "#33302a", text: "#f5f1e9", soft: "#c5c0b8", muted: "#aaa39a", gold: "#c49a6c" };
const FONT = "Arial, Helvetica, sans-serif";

export const esc = (s: unknown) =>
  String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
export const pounds = (pence: number) => "£" + (pence / 100).toFixed(2);
const firstName = (name: string) => name.trim().split(/\s+/)[0] || "there";
const addressLines = (a: Record<string, string>) =>
  [a?.line1, a?.line2, a?.town, a?.county, a?.postcode, a?.country].filter((s) => s && String(s).trim()) as string[];
const dateUK = (d: Date | null) =>
  (d || new Date()).toLocaleString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "Europe/London" });
// A plain date such as "2027-01-05"
const dayUK = (day: string) =>
  new Date(`${day}T12:00:00Z`).toLocaleDateString("en-GB", { weekday: "long", day: "numeric", month: "long", year: "numeric", timeZone: "Europe/London" });
// Only plain web links are used as tracking links
export const safeUrl = (u: string) => (/^https?:\/\/[^\s"'<>]+$/i.test(u.trim()) ? u.trim() : "");

const h2 = (t: string) =>
  `<h2 style="margin:28px 0 10px;font:700 11px/1.4 ${FONT};letter-spacing:.16em;text-transform:uppercase;color:${C.gold}">${esc(t)}</h2>`;
const p = (html: string, style = "") =>
  `<p style="margin:0 0 12px;font:15px/1.6 ${FONT};color:${C.soft};${style}">${html}</p>`;

function itemsTable(o: EmailOrder) {
  const rows = o.items.map((i) => `<tr>
<td style="padding:12px 0;border-bottom:1px solid ${C.line};font:15px/1.5 ${FONT};color:${C.text}"><strong>${esc(i.name)}</strong> &times; ${i.qty}${
    i.note ? `<div style="margin-top:6px;padding:6px 10px;border-left:2px solid ${C.gold};font:13px/1.5 ${FONT};color:${C.soft};white-space:pre-wrap">Personalisation: ${esc(i.note)}</div>` : ""
  }</td>
<td align="right" style="padding:12px 0 12px 12px;border-bottom:1px solid ${C.line};font:15px/1.5 ${FONT};color:${C.text};white-space:nowrap;vertical-align:top">${pounds(i.unitPence * i.qty)}</td></tr>`).join("");
  const line = (label: string, value: string, strong = false) =>
    `<tr><td style="padding:6px 0;font:${strong ? "700 16px" : "14px"}/1.5 ${FONT};color:${strong ? C.text : C.soft}">${label}</td><td align="right" style="padding:6px 0;font:${strong ? "700 16px" : "14px"}/1.5 ${FONT};color:${strong ? C.gold : C.soft}">${value}</td></tr>`;
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse">${rows}
${line("Subtotal", pounds(o.subtotalPence))}${line("Delivery", o.deliveryPence ? pounds(o.deliveryPence) : "Free")}${line("Total paid", pounds(o.totalPence), true)}</table>`;
}

function itemsText(o: EmailOrder) {
  return o.items.map((i) => `- ${i.name} x ${i.qty}: ${pounds(i.unitPence * i.qty)}${i.note ? `\n  Personalisation: ${i.note}` : ""}`).join("\n");
}

// Shared branded layout: dark workshop background, oak/gold accents, plain web fonts.
function layout(opts: { preheader: string; title: string; body: string; banner?: string }) {
  const site = esc(EMAIL_SITE_URL);
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="dark light"><title>${esc(opts.title)}</title></head>
<body style="margin:0;padding:0;background:${C.bg}">
<div style="display:none;max-height:0;overflow:hidden;opacity:0">${esc(opts.preheader)}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:${C.bg}"><tr><td align="center" style="padding:32px 16px">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:600px">
${opts.banner ? `<tr><td style="padding:12px 16px;margin-bottom:16px;background:#3a2e1c;border:1px solid ${C.gold};font:700 13px/1.5 ${FONT};color:${C.text}">${opts.banner}</td></tr><tr><td style="height:16px"></td></tr>` : ""}
<tr><td align="center" style="padding:8px 0 24px">
<a href="${site}/" style="display:inline-block;text-decoration:none;color:${C.gold}"><img src="${esc(EMAIL_LOGO_URL)}" width="160" height="157" alt="Rogers Made" style="display:block;width:160px;max-width:100%;height:auto;margin:0 auto;border:0;outline:none;text-decoration:none;font:700 22px/1.2 ${FONT};letter-spacing:.32em;color:${C.gold}"></a>
<div style="margin-top:12px;font:italic 14px/1.4 Georgia, 'Times New Roman', serif;color:${C.muted}">Made from wood. Made with purpose.</div>
</td></tr>
<tr><td style="background:${C.card};border:1px solid ${C.line};border-top:3px solid ${C.gold};padding:32px 28px">
<h1 style="margin:0 0 16px;font:700 24px/1.3 ${FONT};color:${C.text}">${esc(opts.title)}</h1>
${opts.body}
</td></tr>
<tr><td align="center" style="padding:24px 8px;font:12px/1.6 ${FONT};color:${C.muted}">
Handmade in my workshop, United Kingdom<br><a href="${site}/shop" style="color:${C.gold};text-decoration:none">Visit the shop</a>
</td></tr></table></td></tr></table></body></html>`;
}

const testBanner = (to: string, name?: string) =>
  `TEST EMAIL from a preview or development site. It was sent only to ${esc(TEST_RECIPIENT)}.<br>Intended recipient on the live site: ${name ? `${esc(name)} &lt;${esc(to)}&gt;` : esc(to)}`;
const testText = (to: string, name?: string) =>
  `*** TEST EMAIL from a preview or development site. It was sent only to ${TEST_RECIPIENT}. ***\n*** Intended recipient on the live site: ${name ? `${name} <${to}>` : to} ***\n\n`;

/* ---------- Sample order for "Send test email" (made up, never stored) ---------- */

export function sampleOrder(): EmailOrder {
  return {
    id: "RM-SAMPLE-TEST",
    customerName: "Sample Customer",
    email: "sample.customer@example.com",
    phone: "",
    address: { line1: "1 Example Lane", line2: "", town: "Exampletown", county: "", postcode: "AB1 2CD", country: "United Kingdom" },
    notes: "This is a sample order made up for testing. It is not a real order.",
    items: [
      { name: "Personalised Oak Keyring", qty: 1, unitPence: 1250, note: "Sample engraving" },
      { name: "Oak Tealight Holder", qty: 2, unitPence: 1800 },
    ],
    subtotalPence: 4850,
    deliveryPence: 495,
    totalPence: 5345,
    paidAt: new Date(),
    stockConflict: false,
    trackingCarrier: "",
    trackingNumber: "",
    trackingUrl: "",
  };
}

// Same made-up order, as dispatched with sample tracking details (no tracking link,
// so the email never points to a real carrier page for a parcel that doesn't exist)
export function sampleDispatchOrder(): EmailOrder {
  return { ...sampleOrder(), trackingCarrier: "Royal Mail", trackingNumber: "SAMPLE123456789GB", trackingUrl: "" };
}

/* ---------- Stripe payment details (owner copy only) ---------- */

const PI = /^pi_[A-Za-z0-9]{6,}$/;

// Link to the payment in the Stripe dashboard (test-mode payments live under /test/)
export function stripePaymentUrl(pi: string | null | undefined, livemode = false) {
  return pi && PI.test(pi) ? `https://dashboard.stripe.com/${livemode ? "" : "test/"}payments/${pi}` : "";
}

// "match" | "mismatch" | "unknown"
export function amountCheck(o: EmailOrder, stripe: StripeAmount) {
  if (!stripe || typeof stripe.pence !== "number" || !Number.isFinite(stripe.pence)) return "unknown";
  const currencyOk = !stripe.currency || stripe.currency.toLowerCase() === "gbp";
  return stripe.pence === o.totalPence && currencyOk ? "match" : "mismatch";
}

const stripeAmountLabel = (stripe: StripeAmount) =>
  stripe && typeof stripe.pence === "number"
    ? (stripe.currency && stripe.currency.toLowerCase() !== "gbp" ? `${(stripe.pence / 100).toFixed(2)} ${stripe.currency.toUpperCase()}` : pounds(stripe.pence))
    : "";

function ownerPaymentHtml(o: EmailOrder, stripe: StripeAmount) {
  const pi = (o.paymentIntentId || "").trim();
  const url = stripePaymentUrl(pi, !!o.livemode);
  const check = amountCheck(o, stripe);
  const amountLine = check === "unknown"
    ? `Stripe amount: <strong style="color:${C.text}">not checked automatically</strong>. Please confirm it in Stripe.`
    : `Stripe confirmed: <strong style="color:${C.text}">${esc(stripeAmountLabel(stripe))}</strong> ${check === "match" ? "(matches the order total)" : `<strong style="color:#d8735f">(order total is ${pounds(o.totalPence)})</strong>`}`;
  return h2("Stripe payment") +
    p(`Payment ID: <strong style="color:${C.gold};font-family:'Courier New',monospace">${pi ? esc(pi) : "not recorded"}</strong><br>${amountLine}` +
      (url ? `<br><a href="${esc(url)}" style="color:${C.gold}">View this payment in Stripe</a>` : pi ? "" : `<br>Search Stripe for order reference ${esc(o.id)}.`));
}

function ownerPaymentText(o: EmailOrder, stripe: StripeAmount) {
  const pi = (o.paymentIntentId || "").trim();
  const url = stripePaymentUrl(pi, !!o.livemode);
  const check = amountCheck(o, stripe);
  return [
    `Stripe payment ID: ${pi || `not recorded (search Stripe for order reference ${o.id})`}`,
    check === "unknown" ? "Stripe amount: not checked automatically. Please confirm it in Stripe." :
      `Stripe confirmed: ${stripeAmountLabel(stripe)}${check === "match" ? " (matches the order total)" : ` (order total is ${pounds(o.totalPence)})`}`,
    url ? `View in Stripe: ${url}` : "",
  ].filter(Boolean).join("\n");
}

const mismatchWarning = (o: EmailOrder, stripe: StripeAmount) =>
  `<strong>Payment amount mismatch:</strong> Stripe confirmed ${esc(stripeAmountLabel(stripe))}, but the order total is ${pounds(o.totalPence)}. Check this payment in Stripe before making or dispatching the order.`;

/* ---------- Personalised video QR plaques: how to send the video ---------- */

// The same WhatsApp number as the product pages (assets/js/main.js)
export const WHATSAPP_NUMBER = "447448875673";
export const videoWhatsAppUrl = (ref: string) =>
  `https://wa.me/${WHATSAPP_NUMBER}?text=` + encodeURIComponent(
    `Hi Rogers Made, here is the video for my Personalised Video QR Plaque.\nMy order reference is: ${ref}`);

const VIDEO_RULES = [
  "It can be up to 40 seconds long.",
  "No children (anyone under 18) can appear in it, including in the background.",
  "Everyone in it must have agreed to it being used.",
];
const ATTACH = "Your order reference is already in the message. Attach your video before you press send.";
const UNLISTED = "I'll upload your video to YouTube as an unlisted video. Unlisted isn't private: it won't normally appear in searches, but anyone with the link or the plaque can watch it and share it.";
const videoSteps = (o: EmailOrder) => [
  plaquesBought(o) > 1 ? `Send me ${plaquesBought(o)} videos on WhatsApp within 14 days of your order, one for each plaque.` : "Send me your video on WhatsApp within 14 days of your order.",
  "I'll check it within 2 working days and message you to say whether it's approved.",
  `${PRODUCTION} ${DISPATCH}`,
  LATEST + (o.items.some((i) => !i.video) ? ` ${SENT_TOGETHER} The same latest delivery date applies to all of it.` : ""),
];

const list = (tag: "ol" | "ul", items: string[]) =>
  `<${tag} style="margin:0 0 14px;padding-left:20px;font:15px/1.6 ${FONT};color:${C.soft}">${items.map((s) => `<li style="margin-bottom:6px">${esc(s)}</li>`).join("")}</${tag}>`;
const whatsAppButton = (o: EmailOrder) =>
  `<table role="presentation" cellpadding="0" cellspacing="0" style="margin:8px 0 12px"><tr><td style="background:${C.gold};border-radius:3px"><a href="${esc(videoWhatsAppUrl(o.id))}" style="display:inline-block;padding:12px 22px;font:700 15px/1 ${FONT};color:#15130f;text-decoration:none">Send my video on WhatsApp</a></td></tr></table>` +
  p(ATTACH);
const videoLinks = p(`More about videos: <a href="${esc(EMAIL_SITE_URL)}/terms#video-plaques" style="color:${C.gold}">Terms of Sale</a> and <a href="${esc(EMAIL_SITE_URL)}/privacy#video-plaques" style="color:${C.gold}">Privacy Policy</a>.`);

const videoHtml = (o: EmailOrder) =>
  h2("Next step: send me your video") + list("ol", videoSteps(o)) + p("Your video:") + list("ul", VIDEO_RULES) + whatsAppButton(o) + p(UNLISTED) + videoLinks;
const videoText = (o: EmailOrder) =>
  `NEXT STEP: SEND ME YOUR VIDEO\n${videoSteps(o).map((s, i) => `${i + 1}. ${s}`).join("\n")}\n\nYour video:\n${VIDEO_RULES.map((r) => `- ${r}`).join("\n")}\n\nSend my video on WhatsApp: ${videoWhatsAppUrl(o.id)}\n${ATTACH}\n\n${UNLISTED}`;

// The customer's video can't be used and a new one is needed
export function videoReplacementNotice(o: EmailOrder, d: { reason: string; note: string }, opts: { test?: boolean } = {}): Email {
  const reason = REJECT_REASONS[d.reason];
  if (!reason) throw new Error("Unknown reason for refusing a video");
  const clock = "The 7 working days for making your plaque haven't started. They'll start once I've received and approved a suitable replacement. " + DISPATCH + " " + LATEST + " This doesn't count as a change of video.";
  const refund = "If you'd rather not send another video, reply to this email. If I haven't started making your plaque, you can have a full refund.";
  const intro = "Thank you for sending your video. I'm sorry, but I can't use it for your plaque, so I need you to send a replacement.";
  const note = d.note.trim();
  const body = [
    p(intro),
    p(`Order reference: <strong style="color:${C.gold};font-family:'Courier New',monospace">${esc(o.id)}</strong>`),
    h2("Why I can't use it"),
    p(esc(reason)) + (note ? p(esc(note), "white-space:pre-wrap") : ""),
    h2("What to send"),
    list("ul", VIDEO_RULES), whatsAppButton(o),
    h2("Production and delivery"),
    p(clock), p(refund), videoLinks,
    p(`Thank you,<br><span style="color:${C.text}">Rogers Made</span>`),
  ].join("\n");
  const text = (opts.test ? testText(o.email, o.customerName) : "") + [
    `Hello ${firstName(o.customerName)},`, intro, `Order reference: ${o.id}`,
    `WHY I CAN'T USE IT\n${reason}${note ? `\n${note}` : ""}`,
    `WHAT TO SEND\n${VIDEO_RULES.map((r) => `- ${r}`).join("\n")}\n\nSend my video on WhatsApp: ${videoWhatsAppUrl(o.id)}\n${ATTACH}`,
    `PRODUCTION AND DELIVERY\n${clock}`, refund, "Thank you,\nRogers Made",
  ].join("\n\n");
  return {
    subject: (opts.test ? "[TEST] " : "") + `Please send another video for your Rogers Made order ${o.id}`,
    html: layout({ preheader: "I can't use the video you sent, so I need a replacement", title: `I need another video, ${firstName(o.customerName)}.`, body, banner: opts.test ? testBanner(o.email, o.customerName) : undefined }),
    text,
  };
}

// The customer asked for a different video before dispatch, and it hasn't arrived
export function videoReminderNotice(o: EmailOrder, d: { sendBy?: string; canContinue?: boolean }, opts: { test?: boolean } = {}): Email {
  if (!d.sendBy) throw new Error("Reminder has no date");
  const by = dayUK(d.sendBy);
  const intro = `You asked to change the video for your plaque, but I haven't received the new one yet. Please send it by ${by}.`;
  const next = d.canContinue
    ? "If I haven't received it by then, I can finish your order using the last video I approved, as long as I still have permission to use it. I'll tell you if I do, and your latest delivery date will be 30 days after that."
    : "I haven't approved a video for this order yet. If I haven't received a suitable one within 30 days of your order, either of us can cancel and you'll get a full refund, including delivery.";
  const reply = d.canContinue
    ? "If you'd like to keep the video I've already approved, or you no longer want me to use it, just reply to this email."
    : "If you've changed your mind about the new video, just reply to this email.";
  const body = [
    p(esc(intro)),
    p(`Order reference: <strong style="color:${C.gold};font-family:'Courier New',monospace">${esc(o.id)}</strong>`),
    h2("What to send"), list("ul", VIDEO_RULES), whatsAppButton(o),
    h2("If it doesn't arrive"), p(esc(next)), p(esc(reply)), videoLinks,
    p(`Thank you,<br><span style="color:${C.text}">Rogers Made</span>`),
  ].join("\n");
  const text = (opts.test ? testText(o.email, o.customerName) : "") + [
    `Hello ${firstName(o.customerName)},`, intro, `Order reference: ${o.id}`,
    `WHAT TO SEND\n${VIDEO_RULES.map((r) => `- ${r}`).join("\n")}\n\nSend my video on WhatsApp: ${videoWhatsAppUrl(o.id)}\n${ATTACH}`,
    `IF IT DOESN'T ARRIVE\n${next}`, reply, "Thank you,\nRogers Made",
  ].join("\n\n");
  return {
    subject: (opts.test ? "[TEST] " : "") + `Reminder: please send your new video for Rogers Made order ${o.id}`,
    html: layout({ preheader: `Please send your new video by ${by}`, title: `I'm waiting for your new video, ${firstName(o.customerName)}.`, body, banner: opts.test ? testBanner(o.email, o.customerName) : undefined }),
    text,
  };
}

/* ---------- Weekly plaques: production and delivery ---------- */

const weeklyTimes = (o: EmailOrder) => [
  WEEKLY_PRODUCTION, WORKING_DAYS, plaquesBought(o) ? SENT_TOGETHER : "", DISPATCH,
  plaquesBought(o)
    ? "The latest delivery date for the whole order is 30 days after I approve your video, as explained above."
    : `${WEEKLY_LATEST} That's ${dayUK(deliveryDue(o.paidAt || new Date()).latest)}.` + (o.items.some((i) => !i.weekly) ? " Everything in this order is sent together, so this applies to all of it." : ""),
].filter(Boolean).join(" ");

/* ---------- Paid order confirmation (customer) and owner copy ---------- */

export function paidConfirmation(o: EmailOrder, opts: { forOwner?: boolean; test?: boolean; stripeAmount?: StripeAmount } = {}): Email {
  const owner = !!opts.forOwner;
  const mismatch = owner && amountCheck(o, opts.stripeAmount) === "mismatch";
  const addr = addressLines(o.address);
  const title = owner ? `New paid order ${o.id}` : `Thank you, ${firstName(o.customerName)}. Your order is confirmed.`;
  const subject = (opts.test ? "[TEST] " : "") +
    (mismatch ? "CHECK PAYMENT: " : "") +
    (owner ? `New paid order ${o.id} · ${pounds(o.totalPence)} · ${o.customerName}` : `Your Rogers Made order ${o.id} is confirmed`);

  const body = [
    owner
      ? p(`Payment has been confirmed by Stripe. This is your copy of the confirmation sent to <strong style="color:${C.text}">${esc(o.email)}</strong>.`)
      : plaquesBought(o)
        ? p("Payment has been received. I'll start making your video plaque once you've sent your video and I've approved it. I'll email you again as soon as your order is on its way.")
      : p("Payment has been received and your order is now in the workshop queue. Every piece is made or finished by hand, so I'll email you again as soon as your order is on its way."),
    (mismatch
      ? p(mismatchWarning(o, opts.stripeAmount), `padding:12px 14px;border:2px solid #d8735f;background:#3a1f19;color:${C.text}`)
      : "") +
    (owner && o.stockConflict
      ? p(`<strong>Stock conflict:</strong> there wasn't enough stock left for this order. Check you can make it, otherwise refund it in Stripe and contact the customer.`, `padding:10px 12px;border:1px solid #d8735f;color:${C.text}`)
      : ""),
    p(`Order reference: <strong style="color:${C.gold};font-family:'Courier New',monospace">${esc(o.id)}</strong><br>Paid on ${esc(dateUK(o.paidAt))}`),
    !owner && plaquesBought(o) ? videoHtml(o) : "",
    !owner && weeklyBought(o) ? h2("Your weekly plaque: production and delivery") + p(weeklyTimes(o)) : "",
    h2("Your order"),
    itemsTable(o),
    h2("Delivery address"),
    p(`${esc(o.customerName)}<br>${addr.map(esc).join("<br>")}`),
    owner ? ownerPaymentHtml(o, opts.stripeAmount) + h2("Customer") + p(`<a href="mailto:${esc(o.email)}" style="color:${C.gold}">${esc(o.email)}</a>${o.phone ? `<br>${esc(o.phone)}` : ""}`) : "",
    o.notes ? h2(owner ? "Customer notes" : "Your notes") + p(esc(o.notes), "white-space:pre-wrap") : "",
    owner
      ? p(`<a href="${esc(EMAIL_SITE_URL)}/admin/" style="color:${C.gold}">Open the Orders tab</a>`, "margin-top:24px")
      : p("Questions about your order? Just reply to this email and quote your order reference.", "margin-top:24px"),
    owner ? "" : p(`Thank you for supporting handmade.<br><span style="color:${C.text}">Rogers Made</span>`),
  ].join("\n");

  const text = (opts.test ? (owner ? testText("the Rogers Made inbox") : testText(o.email, o.customerName)) : "") + [
    owner ? `New paid order ${o.id} (payment confirmed by Stripe). Copy of the confirmation sent to ${o.email}.` : `Thank you, ${firstName(o.customerName)}. Your Rogers Made order is confirmed.`,
    mismatch ? `PAYMENT AMOUNT MISMATCH: Stripe confirmed ${stripeAmountLabel(opts.stripeAmount)}, but the order total is ${pounds(o.totalPence)}. Check this payment in Stripe before making or dispatching the order.` : "",
    owner && o.stockConflict ? "STOCK CONFLICT: there wasn't enough stock left for this order." : "",
    `Order reference: ${o.id}\nPaid on ${dateUK(o.paidAt)}`,
    !owner && plaquesBought(o) ? videoText(o) : "",
    !owner && weeklyBought(o) ? `YOUR WEEKLY PLAQUE: PRODUCTION AND DELIVERY\n${weeklyTimes(o)}` : "",
    itemsText(o),
    `Subtotal: ${pounds(o.subtotalPence)}\nDelivery: ${o.deliveryPence ? pounds(o.deliveryPence) : "Free"}\nTotal paid: ${pounds(o.totalPence)}`,
    `Delivery address:\n${[o.customerName, ...addr].join("\n")}`,
    owner ? ownerPaymentText(o, opts.stripeAmount) : "",
    owner ? `Customer: ${o.email}${o.phone ? ` / ${o.phone}` : ""}` : "",
    o.notes ? `Notes: ${o.notes}` : "",
    owner ? "" : "I'll email you again when your order is on its way. Questions? Just reply to this email.\n\nThank you for supporting handmade.\nRogers Made",
  ].filter(Boolean).join("\n\n");

  return {
    subject,
    html: layout({ preheader: owner ? `${o.customerName} · ${pounds(o.totalPence)}` : `Order ${o.id} · ${pounds(o.totalPence)} paid`, title, body, banner: opts.test ? (owner ? testBanner("the Rogers Made inbox") : testBanner(o.email, o.customerName)) : undefined }),
    text,
  };
}

/* ---------- Dispatch notification (customer) ---------- */

export function dispatchNotice(o: EmailOrder, opts: { test?: boolean } = {}): Email {
  const addr = addressLines(o.address);
  const carrier = o.trackingCarrier.trim();
  const number = o.trackingNumber.trim();
  const url = safeUrl(o.trackingUrl);
  const hasTracking = !!(carrier || number || url);
  const subject = (opts.test ? "[TEST] " : "") + `Your Rogers Made order ${o.id} is on its way`;
  const title = `Good news, ${firstName(o.customerName)}. Your order is on its way.`;

  const trackingHtml = hasTracking
    ? h2("Tracking") +
      p([carrier ? `Carrier: <strong style="color:${C.text}">${esc(carrier)}</strong>` : "", number ? `Tracking number: <strong style="color:${C.text};font-family:'Courier New',monospace">${esc(number)}</strong>` : ""].filter(Boolean).join("<br>")) +
      (url ? `<table role="presentation" cellpadding="0" cellspacing="0" style="margin:8px 0 4px"><tr><td style="background:${C.gold};border-radius:3px"><a href="${esc(url)}" style="display:inline-block;padding:12px 22px;font:700 15px/1 ${FONT};color:#15130f;text-decoration:none">Track your parcel</a></td></tr></table>` : "")
    : "";

  const body = [
    p("Your order has left the workshop and is on its way to you."),
    p(`Order reference: <strong style="color:${C.gold};font-family:'Courier New',monospace">${esc(o.id)}</strong>`),
    trackingHtml,
    h2("What's in the parcel"),
    p(o.items.map((i) => `${esc(i.name)} &times; ${i.qty}`).join("<br>"), `color:${C.text}`),
    h2("Delivering to"),
    p(`${esc(o.customerName)}<br>${addr.map(esc).join("<br>")}`),
    p("I hope you love it. If anything isn't right, just reply to this email.", "margin-top:24px"),
    p(`Thank you for supporting handmade.<br><span style="color:${C.text}">Rogers Made</span>`),
  ].join("\n");

  const text = (opts.test ? testText(o.email, o.customerName) : "") + [
    `Good news, ${firstName(o.customerName)}. Your Rogers Made order ${o.id} is on its way.`,
    hasTracking ? ["Tracking:", carrier && `Carrier: ${carrier}`, number && `Tracking number: ${number}`, url && `Track your parcel: ${url}`].filter(Boolean).join("\n") : "",
    "In the parcel:\n" + o.items.map((i) => `- ${i.name} x ${i.qty}`).join("\n"),
    `Delivering to:\n${[o.customerName, ...addr].join("\n")}`,
    "I hope you love it. If anything isn't right, just reply to this email.\n\nThank you for supporting handmade.\nRogers Made",
  ].filter(Boolean).join("\n\n");

  return {
    subject,
    html: layout({ preheader: hasTracking && number ? `Tracking number ${number}` : `Order ${o.id} has been dispatched`, title, body, banner: opts.test ? testBanner(o.email, o.customerName) : undefined }),
    text,
  };
}

/* ---------- Refund confirmation (customer) and owner refund notification ---------- */

// One refund as recorded from Stripe. amountPence is what this refund added;
// totalRefundedPence is everything refunded on the order so far, including this one.
export type RefundInfo = { amountPence: number; totalRefundedPence: number; full: boolean; refundedAt: Date | string | null };

export function refundNotice(o: EmailOrder, r: RefundInfo, opts: { forOwner?: boolean; test?: boolean } = {}): Email {
  const owner = !!opts.forOwner;
  const kindLabel = r.full ? "Full refund" : "Partial refund";
  const amount = pounds(r.amountPence);
  const soFar = `${pounds(r.totalRefundedPence)} of ${pounds(o.totalPence)}`;
  const on = dateUK(r.refundedAt ? new Date(r.refundedAt) : null);
  // A partial refund that wasn't the first one: say how much has been refunded in total
  const showTotal = !r.full || r.totalRefundedPence !== r.amountPence;

  const subject = (opts.test ? "[TEST] " : "") + (owner
    ? `${kindLabel} ${amount} · order ${o.id} · ${o.customerName}`
    : r.full ? `Your Rogers Made order ${o.id} has been refunded` : `Partial refund for your Rogers Made order ${o.id}`);
  const title = owner
    ? `${kindLabel} for order ${o.id}`
    : r.full ? `Your refund is on its way, ${firstName(o.customerName)}.` : `A partial refund is on its way, ${firstName(o.customerName)}.`;

  const row = (label: string, value: string) =>
    `<tr><td style="padding:6px 12px 6px 0;font:14px/1.5 ${FONT};color:${C.soft};white-space:nowrap;vertical-align:top">${label}</td><td style="padding:6px 0;font:14px/1.5 ${FONT};color:${C.text}">${value}</td></tr>`;
  const summary = `<table role="presentation" cellpadding="0" cellspacing="0" style="border-collapse:collapse;margin:0 0 12px">${[
    row("Order reference", `<strong style="color:${C.gold};font-family:'Courier New',monospace">${esc(o.id)}</strong>`),
    owner ? row("Customer", esc(o.customerName)) : "",
    row("Refund", `<strong>${kindLabel}</strong>`),
    row(owner ? "This refund" : "Amount refunded", `<strong style="color:${C.gold}">${amount}</strong>`),
    owner || showTotal ? row("Total refunded so far", soFar) : "",
    row("Refunded on", esc(on)),
  ].join("")}</table>`;

  const pi = (o.paymentIntentId || "").trim();
  const stripeUrl = owner ? stripePaymentUrl(pi, !!o.livemode) : "";

  const body = [
    owner
      ? p(`Stripe has confirmed a <strong style="color:${C.text}">${kindLabel.toLowerCase()}</strong> of <strong style="color:${C.text}">${amount}</strong>. A refund email has been sent to <strong style="color:${C.text}">${esc(o.email)}</strong>.`)
      : p(r.full
          ? `I've refunded your order in full. I'm sorry it didn't work out this time.`
          : `I've made a partial refund on your order. The rest of your order is unaffected.`),
    summary,
    owner
      ? ""
      : p(`The money goes back to the card or account you paid with. It normally takes around <strong style="color:${C.text}">5&ndash;10 working days</strong> to appear, depending on your bank or payment provider.`),
    h2(owner ? "Order" : "Your order"),
    itemsTable(o),
    owner
      ? h2("Customer") +
        p(`${esc(o.customerName)}<br><a href="mailto:${esc(o.email)}" style="color:${C.gold}">${esc(o.email)}</a>${o.phone ? `<br>${esc(o.phone)}` : ""}`) +
        h2("Stripe payment") +
        p(`Payment ID: <strong style="color:${C.gold};font-family:'Courier New',monospace">${pi ? esc(pi) : "not recorded"}</strong>` +
          (stripeUrl ? `<br><a href="${esc(stripeUrl)}" style="color:${C.gold}">View this payment in Stripe</a>` : pi ? "" : `<br>Search Stripe for order reference ${esc(o.id)}.`)) +
        p(`Stock isn't put back automatically. If the item can be sold again, update its stock in the Products tab.`, `padding:10px 12px;border:1px solid ${C.line}`) +
        p(`<a href="${esc(EMAIL_SITE_URL)}/admin/" style="color:${C.gold}">Open the Orders tab</a>`, "margin-top:24px")
      : p("Questions about your refund? Just reply to this email and quote your order reference.", "margin-top:24px") +
        p(`Thank you,<br><span style="color:${C.text}">Rogers Made</span>`),
  ].join("\n");

  const text = (opts.test ? (owner ? testText("the Rogers Made inbox") : testText(o.email, o.customerName)) : "") + [
    owner
      ? `${kindLabel} of ${amount} for order ${o.id}, confirmed by Stripe. A refund email has been sent to ${o.email}.`
      : r.full ? `Hello ${firstName(o.customerName)}, I've refunded your Rogers Made order in full.` : `Hello ${firstName(o.customerName)}, I've made a partial refund on your Rogers Made order. The rest of your order is unaffected.`,
    [
      `Order reference: ${o.id}`,
      owner ? `Customer: ${o.customerName}` : "",
      `Refund: ${kindLabel}`,
      `${owner ? "This refund" : "Amount refunded"}: ${amount}`,
      owner || showTotal ? `Total refunded so far: ${soFar}` : "",
      `Refunded on: ${on}`,
    ].filter(Boolean).join("\n"),
    owner ? "" : "The money goes back to the card or account you paid with. It normally takes around 5-10 working days to appear, depending on your bank or payment provider.",
    `${owner ? "Order" : "Your order"}:\n${itemsText(o)}\nTotal paid: ${pounds(o.totalPence)}`,
    owner ? `Customer contact: ${o.email}${o.phone ? ` / ${o.phone}` : ""}` : "",
    owner ? `Stripe payment ID: ${pi || `not recorded (search Stripe for order reference ${o.id})`}${stripeUrl ? `\nView in Stripe: ${stripeUrl}` : ""}` : "",
    owner ? "Stock isn't put back automatically. If the item can be sold again, update its stock in the Products tab." : "",
    owner ? `Orders tab: ${EMAIL_SITE_URL}/admin/` : "Questions about your refund? Just reply to this email and quote your order reference.\n\nThank you,\nRogers Made",
  ].filter(Boolean).join("\n\n");

  const banner = opts.test ? (owner ? testBanner("the Rogers Made inbox") : testBanner(o.email, o.customerName)) : undefined;
  return {
    subject,
    html: layout({ preheader: owner ? `${o.customerName} · ${amount} refunded` : `${amount} refunded for order ${o.id}`, title, body, banner }),
    text,
  };
}
