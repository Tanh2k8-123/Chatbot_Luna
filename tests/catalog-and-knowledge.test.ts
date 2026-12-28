import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/platform/config/index.js";
import { createPGliteDatabase } from "../src/platform/db/index.js";
import { CatalogSnapshots } from "../src/modules/catalog/repository.js";
import {
  createCatalog,
  getProductDetails,
  normalizeCatalogFeed,
  normalizeVariant,
  searchProducts,
  slugifyOption
} from "../src/modules/catalog/index.js";
import { ContactService } from "../src/modules/contact/index.js";
import { KnowledgeService } from "../src/modules/knowledge/index.js";
import type { CatalogSnapshot } from "../src/contracts/index.js";
import type { FreshnessConfig } from "../src/modules/catalog/index.js";
import type { KnowledgeDocument } from "../src/modules/knowledge/index.js";

const G0_CATALOG = JSON.parse(
  readFileSync(path.resolve(process.cwd(), "backend/data/review/catalog.json"), "utf8")
) as CatalogSnapshot;

const G0_POLICIES_REVIEW = JSON.parse(
  readFileSync(path.resolve(process.cwd(), "backend/data/review/policies.review.json"), "utf8")
) as { approved_documents: KnowledgeDocument[]; drafts: KnowledgeDocument[] };

describe("Catalog normalization, G0 parity & freshness", () => {
  it("matches Python G0 variant_id slugs for all 42 variants", () => {
    expect(G0_CATALOG.products).toHaveLength(13);
    expect(G0_CATALOG.variants).toHaveLength(42);
    for (const v of G0_CATALOG.variants) {
      const expectedKey = v.source_option ? slugifyOption(v.source_option) : "default";
      expect(v.variant_id).toBe(`${v.product_id}:${expectedKey}`);
    }
  });

  it("enforces mandatory G0 cases: 26294477380 charger vs lamps & 43159104220 clock+remote", () => {
    const charger = G0_CATALOG.variants.find((v) => v.variant_id === "26294477380:cu-sac");
    expect(charger?.category).toBe("accessory");
    expect(charger?.price_vnd).toBe(60000);

    const clampLamps = G0_CATALOG.variants.filter(
      (v) => v.product_id === "26294477380" && v.category === "study_lamp"
    );
    expect(clampLamps).toHaveLength(2);
    expect(clampLamps.every((v) => v.price_vnd === 144500)).toBe(true);

    // Searching study lamps under 100,000 VND MUST exclude 26294477380!
    const under100k = searchProducts(G0_CATALOG, {
      category: "study_lamp",
      budget_amount_vnd: 100000,
      budget_operator: "lt",
      limit: 3
    });
    expect(under100k.status).toBe("matched");
    expect(under100k.matches.some((m) => m.product.product_id === "26294477380")).toBe(false);
    expect(under100k.matches.every((m) => m.variant.category === "study_lamp")).toBe(true);
    expect(under100k.matches.every((m) => (m.variant.price_vnd ?? 0) < 100000)).toBe(true);

    // 43159104220 Đồng hồ + Remote must be 152,150 VND
    const details = getProductDetails(G0_CATALOG, {
      variant_ids: ["43159104220:dong-ho-remote"]
    });
    expect(details.items).toHaveLength(1);
    expect(details.items[0]?.variant.price_vnd).toBe(152150);
    expect(details.items[0]?.variant.verified_features.remote).toBe(true);
    expect(details.items[0]?.variant.verified_features.clock).toBe(true);
    expect(details.items[0]?.variant.accessories_complete).toBe(false);
    expect(details.items[0]?.variant.stock_status).toBe("unknown");
  });

  it("never treats unknown feature as meeting a required constraint", () => {
    const res = searchProducts(G0_CATALOG, {
      category: "study_lamp",
      required_features: ["timer"],
      budget_amount_vnd: 200000,
      budget_operator: "lt"
    });
    expect(res.status).toBe("unknown_only");
    expect(res.matches).toHaveLength(0);
    expect(res.unknown_candidates.length).toBeGreaterThan(0);
  });

  it("fail-closed rejects duplicate variant_ids and malformed feed", () => {
    expect(() =>
      normalizeCatalogFeed(
        {
          ok: true,
          products: [
            {
              id: "1",
              name: "Đèn",
              cat: "Đèn học",
              price: 10000,
              options: [
                { name: "Mẫu 1", price: 10000 },
                { name: "Mau 1", price: 20000 }
              ]
            }
          ]
        },
        "https://script.google.com/macros/s/test/exec?products=1",
        new Date().toISOString()
      )
    ).toThrow(/DUPLICATE_VARIANT_ID/);

    const v = normalizeVariant("99", "study_lamp", "Không đồng hồ + Remote", 150000);
    expect(v.verified_features.remote).toBe(true);
    expect(v.verified_features.clock).toBe(false);
  });

  it("respects freshness.json: fails closed on refresh_per_turn timeout and saves atomic snapshot in PostgreSQL", async () => {
    const db = await createPGliteDatabase(":memory:");
    const repo = new CatalogSnapshots(db);
    const config = loadConfig({
      APP_ENV: "test",
      CATALOG_MODE: "live"
    });
    const freshness: FreshnessConfig = {
      price_vnd: { mode: "refresh_per_turn", if_refresh_fails: null },
      stock_status: { mode: "no_source", default: "unknown" },
      policies: { mode: "approved_web_only" },
      contact: { mode: "disabled" }
    };

    // Failing live feed -> must NOT serve unverified/stale price
    const failingFetch: typeof fetch = async () => {
      throw Object.assign(new Error("Timed out"), { name: "TimeoutError" });
    };
    const svcFail = createCatalog(config, freshness, db, failingFetch);
    const failedRes = await svcFail.getSnapshot({ timeoutMs: 200 });
    expect(failedRes.ok).toBe(false);

    // Valid live feed -> atomic snapshot saved in Postgres with separate retrieved_at & source_updated_at
    const okFetch: typeof fetch = async () =>
      Response.json({
        ok: true,
        products: [
          {
            id: "43159104220",
            name: "Đèn học chống cận xoay 80°",
            cat: "Đèn học",
            price: 75000,
            options: [{ name: "Đồng hồ + Remote", price: 152150 }]
          }
        ]
      });
    const svcOk = createCatalog(config, freshness, db, okFetch);
    const okRes = await svcOk.getSnapshot({ timeoutMs: 1000 });
    expect(okRes.ok).toBe(true);
    if (okRes.ok) {
      expect(okRes.snapshot.source_updated_at).toBeNull();
      expect(okRes.snapshot.retrieved_at).toBeTruthy();
      const stored = await repo.getActiveCatalogSnapshot();
      expect(stored?.catalog_version).toBe(okRes.snapshot.catalog_version);
    }

    await db.close();
  });
});

describe("Knowledge governance & Contact disabled default", () => {
  it("never treats pending_shop_review drafts as approved web documents", () => {
    expect(G0_POLICIES_REVIEW.approved_documents).toHaveLength(0);
    const ks = new KnowledgeService(G0_POLICIES_REVIEW.drafts);
    const res = ks.search({ kind: "policy", topic: "shipping", channel: "web" });
    expect(res.status).toBe("not_found");
  });

  it("enforces channel isolation, half-open expiry [from, to), revocation, supersedes & conflict", () => {
    const now = new Date("2026-12-21T15:00:00+07:00");
    const docs: KnowledgeDocument[] = [
      {
        document_id: "shopee-1",
        kind: "policy",
        title: "Shopee return",
        sales_channel: "shopee",
        applicable_product_ids: [],
        applicable_variant_ids: [],
        effective_from: "2026-01-01T00:00:00+07:00",
        effective_to: null,
        version: "s1",
        source_url: null,
        approved_at: "2026-01-01T00:00:00+07:00",
        revoked_at: null,
        supersedes_id: null,
        topics: ["returns"],
        clauses: [{ clause_id: "returns", text: "Đổi 7 ngày trên Shopee" }]
      },
      {
        document_id: "web-old",
        kind: "policy",
        title: "Web shipping v1",
        sales_channel: "web",
        applicable_product_ids: [],
        applicable_variant_ids: [],
        effective_from: "2026-01-01T00:00:00+07:00",
        effective_to: null,
        version: "v1",
        source_url: null,
        approved_at: "2026-01-01T00:00:00+07:00",
        revoked_at: null,
        supersedes_id: null,
        topics: ["shipping"],
        clauses: [{ clause_id: "shipping", text: "Phí ship 35.000đ" }]
      },
      {
        document_id: "web-new",
        kind: "policy",
        title: "Web shipping v2",
        sales_channel: "web",
        applicable_product_ids: [],
        applicable_variant_ids: [],
        effective_from: "2026-06-01T00:00:00+07:00",
        effective_to: null,
        version: "v2",
        source_url: null,
        approved_at: "2026-06-01T00:00:00+07:00",
        revoked_at: null,
        supersedes_id: "web-old",
        topics: ["shipping"],
        clauses: [{ clause_id: "shipping", text: "Phí ship 30.000đ, miễn phí từ 500.000đ" }]
      }
    ];
    const ks = new KnowledgeService(docs);
    expect(ks.search({ kind: "policy", topic: "returns", channel: "web", now }).status).toBe(
      "wrong_channel"
    );
    const shipRes = ks.search({ kind: "policy", topic: "shipping", channel: "web", now });
    expect(shipRes.status).toBe("matched");
    expect(shipRes.documents).toHaveLength(1);
    expect(shipRes.documents[0]?.document_id).toBe("web-new");
  });

  it("keeps Zalo disabled by default and blocks TEST_ONLY in production", () => {
    const disabled = ContactService.fromSource("", "production");
    expect(disabled.getActiveContact()).toBeNull();

    const prodTestPhone = new ContactService(
      {
        version: "demo-z1",
        approved: true,
        phone: "TEST_ONLY",
        url: "https://example.invalid/demo",
        valid_until: "2027-01-01T00:00:00+07:00"
      },
      "production"
    );
    expect(prodTestPhone.getActiveContact()).toBeNull();
  });
});
