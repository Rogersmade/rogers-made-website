// Records what would be cleared from Netlify's cache, and can be told to fail
export const purged: string[][] = [];
export const cacheState = { failures: 0 };
export async function purgeCache(options: { tags?: string[] } = {}) {
  if (cacheState.failures > 0) { cacheState.failures--; throw new Error("purge failed"); }
  purged.push(options.tags || []);
}
