import { loadConfig } from "../src/platform/config/index.js";
import { getDatabase, runMigrations } from "../src/platform/db/index.js";

async function main(): Promise<void> {
  const config = loadConfig();
  const db = await getDatabase(config);
  try {
    await runMigrations(db);
    const res = await db.query<{ version: string; applied_at: string }>(
      "SELECT version, applied_at::text FROM schema_migrations ORDER BY version"
    );
    console.log(`Migration hoàn tất trên [${db.kind}]:`, res.rows);
  } finally {
    await db.close();
  }
}

main().catch((err) => {
  console.error("Lỗi chạy migration:", err);
  process.exit(1);
});
