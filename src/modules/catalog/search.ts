import type { BudgetOperator, CatalogSnapshot, Product, ProductCategory, StockStatus, Variant } from "../../contracts/index.js";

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
