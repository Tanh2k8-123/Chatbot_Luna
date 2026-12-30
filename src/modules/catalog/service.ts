import { metrics } from "../../platform/observability/index.js";
import { readFileSync } from "node:fs";
import path from "node:path";
import type { CatalogSnapshot } from "../../contracts/index.js";
import type { FreshnessConfig } from "./types.js";
import type { AppConfig } from "../../platform/config/index.js";
import type { CatalogSnapshots } from "./repository.js";

import { normalizeCatalogFeed,validateCatalogSnapshot,type RawFeedPayload } from "./normalize.js";

export interface CatalogResolutionResult {
  ok: true;
  snapshot: CatalogSnapshot;
  priceVerified: boolean;
}

export interface CatalogResolutionFailure {
  ok: false;
  reason: "timeout" | "source_error" | "stale_cache_blocked";
}

export type CatalogAccessResult = CatalogResolutionResult | CatalogResolutionFailure;

export class CatalogService {
  private memorySnapshot: CatalogSnapshot | null = null;
  private inflightFetch: Promise<CatalogSnapshot> | null = null;

  constructor(
    private readonly config: AppConfig,
    private readonly freshness: FreshnessConfig,
    private readonly snapshots?: Pick<CatalogSnapshots, "getActiveCatalogSnapshot" | "saveCatalogSnapshotAtomic">,
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly fixtureSnapshot?: CatalogSnapshot
  ) {}

  getKnownProductIds(): Set<string> {
    const ids = new Set<string>();
    const snap = this.memorySnapshot ?? this.fixtureSnapshot;
    if (snap) {
      for (const p of snap.products) ids.add(p.product_id);
    }
    return ids;
  }

  /**
   * Resolves an atomic, validated catalog snapshot respecting freshness.json.
   * Never fetches HTML or triggers order POST.
   */
  async getSnapshot(options: {
    timeoutMs?: number;
    now?: Date;
    requireFreshPrice?: boolean;
  } = {}): Promise<CatalogAccessResult> {
    const now = options.now ?? new Date();
    const timeoutMs = options.timeoutMs ?? this.config.toolTimeoutMs;

    // Explicit synthetic/test fixture mode (disallowed in production by loadConfig)
    if (this.fixtureSnapshot) {
      return {
        ok: true,
        snapshot: validateCatalogSnapshot(this.fixtureSnapshot),
        priceVerified: true
      };
    }

    if (this.config.catalogMode === "fixture" && this.config.appEnv !== "production") {
      if (!this.memorySnapshot) {
        const raw = JSON.parse(
          readFileSync(path.resolve(process.cwd(), this.config.fixtureCatalogPath), "utf8")
        ) as CatalogSnapshot;
        this.memorySnapshot = validateCatalogSnapshot({ ...raw, synthetic: false });
      }
      return { ok: true, snapshot: this.memorySnapshot, priceVerified: true };
    }

    const mode = this.freshness.price_vnd.mode;

    // Check DB / memory snapshot when ttl_cache is explicitly approved
    if (mode === "ttl_cache" && this.freshness.price_vnd.max_age_seconds) {
      const maxAgeMs = this.freshness.price_vnd.max_age_seconds * 1000;
      let candidate = this.memorySnapshot;
      if (!candidate && this.snapshots) {
        candidate = await this.snapshots.getActiveCatalogSnapshot();
        if (candidate) this.memorySnapshot = validateCatalogSnapshot(candidate);
      }
      if (candidate) {
        const age = now.getTime() - Date.parse(candidate.retrieved_at);
        if (age >= 0 && age <= maxAgeMs) {
          return { ok: true, snapshot: candidate, priceVerified: true };
        }
      }
    }

    // refresh_per_turn or expired ttl_cache -> coalesced live GET ?products=1
    try {
      const fresh = await this.refreshLiveSnapshot(timeoutMs, now);
      return { ok: true, snapshot: fresh, priceVerified: true };
    } catch (err) {
      const isTimeout = err instanceof Error && err.name === "TimeoutError";
      // Fail-closed per freshness.json (if_refresh_fails === null -> NEVER use unverified stale price)
      if (options.requireFreshPrice !== false && this.freshness.price_vnd.if_refresh_fails === null) {
        return {
          ok: false,
          reason: isTimeout ? "timeout" : "source_error"
        };
      }
      return {
        ok: false,
        reason: isTimeout ? "timeout" : "stale_cache_blocked"
      };
    }
  }

  async refreshLiveSnapshot(timeoutMs: number, now: Date = new Date()): Promise<CatalogSnapshot> {
    if (this.inflightFetch) {
      return this.inflightFetch;
    }

    const url = this.config.catalogSource;
    if (!/^https:\/\/script\.google\.com\/macros\/s\/[\w-]+\/exec\?products=1$/.test(url)) {
      throw new Error("INVALID_CATALOG_SOURCE_URL");
    }

    this.inflightFetch = (async () => {
      const started = performance.now();
      let status = 0;
      let outcome: "ok" | "http" | "invalid" | "network" | "timeout" = "network";
      let normalized: CatalogSnapshot;
      try {
        const res = await this.fetchImpl(url, {
          method: "GET",
          headers: { Accept: "application/json" },
          signal: AbortSignal.timeout(Math.max(1, Math.floor(timeoutMs))),
          redirect: "follow"
        });
        status = res.status;
        if (!res.ok) {
          outcome = "http";
          throw new Error(`CATALOG_HTTP_${res.status}`);
        }
        outcome = "invalid";
        const raw = (await res.json()) as RawFeedPayload;
        normalized = validateCatalogSnapshot(
          normalizeCatalogFeed(raw, url, now.toISOString())
        );
        outcome = "ok";
      } catch (error) {
        if (error instanceof Error && ["AbortError", "TimeoutError"].includes(error.name)) outcome = "timeout";
        throw error;
      } finally {
        metrics()?.catalogFetch(outcome, status, performance.now() - started);
      }
      this.memorySnapshot = normalized;
      if (this.snapshots) {
        await this.snapshots.saveCatalogSnapshotAtomic(normalized).catch(() => undefined);
      }
      return normalized;
    })().finally(() => {
      this.inflightFetch = null;
    });

    return this.inflightFetch;
  }
}
