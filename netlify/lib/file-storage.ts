// Where uploaded files (product photos and the homepage video) are kept, decided from
// the deploy this code is running on (never from the request or a setting).
//
// Netlify gives every deploy of the site the same site-wide file storage, so this is
// what keeps test deploys away from the live site's files:
// - "live": the published live site (rogersmade.co.uk). Reads and writes the live files.
// - "isolated": deploy previews, agent previews, branch deploys, local development and
//   unknown deploys. New files go into storage that belongs to this one deploy only.
//   Existing live files can still be read, so pages keep showing the live photos and video.
// - "read-only": older production deploys (still reachable at their own address, and
//   connected to the live database). They can show live files but can't add or change any.
// Only the live site ever deletes files.
import { getDeployStore, getStore, type Store } from "@netlify/blobs";
import { isLiveSite } from "./deploy.js";

export type FileArea = "product-photos" | "homepage-video" | "qr-codes";
export type StorageMode = "live" | "isolated" | "read-only";

export function storageMode(): StorageMode {
  if (isLiveSite()) return "live";
  if ((globalThis as any).Netlify?.context?.deploy?.context === "production") return "read-only";
  return "isolated";
}

const liveStore = (name: FileArea) => getStore({ name, consistency: "strong" });
const thisDeployStore = (name: FileArea) => getDeployStore({ name, consistency: "strong" });

// Where this deploy saves new files, or null when it may not change files at all.
export function writableStore(name: FileArea): Store | null {
  const mode = storageMode();
  if (mode === "live") return liveStore(name);
  if (mode === "isolated") return thisDeployStore(name);
  return null;
}

// Where to look for a file, in order. Off the live site, this deploy's own uploads
// come first, then the live files (read only).
export function readableStores(name: FileArea): Store[] {
  if (storageMode() !== "isolated") return [liveStore(name)];
  try {
    return [thisDeployStore(name), liveStore(name)];
  } catch {
    return [liveStore(name)]; // this deploy has no storage of its own (e.g. a local test run)
  }
}

// The live storage, for removing files that are no longer used. Null off the live site.
export const deletableStore = (name: FileArea): Store | null => (storageMode() === "live" ? liveStore(name) : null);

// The published QR code destinations. Unlike photos there is no fallback to the live
// files: a preview only ever sees codes published on that preview, never a customer's.
export const qrStore = (): Store => (storageMode() === "isolated" ? thisDeployStore("qr-codes") : liveStore("qr-codes"));

export const READ_ONLY_MESSAGE =
  "This is an older version of the site. Photos and the homepage video can only be changed on the live site, rogersmade.co.uk.";
