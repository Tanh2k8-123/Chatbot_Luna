import crypto from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import type { AppConfig } from "../config/env.js";
import type { LunaRepository } from "../db/repository.js";
import type {
  BudgetOperator,
  CatalogSnapshot,
  FreshnessConfig,
  Product,
  ProductCategory,
  StockStatus,
  Variant,
  VerifiedFeatures
} from "./types.js";

const STORE_SITE = "https://denhocluna.netlify.app/";
const CATEGORY_MAP: Record<string, ProductCategory> = {
  "Đèn học": "study_lamp",
  "Đèn ngủ": "night_lamp",
  "Phụ kiện": "accessory"
};

/**
 * Canonical Vietnamese option slug — MUST stay 100% compatible with:
 * - backend/sync_luna.py (slug)
 * - web-integration/luna-api.mjs (pageContext)
 */
export function slugifyOption(label: string): string {
  return label
    .toLowerCase()
    .replaceAll("đ", "d")
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return "[" + value.map(stableStringify).join(",") + "]";
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return (
    "{" +
    keys.map((k) => JSON.stringify(k) + ":" + stableStringify(obj[k])).join(",") +
    "}"
  );
}

export function computeCatalogVersion(products: Product[], variants: Variant[]): string {
  const raw = stableStringify({ products, variants });
  return crypto.createHash("sha256").update(raw, "utf8").digest("hex").slice(0, 20);
}

function extractFact(labelLower: string, positive: RegExp, negative: RegExp): boolean | null {
  if (negative.test(labelLower)) return false;
  return positive.test(labelLower) ? true : null;
}

function inferMountType(productName: string, optionLabel: string): VerifiedFeatures["mount_type"] {
  const text = `${productName} ${optionLabel}`.toLowerCase();
  if (/kẹp bàn|\bkẹp\b/.test(text)) return "clamp";
  if (/gắn tường|dán tường|treo tường|nam châm/.test(text)) return "wall_mount";
  if (/gấp gọn/.test(text)) return "foldable";
  if (/để bàn|đèn bàn/.test(text)) return "desk_stand";
  return null;
}

export function normalizeVariant(
  productId: string,
  baseCategory: ProductCategory,
  label: string,
  price: number,
  productName = ""
): Variant {
  if (!Number.isInteger(price) || price <= 0) {
    throw new Error(`INVALID_VARIANT_PRICE:${productId}`);
  }
  const key = label ? slugifyOption(label) : "default";
  if (!key) {
    throw new Error(`INVALID_VARIANT_LABEL:${productId}`);
  }
  // Critical G0 rule: standalone charger option inside a lamp listing (e.g. 26294477380:cu-sac)
  let category: ProductCategory = baseCategory;
  if (category !== "accessory" && key === "cu-sac") {
    category = "accessory";
  }
  const name = label.toLowerCase();
  const features: VerifiedFeatures = {};
  if (category !== "accessory") {
    features.remote = extractFact(
      name,
      /\bremote\b|có (?:điều )?khiển/,
      /không (?:remote|(?:điều )?khiển)/
    );
    features.clock = extractFact(name, /đồng hồ/, /không đồng hồ/);
    const mount = inferMountType(productName, label);
    if (mount) features.mount_type = mount;
  }
  const cm = /(\d+)\s*cm\b/.exec(name);
  const mah = /(\d+)\s*mah\b/.exec(name);
  if (mah?.[1]) {
    features.battery_mah = Number.parseInt(mah[1], 10);
  }
  return {
    variant_id: `${productId}:${key}`,
    product_id: productId,
    category,
    label: label || "Mặc định",
    source_option: label,
    price_vnd: price,
    stock_status: "unknown",
    verified_features: features,
    dimensions: cm?.[1] ? { length_cm: Number.parseInt(cm[1], 10) } : {},
    included_accessories: null,
    accessories_complete: false,
    evidence: label ? "options[].name + options[].price" : "product.price"
  };
}

interface RawFeedOption {
  name?: unknown;
  price?: unknown;
}

interface RawFeedProduct {
  id?: unknown;
  name?: unknown;
  cat?: unknown;
  price?: unknown;
  img?: unknown;
  options?: unknown;
}

interface RawFeedPayload {
  ok?: unknown;
  products?: unknown;
  updated_at?: unknown;
}

/**
 * Normalizes and fail-closed validates Google Apps Script GET ?products=1 payload.
 * Never retains customer reviews, cart data or sample hotlines.
 */
export function normalizeCatalogFeed(
  payload: RawFeedPayload,
  sourceUrl: string,
  retrievedAt: string
): CatalogSnapshot {
  if (payload?.ok !== true || !Array.isArray(payload.products) || payload.products.length === 0) {
    throw new Error("INVALID_CATALOG_FEED");
  }

  const products: Product[] = [];
  const variants: Variant[] = [];
  const seenProductIds = new Set<string>();
  const seenVariantIds = new Set<string>();

  for (const raw of payload.products as RawFeedProduct[]) {
    const pid = String(raw?.id ?? "");
    if (!/^\d+$/.test(pid) || seenProductIds.has(pid)) {
      throw new Error(`INVALID_OR_DUPLICATE_PRODUCT_ID:${pid}`);
    }
    seenProductIds.add(pid);

    const rawCat = String(raw?.cat ?? "");
    const cat = CATEGORY_MAP[rawCat];
    if (!cat) {
      throw new Error(`UNKNOWN_CATEGORY:${pid}:${rawCat}`);
    }
    const name = typeof raw?.name === "string" ? raw.name.trim() : "";
    const price = raw?.price;
    if (!name || typeof price !== "number" || !Number.isInteger(price) || price <= 0) {
      throw new Error(`INVALID_PRODUCT_DATA:${pid}`);
    }
    if (!Array.isArray(raw?.options)) {
      throw new Error(`MISSING_OPTIONS:${pid}`);
    }

    const rawOptions: RawFeedOption[] =
      raw.options.length > 0 ? (raw.options as RawFeedOption[]) : [{ name: "", price }];

    for (const opt of rawOptions) {
      if (typeof opt?.name !== "string" || (raw.options.length > 0 && !opt.name.trim())) {
        throw new Error(`INVALID_OPTION_NAME:${pid}`);
      }
      if (typeof opt?.price !== "number" || !Number.isInteger(opt.price) || opt.price <= 0) {
        throw new Error(`INVALID_OPTION_PRICE:${pid}`);
      }
      const v = normalizeVariant(pid, cat, opt.name, opt.price, name);
      if (seenVariantIds.has(v.variant_id)) {
        throw new Error(`DUPLICATE_VARIANT_ID:${v.variant_id}`);
      }
      seenVariantIds.add(v.variant_id);
      variants.push(v);
    }

    const img = typeof raw.img === "string" ? raw.img.trim() : "";
    let safeImg: string | null = null;
    if (img) {
      try {
        const parsed = new URL(img);
        if (parsed.protocol === "https:") safeImg = img;
      } catch {
        safeImg = null;
      }
    }

    products.push({
      product_id: pid,
      name,
      category: cat,
      active: true,
      product_url: `${STORE_SITE}#sp/${pid}`,
      image_url: safeImg,
      listing_price_vnd: price
    });
  }

  const sourceUpdatedAt =
    typeof payload.updated_at === "string" && !Number.isNaN(Date.parse(payload.updated_at))
      ? payload.updated_at
      : null;

  return {
    source_id: sourceUrl,
    source_updated_at: sourceUpdatedAt,
    retrieved_at: retrievedAt,
    catalog_version: computeCatalogVersion(products, variants),
    currency: "VND",
    products,
    variants
  };
}

export function loadFreshnessConfig(filePath: string): FreshnessConfig {
  const fullPath = path.resolve(process.cwd(), filePath);
  const parsed = JSON.parse(readFileSync(fullPath, "utf8")) as FreshnessConfig;
  return parsed;
}

export function validateCatalogSnapshot(snapshot: CatalogSnapshot): CatalogSnapshot {
  if (!snapshot || !Array.isArray(snapshot.products) || !Array.isArray(snapshot.variants)) {
    throw new Error("INVALID_SNAPSHOT_STRUCTURE");
  }
  const productIds = new Set<string>();
  for (const p of snapshot.products) {
    if (!p.product_id || productIds.has(p.product_id)) {
      throw new Error(`DUPLICATE_OR_MISSING_PRODUCT_ID:${p.product_id}`);
    }
    productIds.add(p.product_id);
  }
  const variantIds = new Set<string>();
  const productById = new Map(snapshot.products.map((p) => [p.product_id, p]));
  for (const v of snapshot.variants) {
    if (!v.variant_id || variantIds.has(v.variant_id)) {
      throw new Error(`DUPLICATE_OR_MISSING_VARIANT_ID:${v.variant_id}`);
    }
    if (!productIds.has(v.product_id)) {
      throw new Error(`ORPHAN_VARIANT:${v.variant_id}`);
    }
    if (v.price_vnd !== null && (!Number.isInteger(v.price_vnd) || v.price_vnd < 0)) {
      throw new Error(`INVALID_PRICE:${v.variant_id}`);
    }
    // Enrich mount_type deterministically from product name if not present
    const p = productById.get(v.product_id);
    if (p && v.category !== "accessory" && v.verified_features.mount_type === undefined) {
      const inferred = inferMountType(p.name, v.label);
      if (inferred) {
        v.verified_features = { ...v.verified_features, mount_type: inferred };
      }
    }
    variantIds.add(v.variant_id);
  }
  return snapshot;
}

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
    private readonly repo?: LunaRepository,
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
      if (!candidate && this.repo) {
        candidate = await this.repo.getActiveCatalogSnapshot();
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
      const res = await this.fetchImpl(url, {
        method: "GET",
        headers: { Accept: "application/json" },
        signal: AbortSignal.timeout(Math.max(1, Math.floor(timeoutMs))),
        redirect: "follow"
      });
      if (!res.ok) {
        throw new Error(`CATALOG_HTTP_${res.status}`);
      }
      const raw = (await res.json()) as RawFeedPayload;
      const normalized = validateCatalogSnapshot(
        normalizeCatalogFeed(raw, url, now.toISOString())
      );
      this.memorySnapshot = normalized;
      if (this.repo) {
        await this.repo.saveCatalogSnapshotAtomic(normalized).catch(() => undefined);
      }
      return normalized;
    })().finally(() => {
      this.inflightFetch = null;
    });

    return this.inflightFetch;
  }
}

export interface SearchProductsInput {
  category?: ProductCategory | null;
  budget_amount_vnd?: number | null;
  budget_min_vnd?: number | null;
  budget_operator?: BudgetOperator | null;
  preferred_budget_vnd?: number | null;
  required_features?: string[];
  preferred_features?: string[];
  excluded_features?: string[];
  require_in_stock?: boolean;
  mount_type?: "clamp" | "wall_mount" | "desk_stand" | "foldable" | null;
  query?: string | null;
  limit?: number;
  allowSameProductVariants?: boolean;
}

export interface SearchCandidate {
  product: Product;
  variant: Variant;
  matchedFeatures: string[];
  score: number;
  reason: string;
}

export interface SearchProductsOutput {
  catalog_version: string;
  matches: SearchCandidate[];
  unknown_candidates: Array<{
    product: Product;
    variant: Variant;
    missing_fields: string[];
  }>;
  total_scanned: number;
  status: "matched" | "unknown_only" | "no_match";
}

function getFeatureValue(
  product: Product,
  variant: Variant,
  feature: string
): boolean | null {
  const f = variant.verified_features;
  switch (feature) {
    case "remote":
      return typeof f.remote === "boolean" ? f.remote : null;
    case "clock":
      return typeof f.clock === "boolean" ? f.clock : null;
    case "timer":
      return typeof f.timer === "boolean" ? f.timer : null;
    case "clamp":
      return f.mount_type === "clamp" ? true : f.mount_type ? false : null;
    case "wall_mount":
      return f.mount_type === "wall_mount" ? true : f.mount_type ? false : null;
    case "desk_stand":
      return f.mount_type === "desk_stand" ? true : f.mount_type ? false : null;
    case "foldable":
      return f.mount_type === "foldable" ? true : f.mount_type ? false : null;
    case "rechargeable": {
      if (typeof f.battery_mah === "number" && f.battery_mah > 0) return true;
      const n = `${product.name} ${variant.label}`.toLowerCase();
      if (/tích điện|pin\s*khỏe|sạc dự phòng|\d+\s*mah/.test(n)) return true;
      return null;
    }
    default: {
      const raw = f[feature];
      return typeof raw === "boolean" ? raw : null;
    }
  }
}

export function formatVnd(amount: number): string {
  return amount.toLocaleString("vi-VN") + "đ";
}

const FEATURE_LABELS_VI: Record<string, string> = {
  remote: "có remote",
  clock: "có đồng hồ",
  timer: "có hẹn giờ",
  clamp: "kẹp bàn",
  wall_mount: "gắn tường",
  desk_stand: "để bàn",
  foldable: "gấp gọn",
  rechargeable: "tích điện"
};

/**
 * Read-only Tool 1: search_products
 * Hard-filters first (unknown NEVER satisfies a required feature or hard budget),
 * distinguishes unknown_only vs no_match, ranks by preferred features -> budget proximity -> variant_id,
 * enforces server limit <= 3 and product diversity.
 */
export function searchProducts(
  snapshot: CatalogSnapshot,
  input: SearchProductsInput
): SearchProductsOutput {
  const serverLimit = Math.min(Math.max(input.limit ?? 3, 1), 3);
  const productsById = new Map(snapshot.products.map((p) => [p.product_id, p]));
  const required = Array.from(new Set(input.required_features ?? []));
  const preferred = Array.from(new Set(input.preferred_features ?? []));
  const excluded = Array.from(new Set(input.excluded_features ?? []));

  if (input.mount_type && !required.includes(input.mount_type)) {
    required.push(input.mount_type);
  }

  const matches: SearchCandidate[] = [];
  const unknownCandidates: Array<{ product: Product; variant: Variant; missing_fields: string[] }> =
    [];
  let totalScanned = 0;

  for (const variant of snapshot.variants) {
    const product = productsById.get(variant.product_id);
    if (!product || !product.active) continue;
    if (variant.stock_status === "out_of_stock") continue;

    // Filter at VARIANT category level (handles 26294477380:cu-sac correctly!)
    if (input.category && variant.category !== input.category) continue;
    totalScanned++;

    const missingFields: string[] = [];
    let hardEliminated = false;

    // 1. Hard budget check
    if (input.budget_amount_vnd !== null && input.budget_amount_vnd !== undefined && input.budget_operator) {
      if (variant.price_vnd === null) {
        missingFields.push("price_vnd");
      } else if (input.budget_operator === "lt") {
        if (!(variant.price_vnd < input.budget_amount_vnd)) hardEliminated = true;
      } else if (input.budget_operator === "lte") {
        if (!(variant.price_vnd <= input.budget_amount_vnd)) hardEliminated = true;
      } else if (input.budget_operator === "range") {
        const minVnd = input.budget_min_vnd ?? 0;
        if (!(variant.price_vnd >= minVnd && variant.price_vnd <= input.budget_amount_vnd)) {
          hardEliminated = true;
        }
      }
    }
    if (hardEliminated) continue;

    // 2. Excluded features check
    for (const ex of excluded) {
      const val = getFeatureValue(product, variant, ex);
      if (val === true) {
        hardEliminated = true;
        break;
      }
      if (val === null) {
        missingFields.push(ex);
      }
    }
    if (hardEliminated) continue;

    // 3. Required features check (unknown NEVER satisfies required!)
    const matchedFeatures: string[] = [];
    for (const req of required) {
      const val = getFeatureValue(product, variant, req);
      if (val === false) {
        hardEliminated = true;
        break;
      }
      if (val === null) {
        missingFields.push(req);
      } else {
        matchedFeatures.push(req);
      }
    }
    if (hardEliminated) continue;

    // 4. Stock check
    if (input.require_in_stock) {
      if (variant.stock_status !== "in_stock") {
        missingFields.push("stock_status");
      }
    }

    if (missingFields.length > 0) {
      unknownCandidates.push({ product, variant, missing_fields: missingFields });
      continue;
    }

    // Passed all hard filters! Compute soft preference score.
    let prefMatches = 0;
    for (const pref of preferred) {
      const val = getFeatureValue(product, variant, pref);
      if (val === true) {
        prefMatches++;
        if (!matchedFeatures.includes(pref)) matchedFeatures.push(pref);
      }
    }

    // Add factual verified highlights for card display
    if (variant.verified_features.remote === true && !matchedFeatures.includes("remote")) {
      matchedFeatures.push("remote");
    }
    if (variant.verified_features.clock === true && !matchedFeatures.includes("clock")) {
      matchedFeatures.push("clock");
    }

    const budgetDistance =
      input.preferred_budget_vnd && variant.price_vnd !== null
        ? Math.abs(variant.price_vnd - input.preferred_budget_vnd)
        : variant.price_vnd ?? Number.MAX_SAFE_INTEGER;

    const reasonParts: string[] = [];
    if (variant.price_vnd !== null) {
      if (input.budget_operator === "lt" && input.budget_amount_vnd) {
        reasonParts.push(`Giá ${formatVnd(variant.price_vnd)} (dưới ${formatVnd(input.budget_amount_vnd)})`);
      } else if (input.budget_operator === "lte" && input.budget_amount_vnd) {
        reasonParts.push(`Giá ${formatVnd(variant.price_vnd)} (trong mức tối đa ${formatVnd(input.budget_amount_vnd)})`);
      } else if (input.budget_operator === "range" && input.budget_amount_vnd) {
        reasonParts.push(
          `Giá ${formatVnd(variant.price_vnd)} (trong khoảng ${formatVnd(input.budget_min_vnd ?? 0)} - ${formatVnd(input.budget_amount_vnd)})`
        );
      } else if (input.preferred_budget_vnd) {
        reasonParts.push(`Giá ${formatVnd(variant.price_vnd)} (gần mức khoảng ${formatVnd(input.preferred_budget_vnd)})`);
      } else {
        reasonParts.push(`Giá ${formatVnd(variant.price_vnd)}`);
      }
    }
    for (const f of matchedFeatures) {
      const label = FEATURE_LABELS_VI[f];
      if (label) reasonParts.push(label);
    }
    if (variant.dimensions.length_cm) {
      reasonParts.push(`dài ${variant.dimensions.length_cm}cm`);
    }
    if (variant.verified_features.battery_mah) {
      reasonParts.push(`pin ${variant.verified_features.battery_mah}mAh`);
    }
    if (variant.stock_status === "unknown") {
      reasonParts.push("cần kiểm tra tồn kho");
    }

    matches.push({
      product,
      variant,
      matchedFeatures,
      score: prefMatches * 1_000_000_000 - budgetDistance,
      reason: reasonParts.join(", ")
    });
  }

  // Deterministic ranking: prefMatches desc -> budget distance asc -> variant_id asc
  matches.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return a.variant.variant_id.localeCompare(b.variant.variant_id);
  });

  // Prefer product diversity across the top 3 cards unless comparing variants of the same product
  const selected: SearchCandidate[] = [];
  if (input.allowSameProductVariants) {
    selected.push(...matches.slice(0, serverLimit));
  } else {
    const seenProducts = new Set<string>();
    const overflow: SearchCandidate[] = [];
    for (const cand of matches) {
      if (!seenProducts.has(cand.product.product_id)) {
        seenProducts.add(cand.product.product_id);
        selected.push(cand);
        if (selected.length >= serverLimit) break;
      } else {
        overflow.push(cand);
      }
    }
    while (selected.length < serverLimit && overflow.length > 0) {
      selected.push(overflow.shift()!);
    }
  }

  const status =
    selected.length > 0
      ? "matched"
      : unknownCandidates.length > 0
        ? "unknown_only"
        : "no_match";

  return {
    catalog_version: snapshot.catalog_version,
    matches: selected,
    unknown_candidates: unknownCandidates,
    total_scanned: totalScanned,
    status
  };
}

export interface ProductDetailsResult {
  catalog_version: string;
  items: Array<{
    product: Product;
    variant: Variant;
  }>;
  not_found_ids: string[];
}

/**
 * Read-only Tool 2: get_product_details
 * Server-capped to max 6 IDs per call.
 */
export function getProductDetails(
  snapshot: CatalogSnapshot,
  input: { product_ids?: string[]; variant_ids?: string[] }
): ProductDetailsResult {
  const productsById = new Map(snapshot.products.map((p) => [p.product_id, p]));
  const variantsById = new Map(snapshot.variants.map((v) => [v.variant_id, v]));
  const items: Array<{ product: Product; variant: Variant }> = [];
  const notFound: string[] = [];
  const seen = new Set<string>();

  for (const vid of (input.variant_ids ?? []).slice(0, 6)) {
    const v = variantsById.get(vid);
    const p = v ? productsById.get(v.product_id) : undefined;
    if (v && p && !seen.has(v.variant_id)) {
      seen.add(v.variant_id);
      items.push({ product: p, variant: v });
    } else if (!v) {
      notFound.push(vid);
    }
  }

  for (const pid of (input.product_ids ?? []).slice(0, 6)) {
    const p = productsById.get(pid);
    if (!p) {
      notFound.push(pid);
      continue;
    }
    const pVariants = snapshot.variants.filter((v) => v.product_id === pid);
    for (const v of pVariants) {
      if (!seen.has(v.variant_id)) {
        seen.add(v.variant_id);
        items.push({ product: p, variant: v });
      }
    }
  }

  return {
    catalog_version: snapshot.catalog_version,
    items,
    not_found_ids: notFound
  };
}

export function describeStockStatus(status: StockStatus): string {
  switch (status) {
    case "in_stock":
      return "còn hàng";
    case "out_of_stock":
      return "hết hàng";
    default:
      return "chưa rõ tồn kho (cần kiểm tra với shop)";
  }
}
