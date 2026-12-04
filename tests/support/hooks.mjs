// Test-only module hooks (loaded with `node --import`):
// - lets the app's TypeScript files import each other with ".js" paths, as they do on Netlify
// - swaps the app database (db/index.js) for an in-process Postgres built from the real migrations
// - swaps @netlify/cache for a no-op, so tests never call Netlify's API
// - swaps @netlify/blobs for an in-memory stand-in, so tests never touch real file storage
import { registerHooks } from "node:module";
import { existsSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = fileURLToPath(new URL("../../", import.meta.url));
const testDb = pathToFileURL(root + "tests/support/test-db.ts").href;
const noCache = pathToFileURL(root + "tests/support/no-cache.ts").href;
const fakeBlobs = pathToFileURL(root + "tests/support/fake-blobs.ts").href;

registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "@netlify/cache") return { url: noCache, shortCircuit: true };
    if (specifier === "@netlify/blobs") return { url: fakeBlobs, shortCircuit: true };
    if (context.parentURL?.startsWith("file:") && specifier.startsWith(".") && specifier.endsWith(".js")) {
      const target = new URL(specifier, context.parentURL);
      if (target.href === pathToFileURL(root + "db/index.js").href) return { url: testDb, shortCircuit: true };
      const ts = fileURLToPath(target).replace(/\.js$/, ".ts");
      if (!existsSync(fileURLToPath(target)) && existsSync(ts)) return { url: pathToFileURL(ts).href, shortCircuit: true };
    }
    return next(specifier, context);
  },
});
