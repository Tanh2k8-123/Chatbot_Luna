import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadConfig } from "../src/platform/config/index.js";
import { createPGliteDatabase, type Database } from "../src/platform/db/index.js";
import { QuotaLedger } from "../src/platform/llm/repository.js";
import { generateSessionToken, hashSessionToken } from "../src/modules/conversation/index.js";
import { redactPii } from "../src/platform/privacy/index.js";
import { createAppRuntime } from "../src/server/runtime.js";
import type { CatalogSnapshot } from "../src/contracts/index.js";

const MINI_CATALOG: CatalogSnapshot = {
  source_id: "test-fixture",
  source_updated_at: null,
  retrieved_at: "2026-12-21T15:00:00+07:00",
  catalog_version: "demo-1",
  currency: "VND",
  synthetic: true,
  products: [
    {
      product_id: "A",
      name: "Đèn A",
      category: "study_lamp",
      active: true,
      product_url: "https://denhocluna.netlify.app/#sp/A",
      image_url: null,
      listing_price_vnd: 149000
    }
  ],
  variants: [
    {
      variant_id: "A-S",
      product_id: "A",
      category: "study_lamp",
      label: "Đèn A bản thường",
      source_option: "Bản thường",
      price_vnd: 149000,
      stock_status: "in_stock",
      verified_features: { remote: false },
      dimensions: {},
      included_accessories: ["dây USB"],
      accessories_complete: true,
      evidence: "fixture"
    },
    {
      variant_id: "A-R",
      product_id: "A",
      category: "study_lamp",
      label: "Đèn A bản remote",
      source_option: "Bản remote",
      price_vnd: 189000,
      stock_status: "unknown",
      verified_features: { remote: true },
      dimensions: {},
      included_accessories: ["dây USB"],
      accessories_complete: false,
      evidence: "fixture"
    }
  ]
};

describe("FPT DeepSeek mock contract, PII redaction, error recovery & shared PostgreSQL quota", () => {
  let db: Database;

  beforeEach(async () => {
    db = await createPGliteDatabase(":memory:");
  });

  afterEach(async () => {
    await db.close();
  });

  it("redacts phone, email, order ID, address & secret while preserving catalog product IDs", () => {
    const preserved = new Set(["43159104220"]);
    const res = redactPii(
      "Đơn #TEST-1234, SĐT 0900000000, email me@example.invalid, số 12 đường Láng, Bearer secret12345. Mẫu 43159104220 giá 152.150đ",
      preserved
    );
    expect(res.hadPii).toBe(true);
    expect(res.redacted).not.toContain("TEST-1234");
    expect(res.redacted).not.toContain("0900000000");
    expect(res.redacted).not.toContain("me@example.invalid");
    expect(res.redacted).not.toContain("secret12345");
    expect(res.redacted).toContain("43159104220");
    expect(res.redacted).toContain("152.150đ");
  });

  it("handles FPT 429 Retry-After without waiting, rejects invalid JSON/unknown tool, retries transient 503 once & enforces quota", async () => {
    const config = loadConfig({
      APP_ENV: "test",
      PAYLOAD_HMAC_KEY: "test-hmac-key-for-fpt-suite-32bytes",
      LLM_ENABLED: "true",
      LLM_API_KEY: "mock-only-not-real-key",
      LLM_SYNTHESIS_ENABLED: "true",
      DAILY_REQUEST_LIMIT: "10",
      LLM_RPM_BUDGET: "10"
    });

    // 1) 429 with Retry-After: 60 -> fast 503 MODEL_UNAVAILABLE without sleeping 60s
    let calls429 = 0;
    const runtime429 = await createAppRuntime({
      config,
      db,
      fixtureSnapshot: MINI_CATALOG,
      knowledgeDocs: [],
      contactConfig: null,
      overrides: { forceLlmAnalyze: true },
      llmFetchImpl: async (url, init) => {
        calls429++;
        expect(String(url)).toBe("https://token-api.fpt.ai/v1/chat/completions");
        const parsed = JSON.parse(String(init?.body));
        expect(parsed.model).toBe("DeepSeek-V4.1-Flash-1214");
        expect(parsed.stream).toBe(false);
        expect(parsed.chat_template_kwargs.thinking).toBe(false);
        expect(parsed.response_format.type).toBe("json_schema");
        return new Response(JSON.stringify({ error: "rate_limited" }), {
          status: 429,
          headers: { "Retry-After": "60" }
        });
      }
    });

    const tok1 = generateSessionToken();
    const hash1 = hashSessionToken(tok1, config.payloadHmacKey);
    await runtime429.conversations.createConversation(hash1, 24);
    const t0 = performance.now();
    const r429 = await runtime429.engine.handleTurn({
      tokenHash: hash1,
      requestId: "req-429",
      body: { client_message_id: "m-429", message: "Mình đang phân vân chưa biết chọn sao" },
      overrides: { forceLlmAnalyze: true }
    });
    expect(r429.httpStatus).toBe(503);
    expect("code" in r429.body && r429.body.code).toBe("MODEL_UNAVAILABLE");
    expect(calls429).toBe(1);
    expect(performance.now() - t0).toBeLessThan(2000);

    // 2) Invalid JSON / unknown tool -> discarded immediately, 1 call, NEVER retried identically
    let callsBad = 0;
    const runtimeBad = await createAppRuntime({
      config,
      db,
      fixtureSnapshot: MINI_CATALOG,
      knowledgeDocs: [],
      contactConfig: null,
      llmFetchImpl: async () => {
        callsBad++;
        return Response.json({
          choices: [
            {
              finish_reason: "stop",
              message: {
                content: JSON.stringify({
                  intents: ["recommend"],
                  changes: [],
                  references: [],
                  proposed_tools: ["drop_database_evil"],
                  needs_human: false
                })
              }
            }
          ],
          usage: { prompt_tokens: 50, completion_tokens: 20 }
        });
      }
    });
    const rBad = await runtimeBad.engine.handleTurn({
      tokenHash: hash1,
      requestId: "req-bad",
      body: { client_message_id: "m-bad", message: "Câu mơ hồ cần AI xử lý" },
      overrides: { forceLlmAnalyze: true }
    });
    expect(rBad.httpStatus).toBe(503);
    expect(callsBad).toBe(1);

    // 3) Transient 503 then 200 -> 1 retry (total 2 calls), replay same client_message_id uses 0 extra calls!
    let callsRetry = 0;
    const runtimeRetry = await createAppRuntime({
      config,
      db,
      fixtureSnapshot: MINI_CATALOG,
      knowledgeDocs: [],
      contactConfig: null,
      llmFetchImpl: async () => {
        callsRetry++;
        if (callsRetry === 1) {
          return new Response("upstream error", { status: 503 });
        }
        return Response.json({
          choices: [
            {
              finish_reason: "stop",
              message: {
                content: JSON.stringify({
                  intents: ["compare"],
                  changes: [],
                  references: [],
                  proposed_tools: ["get_product_details"],
                  target_product_ids: ["A"],
                  target_variant_ids: ["A-S", "A-R"],
                  needs_human: false
                })
              }
            }
          ],
          usage: { prompt_tokens: 120, completion_tokens: 45 }
        });
      }
    });
    const rOk = await runtimeRetry.engine.handleTurn({
      tokenHash: hash1,
      requestId: "req-retry-1",
      body: { client_message_id: "m-retry-1", message: "So sánh hai bản của đèn A" },
      overrides: { forceLlmAnalyze: true }
    });
    expect(rOk.httpStatus).toBe(200);
    expect(callsRetry).toBe(2);

    // Replay same client_message_id -> 0 additional calls!
    const rReplay = await runtimeRetry.engine.handleTurn({
      tokenHash: hash1,
      requestId: "req-retry-2",
      body: { client_message_id: "m-retry-1", message: "So sánh hai bản của đèn A" },
      overrides: { forceLlmAnalyze: true }
    });
    expect(rReplay.httpStatus).toBe(200);
    expect(rReplay.replayed).toBe(true);
    expect(callsRetry).toBe(2);
  });

  it("enforces daily request cap and reconciles missing usage as unreconciled in PostgreSQL", async () => {
    const repo = new QuotaLedger(db);
    const r1 = await repo.reserveLlmQuota({
      estimatedInputTokens: 500,
      maxOutputTokens: 500,
      estimatedCostUsd: 0.01,
      rpmBudget: 10,
      tpmBudget: 100000,
      dailyRequestLimit: 1,
      dailyBudgetUsd: 5,
      maxConcurrency: 5,
      leaseTtlSeconds: 10
    });
    expect(r1.allowed).toBe(true);

    // Second request hits dailyRequestLimit=1
    const r2 = await repo.reserveLlmQuota({
      estimatedInputTokens: 500,
      maxOutputTokens: 500,
      estimatedCostUsd: 0.01,
      rpmBudget: 10,
      tpmBudget: 100000,
      dailyRequestLimit: 1,
      dailyBudgetUsd: 5,
      maxConcurrency: 5,
      leaseTtlSeconds: 10
    });
    expect(r2.allowed).toBe(false);
    expect(r2.reason).toBe("daily_requests");

    // Missing usage marks unreconciled_count = 1 (never resets reserved cost to 0)
    await repo.reconcileLlmQuota({
      leaseId: r1.leaseId!,
      actualInputTokens: null,
      actualOutputTokens: null,
      actualCostUsd: null
    });
    const row = (await db.query<{ unreconciled_count: number; reserved_cost_usd: number }>(
      "SELECT unreconciled_count, reserved_cost_usd FROM usage_daily"
    )).rows[0];
    expect(await repo.dailySnapshot()).toMatchObject({
      reserved_requests: 1, actual_requests: 1, unreconciled_count: 1,
      reserved_cost_usd: 0.01, actual_cost_usd: 0
    });
    expect(row?.unreconciled_count).toBe(1);
    expect(Number(row?.reserved_cost_usd)).toBeGreaterThan(0);
  });

  it("checks strict Agent schema and blocks over-budget prompts before sending", async () => {
    const { AGENT_STEP_JSON_SCHEMA, FptDeepSeekClient } = await import("../src/platform/llm/client.js");
    function checkSchema(schema: unknown) {
      if (!schema || typeof schema !== "object") return;
      if ("properties" in schema && schema.properties && typeof schema.properties === "object") {
        expect(schema).toMatchObject({ additionalProperties: false });
        expect("required" in schema && schema.required).toEqual(Object.keys(schema.properties));
      }
      Object.values(schema).forEach(checkSchema);
    }
    checkSchema(AGENT_STEP_JSON_SCHEMA);
    const config = loadConfig({
      APP_ENV: "test", LLM_ENABLED: "true", LLM_API_KEY: "mock",
      MAX_MODEL_INPUT_TOKENS: "200", MODEL_TIMEOUT_SECONDS: "9", TOOL_TIMEOUT_MS: "4000"
    });
    expect(config.modelTimeoutSeconds).toBe(5);
    expect(config.toolTimeoutMs).toBe(1500);
    let sent = 0;
    const client = new FptDeepSeekClient({
      config, fetchImpl: async () => { sent++; return Response.json({}); }
    });
    const result = await client.planAgentStep({
      step: 1, redactedMessage: "Tìm đèn cho bàn học nhỏ", pageContext: null,
      minimalState: {}, recentTurns: [], remainingMs: 4000, attemptNumber: 1
    });
    expect(result).toMatchObject({ ok: false, code: "QUOTA_EXCEEDED", retryable: false });
    expect(sent).toBe(0);
  });

  it("floors fractional remainingMs so AbortSignal.timeout never throws RangeError on Node 22", async () => {
    const { FptDeepSeekClient } = await import("../src/platform/llm/client.js");
    const config = loadConfig({
      APP_ENV: "test",
      LLM_ENABLED: "true",
      LLM_API_KEY: "mock-key",
      MODEL_TIMEOUT_SECONDS: "8"
    });
    const client = new FptDeepSeekClient({
      config,
      fetchImpl: async (_url, init) => {
        expect(init?.signal).toBeDefined();
        return new Response(
          JSON.stringify({
            choices: [
              {
                finish_reason: "stop",
                message: {
                  content: JSON.stringify({
                    intents: ["recommend"],
                    changes: [],
                    references: [],
                    proposed_tools: ["search_products"],
                    target_product_ids: [],
                    target_variant_ids: [],
                    topic: null,
                    general_tip: null,
                    needs_human: false
                  })
                }
              }
            ],
            usage: { prompt_tokens: 100, completion_tokens: 40 }
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
    });

    const out = await client.analyze({
      redactedMessage: "Góc học hơi chật nên chọn đèn nào?",
      minimalState: {},
      recentTurns: [],
      remainingMs: 7577.749474,
      attemptNumber: 1
    });
    expect(out.ok).toBe(true);
  });
});
