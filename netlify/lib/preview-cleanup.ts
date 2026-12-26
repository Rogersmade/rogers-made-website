// Preview customer-data clean-up.
//
// Every deploy preview gets its own copy of the live database, including real
// customers' details. This replaces those details in the preview's own copy with
// fictional test data, once per preview database, so the copy can be used for testing
// without holding anyone's personal information.
//
// It only writes when TWO independent locks agree, from two separate sources:
//   Lock 1 (Netlify): the deploy Netlify reports for this code is an unpublished Deploy
//     Preview. A positive match, never "not production": older production deploys are
//     still connected to the live database, so they must be refused too.
//   Lock 2 (the database itself): inside the same transaction that would write, the
//     database server reports its own branch ID, which must be present, valid and
//     different from the live database's branch ID pinned below.
// PREVIEW_CLEANUP_ENABLED is only an off switch: anything other than "true" stops it
// everywhere. It is never a reason to run, and it is not one of the two locks.
//
// Only database updates: no emails are sent and Stripe is never contacted. Never throws.
import { eq, sql } from "drizzle-orm";
import { db } from "../../db/index.js";
import { siteSettings } from "../../db/schema.js";
import { isLiveDeploy } from "./email-templates.js";

// The live (production) database's branch ID, read from the live site's Admin (Orders
// tab) and verified by the site owner. The clean-up never runs on a database reporting it.
export const PRODUCTION_DB_BRANCH_ID = "br-mute-tree-am8u4dkc";

// Shape of a database branch ID as reported by the database server
export const BRANCH_ID = /^br-[a-z0-9]+(?:-[a-z0-9]+)*$/;

// Startup check of the pinned ID. Returns it if its format is valid, otherwise "" and
// logs an error. "" makes the clean-up refuse everywhere (before touching the database);
// it never stops the site itself from starting, so checkout and Admin keep working.
export function checkedProductionBranchId(id: unknown): string {
  if (typeof id === "string" && BRANCH_ID.test(id)) return id;
  console.error(`Preview clean-up disabled: the pinned production database branch ID is ${typeof id === "string" && id !== "" ? "invalid" : "missing"}`);
  return "";
}
// Checked once, when this module loads
export const PINNED_PRODUCTION_DB_BRANCH_ID = checkedProductionBranchId(PRODUCTION_DB_BRANCH_ID);

// Recorded in the preview database's site_settings once the clean-up has run. The live
// database never has it, because the live site never runs the clean-up.
export const MARKER_KEY = "preview_customer_cleanup";

export type CleanupOutcome =
  | "cleaned" // this call replaced the copied customer details
  | "already-cleaned" // done before in this preview database: nothing changed
  | "not-a-deploy-preview" // Lock 1 refused
  | "switched-off" // PREVIEW_CLEANUP_ENABLED isn't exactly "true"
  | "production-id-not-pinned" // the pinned live database branch ID is missing or invalid
  | "branch-id-missing" // Lock 2 refused: the database didn't report a valid branch ID
  | "branch-id-is-production" // Lock 2 refused: this is the live database
  | "failed"; // something went wrong; the transaction was rolled back, nothing changed

type Deploy = { context?: unknown; published?: unknown; id?: unknown } | null | undefined;
const currentDeploy = (): Deploy => (globalThis as any).Netlify?.context?.deploy;

// Lock 1: Netlify says this is an unpublished Deploy Preview. Read from the deploy
// information Netlify attaches to the function, never from the request or a setting.
export function isGenuineDeployPreview(deploy: Deploy): boolean {
  return !!deploy && deploy.context === "deploy-preview" && deploy.published === false
    && typeof deploy.id === "string" && deploy.id.trim() !== "";
}

const switchedOn = () => process.env.PREVIEW_CLEANUP_ENABLED === "true";

// The reason not to run, decided before the database is touched at all (null = go on)
function refusalBeforeDatabase(deploy: Deploy, productionBranchId: string): CleanupOutcome | null {
  if (!isGenuineDeployPreview(deploy)) return "not-a-deploy-preview";
  if (!switchedOn()) return "switched-off";
  if (typeof productionBranchId !== "string" || !BRANCH_ID.test(productionBranchId)) return "production-id-not-pinned";
  return null;
}

const rowsOf = (result: any): any[] => (Array.isArray(result) ? result : result?.rows ?? []);

// The branch ID the database server reports for the connection `q` is using ("" if none)
async function reportedBranchId(q: { execute: (query: any) => Promise<any> }): Promise<string> {
  const [row] = rowsOf(await q.execute(sql`select current_setting('neon.branch_id', true) as branch`));
  return typeof row?.branch === "string" ? row.branch.trim() : "";
}

class Refused extends Error { constructor(public outcome: CleanupOutcome) { super(outcome); } }

// Runs the clean-up if, and only if, both locks agree. `productionBranchId` is the
// pinned constant (as checked at startup) in real use; tests pass others to exercise
// every refusal path.
export async function runPreviewCleanup(productionBranchId: string = PINNED_PRODUCTION_DB_BRANCH_ID): Promise<CleanupOutcome> {
  const deploy = currentDeploy();
  const early = refusalBeforeDatabase(deploy, productionBranchId);
  if (early) return early;

  try {
    return await db.transaction(async (tx) => {
      // Lock 2, on the same connection and in the same transaction as the writes below
      const branch = await reportedBranchId(tx);
      if (!BRANCH_ID.test(branch)) throw new Refused("branch-id-missing");
      if (branch === productionBranchId) throw new Refused("branch-id-is-production");

      // Claim the one-off clean-up. A second request at the same moment waits here
      // until this transaction ends, then finds the record and changes nothing.
      const claimed = await tx.insert(siteSettings)
        .values({ key: MARKER_KEY, value: { status: "running" } })
        .onConflictDoNothing({ target: siteSettings.key })
        .returning({ key: siteSettings.key });
      if (!claimed.length) return "already-cleaned";

      // Orders: only the customer's details change. Reference, items (apart from the
      // personalisation note), totals, statuses, Stripe session, tracking and dates stay.
      const cleanedOrders = rowsOf(await tx.execute(sql`
        with numbered as (select id, row_number() over (order by created_at, id) as n from orders)
        update orders o set
          customer_name = 'Test Customer ' || numbered.n,
          email = 'customer' || numbered.n || '@example.invalid',
          phone = case when o.phone = '' then '' else '07700 900' || lpad((numbered.n % 1000)::text, 3, '0') end,
          address = jsonb_build_object('line1', numbered.n || ' Test Street', 'line2', '', 'town', 'Testville',
            'county', '', 'postcode', 'ZZ99 9ZZ', 'country', 'United Kingdom'),
          notes = case when o.notes = '' then '' else 'Test delivery note' end,
          items = case when jsonb_typeof(o.items) = 'array' then (
            select coalesce(jsonb_agg(case when coalesce(t.e->>'note', '') <> ''
              then jsonb_set(t.e, '{note}', '"Test personalisation"') else t.e end order by t.ord), '[]'::jsonb)
            from jsonb_array_elements(o.items) with ordinality as t(e, ord)
          ) else '[]'::jsonb end,
          payment_intent_id = null
        from numbered where numbered.id = o.id
        returning o.id`)).length;

      // Email records: only who it went to, the error text and any note about a video. Kind, status, the
      // test/live marker that stops copied orders getting dispatch emails, and dates stay.
      const cleanedEmails = rowsOf(await tx.execute(sql`
        update order_emails set
          recipient = case when recipient = '' then '' else 'test.recipient@example.invalid' end,
          error = case when error = '' then '' else 'Error details removed from this preview copy' end,
          details = case when coalesce(details->>'note', '') <> '' then jsonb_set(details, '{note}', '"Test note"') else details end
        where recipient <> '' or error <> '' or coalesce(details->>'note', '') <> ''
        returning id`)).length;

      // Personalised video QR codes: the address itself is replaced too (the real one would
      // open the customer's video on the live site), and the video goes.
      await tx.execute(sql`
        with numbered as (select id, row_number() over (order by created_at, id) as n from qr_codes)
        update qr_codes q set
          id = 'testc0de' || lpad(numbered.n::text, 8, '0'),
          youtube_id = '',
          status = case when q.status = 'active' then 'deactivated' else q.status end,
          tested_at = null
        from numbered where numbered.id = q.id`);

      await tx.update(siteSettings).set({
        value: { status: "cleaned", cleanedAt: new Date().toISOString(), deployId: String((deploy as any).id), branchId: branch, orders: cleanedOrders, emails: cleanedEmails },
        updatedAt: new Date(),
      }).where(eq(siteSettings.key, MARKER_KEY));
      console.log(`Preview clean-up: customer details replaced on ${cleanedOrders} orders and ${cleanedEmails} email records`);
      return "cleaned";
    });
  } catch (err: any) {
    if (err instanceof Refused) return err.outcome;
    // Only the error code: never anything that could contain a stored value
    console.error(`Preview clean-up failed and was rolled back (${String(err?.code || err?.name || "error")})`);
    return "failed";
  }
}

// For the entry points (admin API and checkout). Once this preview database is known to
// be cleaned, or known to be the live database, it isn't checked again by this instance.
let settled: CleanupOutcome | null = null;
let last: CleanupOutcome | null = null;
export async function ensurePreviewCleanup(): Promise<CleanupOutcome> {
  if (settled) return (last = settled);
  const outcome = await runPreviewCleanup();
  if (outcome === "cleaned" || outcome === "already-cleaned" || outcome === "branch-id-is-production") settled = outcome;
  return (last = outcome);
}
export const lastCleanupOutcome = () => last;
// Tests only: forget what this instance has already settled
export const resetCleanupStateForTests = () => { settled = null; last = null; };

// Read-only status for the admin Orders tab: the branch ID this deploy's database
// reports and where the clean-up stands. Changes nothing.
export async function cleanupStatus() {
  const deploy = currentDeploy();
  const branchId = await reportedBranchId(db).catch(() => "");
  const [marker] = await db.select({ value: siteSettings.value }).from(siteSettings).where(eq(siteSettings.key, MARKER_KEY)).catch(() => []);
  const m: any = marker?.value || null;
  const pinned = BRANCH_ID.test(PINNED_PRODUCTION_DB_BRANCH_ID);
  const isProductionBranch = pinned && BRANCH_ID.test(branchId) ? branchId === PINNED_PRODUCTION_DB_BRANCH_ID : null;
  // Whether this is the live (production) database, for display only (never used to
  // decide whether to clean up). Once pinned, the branch ID decides. Until then, only
  // what Netlify reports for this deploy: the published live site always uses the live
  // database and a Deploy Preview its own copy. Anything else: not known (null).
  const productionDatabase = isProductionBranch !== null ? isProductionBranch
    : isLiveDeploy(deploy as any) ? true : isGenuineDeployPreview(deploy) ? false : null;
  return {
    branchId: BRANCH_ID.test(branchId) ? branchId : null,
    productionBranchPinned: pinned,
    isProductionBranch,
    productionDatabase,
    productionDatabaseBasis: productionDatabase === null ? null : isProductionBranch !== null ? "branch-id" : "netlify-deploy",
    deployPreview: isGenuineDeployPreview(deploy),
    switchedOn: switchedOn(),
    lastOutcome: last,
    cleaned: m?.status === "cleaned" ? { at: m.cleanedAt ?? null, orders: m.orders ?? 0, emails: m.emails ?? 0 } : null,
  };
}
