import type { CatalogSnapshot } from "../../contracts/index.js";
import type { Database } from "../../platform/db/index.js";

export class CatalogSnapshots {
  constructor(private readonly db: Database) {}

  async saveCatalogSnapshotAtomic(snapshot: CatalogSnapshot): Promise<void> {
    await this.db.transaction(async (tx) => {
      await tx.query(`UPDATE catalog_snapshots SET is_active = false WHERE is_active = true`);
      await tx.query(
        `INSERT INTO catalog_snapshots (
           catalog_version, source_id, source_updated_at, retrieved_at, payload_json, is_active
         ) VALUES ($1, $2, $3::timestamptz, $4::timestamptz, $5::jsonb, true)
         ON CONFLICT (catalog_version)
         DO UPDATE SET
           retrieved_at = EXCLUDED.retrieved_at,
           source_updated_at = EXCLUDED.source_updated_at,
           payload_json = EXCLUDED.payload_json,
           is_active = true`,
        [
          snapshot.catalog_version,
          snapshot.source_id,
          snapshot.source_updated_at,
          snapshot.retrieved_at,
          JSON.stringify(snapshot)
        ]
      );
    });
  }

  async getActiveCatalogSnapshot(): Promise<CatalogSnapshot | null> {
    const res = await this.db.query<{ payload_json: CatalogSnapshot }>(
      `SELECT payload_json FROM catalog_snapshots WHERE is_active = true LIMIT 1`
    );
    return res.rows[0]?.payload_json ?? null;
  }
}
