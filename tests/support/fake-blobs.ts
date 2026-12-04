// Test-only stand-in for @netlify/blobs, kept in memory. It behaves like Netlify:
// - getStore(): site-wide storage, shared by every deploy (the live site's files)
// - getDeployStore(): storage belonging to one deploy, here the deploy the code is
//   "running on" (globalThis.Netlify.context.deploy.id); throws if there isn't one
// - set()/setJSON() with { onlyIfNew: true } never replace an existing entry and
//   report { modified: false } instead
type Entry = { bytes: Uint8Array; metadata: Record<string, unknown> };
const areas = new Map<string, Map<string, Entry>>();

export const resetBlobs = () => areas.clear();
// Every key in one storage area, e.g. area("site:product-photos") or area("deploy:pr:product-photos")
export const area = (name: string) => {
  if (!areas.has(name)) areas.set(name, new Map());
  return areas.get(name)!;
};
export const areaNames = () => [...areas.keys()].filter((n) => areas.get(n)!.size > 0);

const toBytes = (data: unknown) =>
  typeof data === "string" ? new TextEncoder().encode(data)
    : data instanceof ArrayBuffer ? new Uint8Array(data.slice(0))
    : ArrayBuffer.isView(data) ? new Uint8Array(data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength))
    : (() => { throw new Error("fake blobs: unsupported data"); })();

function read(bytes: Uint8Array, type?: string) {
  if (type === "arrayBuffer") return bytes.slice().buffer;
  if (type === "json") return JSON.parse(new TextDecoder().decode(bytes));
  if (type === "stream") return new Response(bytes.slice()).body;
  return new TextDecoder().decode(bytes);
}

class FakeStore {
  constructor(private name: string) {}
  private get entries() { return area(this.name); }
  async set(key: string, data: unknown, opts: { metadata?: Record<string, unknown>; onlyIfNew?: boolean } = {}) {
    if (opts.onlyIfNew && this.entries.has(key)) return { modified: false };
    this.entries.set(key, { bytes: toBytes(data), metadata: opts.metadata || {} });
    return { modified: true, etag: `"${Math.random()}"` };
  }
  async setJSON(key: string, data: unknown, opts = {}) { return this.set(key, JSON.stringify(data), opts); }
  async get(key: string, opts: { type?: string } = {}) {
    const e = this.entries.get(key);
    return e ? read(e.bytes, opts.type) : null;
  }
  async getWithMetadata(key: string, opts: { type?: string } = {}) {
    const e = this.entries.get(key);
    return e ? { data: read(e.bytes, opts.type), metadata: e.metadata, etag: '"x"' } : null;
  }
  async getMetadata(key: string) {
    const e = this.entries.get(key);
    return e ? { metadata: e.metadata, etag: '"x"' } : null;
  }
  async delete(key: string) { this.entries.delete(key); }
  async list(opts: { prefix?: string } = {}) {
    const blobs = [...this.entries.keys()].filter((k) => k.startsWith(opts.prefix || "")).map((key) => ({ key, etag: '"x"' }));
    return { blobs, directories: [] };
  }
}

const nameOf = (input: any) => (typeof input === "string" ? input : input?.name);

export const getStore = (input: any) => new FakeStore(`site:${nameOf(input)}`);
export const getDeployStore = (input: any = {}) => {
  const deployID = (globalThis as any).Netlify?.context?.deploy?.id;
  if (!deployID) throw new Error("MissingBlobsEnvironmentError: deployID");
  return new FakeStore(`deploy:${deployID}:${nameOf(input)}`);
};
