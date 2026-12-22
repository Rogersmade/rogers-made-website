// Every 6 hours (00:00, 06:00, 12:00 and 18:00 UTC): safety net for checkouts still "pending" more than 2 hours after
// they started (normally Stripe's "expired" webhook releases them after ~31 minutes).
// Each one is checked with Stripe first: paid ones are confirmed, ones Stripe confirms
// as unpaid are released, and anything Stripe can't confirm keeps holding its stock.
// This used to run inside every checkout request; running it here means a normal
// checkout makes only the one Stripe call it needs.
// (Netlify only runs scheduled functions on the published live site. Deploy previews,
// branch deploys and local development run the same check at the start of a checkout.)
import type { Config } from "@netlify/functions";
import { resolveStaleReservations } from "../lib/orders.js";

const BATCH = 20; // at most this many stale orders checked with Stripe per run

export default async () => {
  try {
    const n = await resolveStaleReservations(BATCH);
    if (n) console.log(`Checked ${n} stale reservation(s) with Stripe`);
  } catch (err) {
    console.error("stale reservation check failed", err);
  }
};

export const config: Config = { schedule: "0 */6 * * *" };
