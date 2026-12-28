import crypto from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import type { CatalogSnapshot, Product, ProductCategory, Variant, VerifiedFeatures } from "../../contracts/index.js";
import type { FreshnessConfig } from "./types.js";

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

export interface RawFeedPayload {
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
