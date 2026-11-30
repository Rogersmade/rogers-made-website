// In-process Postgres (PGlite) with every migration in netlify/database/migrations
// applied in order, standing in for Netlify Database during tests.
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import * as schema from "../../db/schema.ts";

const dir = fileURLToPath(new URL("../../netlify/database/migrations/", import.meta.url));
export const client = new PGlite();
for (const name of readdirSync(dir).sort()) {
  const sql = readFileSync(`${dir}${name}/migration.sql`, "utf8");
  for (const statement of sql.split("--> statement-breakpoint")) if (statement.trim()) await client.exec(statement);
}

export const db = drizzle({ client, schema });
