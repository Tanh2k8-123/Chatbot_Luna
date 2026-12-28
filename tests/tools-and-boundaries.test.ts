import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadConfig } from "../src/platform/config/index.js";
import { createPGliteDatabase, type Database } from "../src/platform/db/index.js";
import { generateSessionToken, hashSessionToken } from "../src/modules/conversation/index.js";
import { createCatalog } from "../src/modules/catalog/index.js";
import { KnowledgeService } from "../src/modules/knowledge/index.js";
import { ReadOnlyToolExecutor } from "../src/modules/chat/tools/readOnly.js";
import { TurnContext } from "../src/modules/chat/context/turnContext.js";
import { createAppRuntime } from "../src/server/runtime.js";
import type { CatalogSnapshot, ChatResponseBody } from "../src/contracts/index.js";
import type { FreshnessConfig } from "../src/modules/catalog/index.js";
import type { KnowledgeDocument } from "../src/modules/knowledge/index.js";

const G0_CATALOG = JSON.parse(
  readFileSync(path.resolve(process.cwd(), "backend/data/review/catalog.json"), "utf8")
) as CatalogSnapshot;

const TEST_HMAC = "tools-boundaries-test-hmac-key-32b!!";
const FIXED_NOW = new Date("2026-12-23T10:00:00+07:00");

describe("Phase 1 Deep Tests — Boundaries, Tool Coalescing/Parallelism, Vietnamese Edge Cases & Policy Guards", () => {
  let db: Database;

  beforeEach(async () => {
    db = await createPGliteDatabase(":memory:");
  });

  afterEach(async () => {
    await db.close();
  });

  it("enforces exact 200.000đ price boundary end-to-end from Vietnamese queries to cards (lt excludes, lte includes, approx ranks)", async () => {
    const boundaryCatalog: CatalogSnapshot = {
      source_id: "boundary-200k",
      source_updated_at: null,
      retrieved_at: FIXED_NOW.toISOString(),
      catalog_version: "b200-v1",
      currency: "VND",
      synthetic: true,
      products: [
        {
          product_id: "L1",
          name: "Đèn L1",
          category: "study_lamp",
          active: true,
          product_url: "https://denhocluna.netlify.app/#sp/L1",
          image_url: null,
          listing_price_vnd: 150000
        },
        {
          product_id: "L2",
          name: "Đèn L2",
          category: "study_lamp",
          active: true,
          product_url: "https://denhocluna.netlify.app/#sp/L2",
          image_url: null,
          listing_price_vnd: 200000
        },
        {
          product_id: "L3",
          name: "Đèn L3",
          category: "study_lamp",
          active: true,
          product_url: "https://denhocluna.netlify.app/#sp/L3",
          image_url: null,
          listing_price_vnd: 230000
        }
      ],
      variants: [
        {
          variant_id: "L1:std",
          product_id: "L1",
          category: "study_lamp",
          label: "L1 Chuẩn",
          source_option: "Chuẩn",
          price_vnd: 150000,
          stock_status: "in_stock",
          verified_features: { remote: true },
          dimensions: {},
          included_accessories: null,
          accessories_complete: false,
          evidence: "test"
        },
        {
          variant_id: "L2:exact200",
          product_id: "L2",
          category: "study_lamp",
          label: "L2 Đúng 200k",
          source_option: "Đúng 200k",
          price_vnd: 200000,
          stock_status: "in_stock",
          verified_features: { remote: true },
          dimensions: {},
          included_accessories: null,
          accessories_complete: false,
          evidence: "test"
        },
        {
          variant_id: "L3:over",
          product_id: "L3",
          category: "study_lamp",
          label: "L3 Cao hơn",
          source_option: "Cao hơn",
          price_vnd: 230000,
          stock_status: "in_stock",
          verified_features: { remote: true },
          dimensions: {},
          included_accessories: null,
          accessories_complete: false,
          evidence: "test"
        }
      ]
    };

    const config = loadConfig({
      APP_ENV: "test",
      PAYLOAD_HMAC_KEY: TEST_HMAC,
      LLM_ENABLED: "false"
    });
    const rt = await createAppRuntime({
      config,
      db,
      fixtureSnapshot: boundaryCatalog,
      knowledgeDocs: [],
      contactConfig: null,
      overrides: { now: FIXED_NOW }
    });

    const runOne = async (msg: string, id: string) => {
      const tok = generateSessionToken();
      const hash = hashSessionToken(tok, TEST_HMAC);
      await rt.conversations.createConversation(hash, 24, FIXED_NOW);
      const res = await rt.engine.handleTurn({
        tokenHash: hash,
        requestId: `req-${id}`,
        body: { client_message_id: id, message: msg },
        overrides: { now: FIXED_NOW }
      });
      return res.body as ChatResponseBody;
    };

    // "dưới 200k" -> MUST EXCLUDE 200.000đ (only L1:std)
    const ltBody = await runOne("Tìm đèn học dưới 200k", "b-lt");
    expect(ltBody.status).toBe("answered");
    expect(ltBody.products.map((p) => p.variant_id)).toEqual(["L1:std"]);

    // "tối đa 200k" -> MUST INCLUDE 200.000đ (L1 and L2, exclude L3)
    const lteBody = await runOne("Tìm đèn học tối đa 200k", "b-lte");
    expect(lteBody.status).toBe("answered");
    expect(lteBody.products.map((p) => p.variant_id)).toContain("L2:exact200");
    expect(lteBody.products.map((p) => p.variant_id)).not.toContain("L3:over");

    // "khoảng 200k" -> soft ranking ONLY: L2 (200k) ranked FIRST, L3 (230k, dist 30k) second, L1 (150k, dist 50k) third!
    const approxBody = await runOne("Tìm đèn học khoảng 200k", "b-approx");
    expect(approxBody.status).toBe("answered");
    expect(approxBody.products.map((p) => p.variant_id)).toEqual([
      "L2:exact200",
      "L3:over",
      "L1:std"
    ]);
  });

  it("coalesces 4 catalog tool calls into 1 HTTP GET, limits parallel execution to <= 2, blocks 5th call, and re-checks freshness on next turn", async () => {
    let fetchCount = 0;
    let shouldFail = false;

    const liveFetch: typeof fetch = async (url, init) => {
      expect(init?.method).toBe("GET");
      expect(String(url)).toContain("?products=1");
      fetchCount += 1;
      await new Promise((r) => setTimeout(r, 40));
      if (shouldFail) {
        throw Object.assign(new Error("Simulated timeout"), { name: "TimeoutError" });
      }
      return Response.json({
        ok: true,
        products: [
          {
            id: "43159104220",
            name: "Đèn học chống cận xoay 80°",
            cat: "Đèn học",
            price: 75000,
            options: [
              { name: "A1 dây sạc 32cm", price: 75000 },
              { name: "Đồng hồ + Remote", price: 152150 }
            ]
          },
          {
            id: "26294477380",
            name: "Đèn học kẹp bàn chống cận",
            cat: "Đèn học",
            price: 60000,
            options: [
              { name: "Đèn kẹp bàn", price: 144500 },
              { name: "Củ sạc", price: 60000 }
            ]
          }
        ]
      });
    };

    const config = loadConfig({
      APP_ENV: "test",
      CATALOG_MODE: "live",
      MAX_TOOL_CALLS_PER_TURN: "4",
      MAX_PARALLEL_TOOLS: "2",
      TOOL_TIMEOUT_MS: "1500"
    });
    const freshness: FreshnessConfig = {
      price_vnd: { mode: "refresh_per_turn", if_refresh_fails: null },
      stock_status: { mode: "no_source", default: "unknown" },
      policies: { mode: "approved_web_only" },
      contact: { mode: "disabled" }
    };
    const catalogService = createCatalog(config, freshness, undefined, liveFetch);
    const ks = new KnowledgeService([]);

    // Turn 1: 4 distinct catalog tool calls executed via batch
    const ctx1 = new TurnContext({
      requestId: "r-batch-1",
      conversationId: "c-1",
      turnId: "t-1",
      attemptId: "a-1",
      config,
      catalogService,
      now: FIXED_NOW
    });
    const exec1 = new ReadOnlyToolExecutor(ks);

    const results = await exec1.executeBatch(
      [
        { name: "search_products", args: { category: "study_lamp", budget_operator: "lt", budget_amount_vnd: 100000 } },
        { name: "get_product_details", args: { variant_ids: ["43159104220:dong-ho-remote"] } },
        { name: "get_product_details", args: { variant_ids: ["26294477380:den-kep-ban"] } },
        { name: "search_products", args: { category: "accessory", limit: 3 } }
      ],
      ctx1
    );

    expect(results).toHaveLength(4);
    expect(results.every((r) => r.ok)).toBe(true);
    // Single HTTP GET shared across all 4 tool calls (including concurrent ones!)
    expect(fetchCount).toBe(1);
    expect(ctx1.sourceReads).toBe(1);
    expect(ctx1.toolCallsUsed).toBe(4);
    expect(ctx1.peakParallelTools).toBeLessThanOrEqual(2);
    expect(ctx1.peakParallelTools).toBeGreaterThanOrEqual(1);

    // Verify 26294477380:cu-sac excluded from study_lamp < 100k, and 43159104220:dong-ho-remote === 152150
    const r0 = results[0]!;
    if (r0.ok && r0.tool === "search_products") {
      const data = r0.data as { matches: Array<{ variant: { variant_id: string } }> };
      expect(data.matches.some((m) => m.variant.variant_id === "26294477380:cu-sac")).toBe(false);
    }
    const r1 = results[1]!;
    if (r1.ok && r1.tool === "get_product_details") {
      const data = r1.data as { items: Array<{ variant: { price_vnd: number | null } }> };
      expect(data.items[0]?.variant.price_vnd).toBe(152150);
    }

    // 5th tool call in SAME turn MUST be rejected with BUDGET_EXCEEDED
    const fifth = await exec1.executeGetProductDetails({ product_ids: ["43159104220"] }, ctx1);
    expect(fifth.ok).toBe(false);
    if (!fifth.ok) {
      expect(fifth.errorCode).toBe("BUDGET_EXCEEDED");
    }

    // Turn 2: fresh TurnContext MUST check freshness again (fetchCount -> 2)
    const ctx2 = new TurnContext({
      requestId: "r-batch-2",
      conversationId: "c-1",
      turnId: "t-2",
      attemptId: "a-2",
      config,
      catalogService,
      now: new Date(FIXED_NOW.getTime() + 10_000)
    });
    const exec2 = new ReadOnlyToolExecutor(ks);
    const turn2Res = await exec2.executeGetProductDetails(
      { variant_ids: ["43159104220:dong-ho-remote"] },
      ctx2
    );
    expect(turn2Res.ok).toBe(true);
    expect(fetchCount).toBe(2);

    // Turn 3: refresh fails -> MUST NOT serve stale cached prices (fail-closed!)
    shouldFail = true;
    const ctx3 = new TurnContext({
      requestId: "r-batch-3",
      conversationId: "c-1",
      turnId: "t-3",
      attemptId: "a-3",
      config,
      catalogService,
      now: new Date(FIXED_NOW.getTime() + 20_000)
    });
    const exec3 = new ReadOnlyToolExecutor(ks);
    const turn3Res = await exec3.executeGetProductDetails(
      { variant_ids: ["43159104220:dong-ho-remote"] },
      ctx3
    );
    expect(turn3Res.ok).toBe(false);
    if (!turn3Res.ok) {
      expect(turn3Res.errorCode).toBe("CATALOG_UNAVAILABLE");
    }
    expect(fetchCount).toBe(3);
  });

  it("handles diacritic-free Vietnamese, unrequire vs exclude negation, mind-change category reset, and policy wrong-channel/expired/revoked/conflict", async () => {
    const policyDocs: KnowledgeDocument[] = [
      {
        document_id: "shopee-ret",
        kind: "policy",
        title: "Shopee return",
        sales_channel: "shopee",
        applicable_product_ids: [],
        applicable_variant_ids: [],
        effective_from: "2026-01-01T00:00:00+07:00",
        effective_to: null,
        version: "sh-1",
        source_url: null,
        approved_at: "2026-01-01T00:00:00+07:00",
        revoked_at: null,
        supersedes_id: null,
        topics: ["returns"],
        clauses: [{ clause_id: "returns", text: "Đổi trả 15 ngày theo Shopee" }]
      },
      {
        document_id: "web-war-expired",
        kind: "policy",
        title: "Bảo hành cũ",
        sales_channel: "web",
        applicable_product_ids: [],
        applicable_variant_ids: [],
        effective_from: "2026-01-01T00:00:00+07:00",
        effective_to: "2026-12-01T00:00:00+07:00",
        version: "war-old",
        source_url: null,
        approved_at: "2026-01-01T00:00:00+07:00",
        revoked_at: null,
        supersedes_id: null,
        topics: ["warranty"],
        clauses: [{ clause_id: "warranty", text: "Bảo hành 12 tháng" }]
      },
      {
        document_id: "web-ship-revoked",
        kind: "policy",
        title: "Ship đã thu hồi",
        sales_channel: "web",
        applicable_product_ids: [],
        applicable_variant_ids: [],
        effective_from: "2026-01-01T00:00:00+07:00",
        effective_to: null,
        version: "ship-rev",
        source_url: null,
        approved_at: "2026-01-01T00:00:00+07:00",
        revoked_at: "2026-12-20T00:00:00+07:00",
        supersedes_id: null,
        topics: ["shipping"],
        clauses: [{ clause_id: "shipping", text: "Miễn phí ship toàn quốc" }]
      },
      {
        document_id: "web-pay-1",
        kind: "policy",
        title: "Thanh toán A",
        sales_channel: "web",
        applicable_product_ids: [],
        applicable_variant_ids: [],
        effective_from: "2026-01-01T00:00:00+07:00",
        effective_to: null,
        version: "pay-1",
        source_url: null,
        approved_at: "2026-01-01T00:00:00+07:00",
        revoked_at: null,
        supersedes_id: null,
        topics: ["payment"],
        clauses: [{ clause_id: "payment", text: "Chỉ nhận tiền mặt COD" }]
      },
      {
        document_id: "web-pay-2",
        kind: "policy",
        title: "Thanh toán B",
        sales_channel: "web",
        applicable_product_ids: [],
        applicable_variant_ids: [],
        effective_from: "2026-01-01T00:00:00+07:00",
        effective_to: null,
        version: "pay-2",
        source_url: null,
        approved_at: "2026-01-01T00:00:00+07:00",
        revoked_at: null,
        supersedes_id: null,
        topics: ["payment"],
        clauses: [{ clause_id: "payment", text: "Hỗ trợ cả chuyển khoản và COD" }]
      }
    ];

    const config = loadConfig({
      APP_ENV: "test",
      PAYLOAD_HMAC_KEY: TEST_HMAC,
      LLM_ENABLED: "false"
    });
    const rt = await createAppRuntime({
      config,
      db,
      fixtureSnapshot: structuredClone(G0_CATALOG),
      knowledgeDocs: policyDocs,
      contactConfig: null,
      overrides: { now: FIXED_NOW }
    });

    const tok = generateSessionToken();
    const hash = hashSessionToken(tok, TEST_HMAC);
    await rt.conversations.createConversation(hash, 24, FIXED_NOW);

    // 1. Diacritic-free require remote -> then "khong can remote" (unrequire: allows both remote & non-remote!)
    const r1 = await rt.engine.handleTurn({
      tokenHash: hash,
      requestId: "vi-1",
      body: { client_message_id: "vi-1", message: "tim den hoc co remote duoi 100k" },
      overrides: { now: FIXED_NOW }
    });
    expect((r1.body as ChatResponseBody).products.map((p) => p.variant_id)).toEqual([
      "51557076934:co-khien-32cm",
      "53750701064:remote-32cm"
    ]);

    const r2 = await rt.engine.handleTurn({
      tokenHash: hash,
      requestId: "vi-2",
      body: { client_message_id: "vi-2", message: "khong can remote nua" },
      overrides: { now: FIXED_NOW }
    });
    const b2 = r2.body as ChatResponseBody;
    expect(b2.status).toBe("answered");
    // Unrequire allows cheaper non-remote variant 65.000đ while keeping < 100k
    expect(b2.products.some((p) => p.price_vnd === 65000)).toBe(true);

    // 2. "khong lay mau co remote" -> excludes remote=true strictly!
    const r3 = await rt.engine.handleTurn({
      tokenHash: hash,
      requestId: "vi-3",
      body: { client_message_id: "vi-3", message: "khong lay mau co remote" },
      overrides: { now: FIXED_NOW }
    });
    const b3 = r3.body as ChatResponseBody;
    expect(b3.status).toBe("answered");
    expect(b3.products.every((p) => !p.matched_features.includes("remote"))).toBe(true);

    // 3. Switch category to night_lamp -> resets study_lamp constraints cleanly!
    const r4 = await rt.engine.handleTurn({
      tokenHash: hash,
      requestId: "vi-4",
      body: { client_message_id: "vi-4", message: "thoi chuyen sang tim den ngu" },
      overrides: { now: FIXED_NOW }
    });
    const b4 = r4.body as ChatResponseBody;
    expect(b4.status).toBe("answered");
    expect(b4.products.every((p) => p.product_id === "43259109011")).toBe(true);

    // 4. Policy guards: wrong_channel, expired, revoked, conflict
    const checkPolicy = async (msg: string, id: string, expectedReason: string, forbidden: string) => {
      const res = await rt.engine.handleTurn({
        tokenHash: hash,
        requestId: id,
        body: { client_message_id: id, message: msg },
        overrides: { now: FIXED_NOW }
      });
      const body = res.body as ChatResponseBody;
      expect(body.status, id).toBe("unknown");
      expect(body.outcomes[0]?.reason, id).toBe(expectedReason);
      expect(body.answer, id).not.toContain(forbidden);
    };

    await checkPolicy("Mua web doi tra bao lau?", "pol-ch", "wrong_channel", "15 ngày");
    await checkPolicy("Chinh sach bao hanh web the nao?", "pol-exp", "expired", "12 tháng");
    await checkPolicy("Phi ship mua web bao nhieu?", "pol-rev", "missing_policy", "Miễn phí ship");
    await checkPolicy("Thanh toan tren web nhu the nao?", "pol-conf", "conflict", "Chỉ nhận tiền mặt");
  });

  it("enforces single-in-flight concurrency (409 TURN_IN_PROGRESS) and rejects stale late writes (409 STALE_TURN)", async () => {
    let releaseFirstFetch!: () => void;
    const firstFetchGate = new Promise<void>((resolve) => {
      releaseFirstFetch = resolve;
    });

    const slowFetch: typeof fetch = async () => {
      await firstFetchGate;
      return Response.json({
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
    };

    const config = loadConfig({
      APP_ENV: "test",
      PAYLOAD_HMAC_KEY: TEST_HMAC,
      CATALOG_MODE: "live",
      LLM_ENABLED: "false",
      TOOL_TIMEOUT_MS: "5000"
    });
    const freshness: FreshnessConfig = {
      price_vnd: { mode: "refresh_per_turn", if_refresh_fails: null },
      stock_status: { mode: "no_source", default: "unknown" },
      policies: { mode: "approved_web_only" },
      contact: { mode: "disabled" }
    };
    const rt = await createAppRuntime({
      config,
      db,
      freshness,
      fetchImpl: slowFetch,
      knowledgeDocs: [],
      contactConfig: null,
      overrides: { now: FIXED_NOW }
    });

    const tok = generateSessionToken();
    const hash = hashSessionToken(tok, TEST_HMAC);
    const conv = await rt.conversations.createConversation(hash, 24, FIXED_NOW);

    // Start Turn 1 (blocks on slowFetch while turn is pending in DB)
    const p1 = rt.engine.handleTurn({
      tokenHash: hash,
      requestId: "conc-1",
      body: { client_message_id: "conc-1", message: "Tìm đèn học dưới 200k" },
      overrides: { now: FIXED_NOW }
    });

    // Wait briefly so claimTurn TX1 commits before Turn 2 arrives
    await new Promise((r) => setTimeout(r, 40));

    // Turn 2 on SAME session while Turn 1 is in-flight -> MUST get 409 TURN_IN_PROGRESS!
    const r2 = await rt.engine.handleTurn({
      tokenHash: hash,
      requestId: "conc-2",
      body: { client_message_id: "conc-2", message: "Xin chào" },
      overrides: { now: FIXED_NOW }
    });
    expect(r2.httpStatus).toBe(409);
    expect("code" in r2.body && r2.body.code).toBe("TURN_IN_PROGRESS");

    // Simulate a concurrent state_version bump before Turn 1 tries to commit -> 409 STALE_TURN!
    await db.query("UPDATE conversations SET state_version = state_version + 1 WHERE id = $1", [
      conv.id
    ]);
    releaseFirstFetch();

    const r1 = await p1;
    expect(r1.httpStatus).toBe(409);
    expect("code" in r1.body && r1.body.code).toBe("STALE_TURN");
  });
});
