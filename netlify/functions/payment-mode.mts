// Public: tells the checkout page whether payments are in Stripe test mode (show the
// test-card notice), live mode (real payments, no notice) or unavailable. Never cached,
// so the notice changes as soon as the Stripe key changes and the site is redeployed.
import type { Config } from "@netlify/functions";
import { paymentMode } from "../lib/orders.js";

export default async () =>
  new Response(JSON.stringify({ mode: paymentMode() || "unavailable" }), {
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });

export const config: Config = { path: "/api/payment-mode", method: ["GET"] };
