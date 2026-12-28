import type { StockStatus } from "../../contracts/index.js";

export interface FreshnessConfig {
  price_vnd: {
    mode: "refresh_per_turn" | "ttl_cache" | "fixture_fresh";
    max_age_seconds?: number;
    if_refresh_fails: null | "allow_stale";
  };
  stock_status: {
    mode: "no_source" | "live" | "fixture";
    default: StockStatus;
  };
  policies: {
    mode: "approved_web_only";
  };
  contact: {
    mode: "disabled" | "approved_config";
  };
}
