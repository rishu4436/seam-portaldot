/** Test helper: a fresh, migrated schema on a real Postgres (SEAM_TEST_DATABASE_URL), dropped on close. */
import { randomBytes } from "node:crypto";
import { createDb, type Db } from "./pool.js";
import { migrate } from "./migrations.js";

export const testDatabaseUrl = (): string | undefined =>
  (typeof process !== "undefined" ? process.env.SEAM_TEST_DATABASE_URL : undefined) || undefined;

export async function freshTestDb(url: string, prefix = "t"): Promise<Db & { schema: string }> {
  const schema = `${prefix}_${randomBytes(6).toString("hex")}`;
  const admin = createDb(url, { max: 1 });
  await admin.query(`CREATE SCHEMA ${schema}`);
  await admin.close();
  const db = createDb(url, { schema, max: 6 });
  await migrate(db);
  return Object.assign(Object.create(null), db, {
    schema,
    async close() {
      await db.close();
      const a = createDb(url, { max: 1 });
      await a.query(`DROP SCHEMA ${schema} CASCADE`);
      await a.close();
    },
  });
}
