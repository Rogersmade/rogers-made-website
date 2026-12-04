// Public: serves uploaded product photos and the uploaded homepage video
// from Netlify Blobs. The video supports byte-range requests (needed by
// iPhone/Safari) and only reads the part of the file that was asked for.
// Off the live site, files uploaded on this deploy are looked up first, then the
// live files (read only), so test deploys still show the live photos and video.
import type { Config, Context } from "@netlify/functions";
import type { Store } from "@netlify/blobs";
import { readableStores } from "../lib/file-storage.js";

const LONG_CACHE = "public, max-age=31536000, immutable";

type Manifest = { size: number; chunkSize: number; chunks: number; type: string };

export default async (req: Request, context: Context) => {
  if (req.method !== "GET" && req.method !== "HEAD") return new Response("Method not allowed", { status: 405 });
  const url = new URL(req.url);

  if (url.pathname.startsWith("/uploads/")) {
    const key = context.params.key;
    if (!/^[a-z0-9-]+\.(jpg|png|webp)$/.test(key || "")) return new Response("Not found", { status: 404 });
    let result: { data: unknown; metadata: Record<string, unknown> } | null = null;
    for (const store of readableStores("product-photos")) {
      result = await store.getWithMetadata(key!, { type: "stream" });
      if (result) break;
    }
    if (!result) return new Response("Not found", { status: 404, headers: { "Cache-Control": "no-store" } });
    return new Response(result.data as ReadableStream, {
      headers: {
        "Content-Type": String(result.metadata?.contentType || "image/jpeg"),
        "Cache-Control": LONG_CACHE,
        "Netlify-CDN-Cache-Control": LONG_CACHE + ", durable",
      },
    });
  }

  // /media/video/<uploadId>.mp4
  const id = (context.params.file || "").replace(/\.mp4$/, "");
  if (!/^[a-z0-9-]{10,60}$/.test(id)) return new Response("Not found", { status: 404 });
  let found: { store: Store; manifest: Manifest } | null = null;
  for (const store of readableStores("homepage-video")) {
    const manifest = (await store.get(`${id}/manifest`, { type: "json" })) as Manifest | null;
    if (manifest) { found = { store, manifest }; break; }
  }
  if (!found) return new Response("Not found", { status: 404, headers: { "Cache-Control": "no-store" } });

  const { store, manifest } = found;
  const { size, chunkSize, chunks, type } = manifest;
  const base = { "Content-Type": type || "video/mp4", "Accept-Ranges": "bytes", "Cache-Control": LONG_CACHE };
  const range = req.headers.get("range");

  if (!range) {
    // Whole file, streamed chunk by chunk
    let i = 0;
    const stream = new ReadableStream({
      async pull(controller) {
        if (i >= chunks) return controller.close();
        const buf = await store.get(`${id}/${i++}`, { type: "arrayBuffer" });
        if (!buf) return controller.error(new Error("missing chunk"));
        controller.enqueue(new Uint8Array(buf));
      },
    });
    return new Response(req.method === "HEAD" ? null : stream, { headers: { ...base, "Content-Length": String(size) } });
  }

  const m = /^bytes=(\d*)-(\d*)$/.exec(range.trim());
  let start: number, end: number;
  if (!m || (!m[1] && !m[2])) start = NaN, end = NaN;
  else if (!m[1]) { start = Math.max(0, size - Number(m[2])); end = size - 1; }
  else { start = Number(m[1]); end = m[2] ? Math.min(Number(m[2]), size - 1) : size - 1; }
  if (!(start >= 0) || start >= size || end < start) {
    return new Response(null, { status: 416, headers: { ...base, "Content-Range": `bytes */${size}` } });
  }

  // Answer from the single chunk that holds the start byte
  const index = Math.floor(start / chunkSize);
  const chunkStart = index * chunkSize;
  end = Math.min(end, chunkStart + chunkSize - 1);
  const buf = await store.get(`${id}/${index}`, { type: "arrayBuffer" });
  if (!buf) return new Response("Not found", { status: 404, headers: { "Cache-Control": "no-store" } });
  const part = new Uint8Array(buf).subarray(start - chunkStart, end - chunkStart + 1);
  return new Response(req.method === "HEAD" ? null : part, {
    status: 206,
    headers: { ...base, "Content-Range": `bytes ${start}-${end}/${size}`, "Content-Length": String(part.length) },
  });
};

export const config: Config = { path: ["/uploads/:key", "/media/video/:file"] };
