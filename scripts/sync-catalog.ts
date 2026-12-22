import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { loadConfig } from "../src/config/env.js";
import { getDatabase } from "../src/db/database.js";
import { LunaRepository } from "../src/db/repository.js";
import { CatalogService, loadFreshnessConfig } from "../src/domain/catalog.js";

async function main(): Promise<void> {
  const config = loadConfig({ ...process.env, CATALOG_MODE: "live" });
  const freshness = loadFreshnessConfig(config.sourceFreshnessConfig);
  const saveToDb = process.argv.includes("--save-db");

  let repo: LunaRepository | undefined;
  let dbClose: (() => Promise<void>) | undefined;
  if (saveToDb) {
    const db = await getDatabase(config);
    repo = new LunaRepository(db);
    dbClose = () => db.close();
  }

  try {
    const svc = new CatalogService(config, freshness, repo);
    const started = performance.now();
    const snapshot = await svc.refreshLiveSnapshot(20_000, new Date());
    const elapsedMs = Math.round(performance.now() - started);

    const outDir = path.resolve(process.cwd(), "backend/data/candidate");
    mkdirSync(outDir, { recursive: true });
    writeFileSync(
      path.join(outDir, "catalog.ts-sync.json"),
      JSON.stringify(snapshot, null, 2) + "\n",
      "utf8"
    );

    const catCounts = snapshot.variants.reduce<Record<string, number>>((acc, v) => {
      acc[v.category] = (acc[v.category] ?? 0) + 1;
      return acc;
    }, {});

    console.log(
      JSON.stringify(
        {
          ok: true,
          elapsed_ms: elapsedMs,
          catalog_version: snapshot.catalog_version,
          products: snapshot.products.length,
          variants: snapshot.variants.length,
          categories: catCounts,
          saved_to_db: saveToDb,
          output: "backend/data/candidate/catalog.ts-sync.json"
        },
        null,
        2
      )
    );
  } finally {
    if (dbClose) await dbClose();
  }
}

main().catch((err) => {
  console.error("Đồng bộ catalog thất bại:", err instanceof Error ? err.message : err);
  process.exit(1);
});
