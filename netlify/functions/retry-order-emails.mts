// Every 6 hours (00:00, 06:00, 12:00 and 18:00 UTC): retry order emails that failed or were interrupted (for example
// if Resend was briefly unavailable). Each email still goes out at most once, and
// each one is retried at most 5 times within 23 hours of the first attempt.
import type { Config } from "@netlify/functions";
import { retryOrderEmails } from "../lib/emails.js";

export default async () => {
  try {
    const n = await retryOrderEmails();
    if (n) console.log(`Retried ${n} order email(s)`);
  } catch (err) {
    console.error("order email retry failed", err);
  }
};

export const config: Config = { schedule: "0 */6 * * *" };
