import type { CatalogSnapshot } from "../../contracts/index.js";
import type { FreshnessConfig } from "./types.js";
import type { AppConfig } from "../../platform/config/index.js";
import type { Database } from "../../platform/db/index.js";
import { CatalogSnapshots } from "./repository.js";
import { CatalogService } from "./service.js";

export {
  computeCatalogVersion,
  loadFreshnessConfig,
  normalizeCatalogFeed,
  normalizeVariant,
  slugifyOption,
  validateCatalogSnapshot
} from "./normalize.js";
export * from "./search.js";
export type { CatalogService } from "./service.js";

export function createCatalog(
  config: AppConfig,
  freshness: FreshnessConfig,
  db?: Database,
  fetchImpl?: typeof fetch,
  fixtureSnapshot?: CatalogSnapshot
) {
  return new CatalogService(
    config,
    freshness,
    db && new CatalogSnapshots(db),
    fetchImpl,
    fixtureSnapshot
  );
}
export type { FreshnessConfig } from "./types.js";
