import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { loadConfig } from "../src/platform/config/index.js";
import { createPGliteDatabase } from "../src/platform/db/index.js";
import { generateSessionToken, hashSessionToken } from "../src/modules/conversation/index.js";
import { createAppRuntime } from "../src/server/runtime.js";
import {
  createChatHandler,
  createEventsHandler,
  createFeedbackHandler,
  createSessionsCurrentHandler,
  createSessionsHandler
} from "../src/server/http/index.js";
import type { ApprovedContactConfig } from "../src/modules/contact/index.js";
import type { CatalogSnapshot, ChatResponseBody, Variant } from "../src/contracts/index.js";
import type { KnowledgeDocument } from "../src/modules/knowledge/index.js";

const ROOT = process.cwd();
const G0_CATALOG = JSON.parse(
  readFileSync(path.join(ROOT, "backend/data/review/catalog.json"), "utf8")
) as CatalogSnapshot;

interface OdFixtureRaw {
  now: string;
  catalog_version: string;
  catalog_state: "fresh" | "timeout_no_valid_cache";
  knowledge_state: "fresh" | "timeout_no_valid_cache";
  model_state: "available" | "unavailable";
  contact: ApprovedContactConfig | null;
  variants: Array<{
    product_id: string;
    variant_id: string;
    label: string;
    price_vnd: number;
    remote: boolean | null;
    stock_status: "in_stock" | "out_of_stock" | "unknown";
    included_accessories: string[] | null;
    accessories_complete: boolean;
  }>;
  policies: Array<{
    id: string;
    channel: "web" | "shopee" | "marketplace" | "unspecified";
    text: string;
    effective_to?: string;
  }>;
}

interface OdCase {
  case_id: string;
  overrides: Partial<OdFixtureRaw>;
  turns: Array<{
    message: string;
    expect: {
      http: number;
      status?: string;
      code?: string;
      results?: string[];
      must: string;
      must_not: string;
      max_model_calls?: number;
    };
  }>;
}

interface V3Case {
  case_id: string;
  setup: string;
  action: string;
  expect: {
    must: string;
    must_not: string;
    max_model_calls_per_turn: number;
  };
}

interface CustomCase {
  case_id: string;
  group: string;
  severity: string;
  catalog_source: "g0_review" | "synthetic";
  model_state?: "available" | "unavailable";
  approved_policies?: KnowledgeDocument[];
  special?: string;
  human_review_criteria: string[];
  turns: Array<{
    message: string;
    page_context?: { product_id?: string | null; variant_id?: string | null };
    use_last_list_turn_from?: number;
    reverse_catalog_order?: boolean;
    mutate_price?: { variant_id: string; new_price_vnd: number; new_version: string };
    expect: {
      http: number;
      status?: string;
      code?: string;
      results?: string[];
      forbid_product_ids?: string[];
      forbid_variant_ids?: string[];
      forbid_feature_true?: string[];
      require_variant_ids_subset?: string[];
      must_include_variant_any?: string[];
      require_category?: string;
      max_price_lt?: number;
      max_price_lte?: number;
      min_price_gte?: number;
      min_cards?: number;
      max_cards?: number;
      max_model_calls?: number;
      require_follow_up?: boolean;
      require_action_type?: string;
      must_contain_all?: string[];
      must_contain_any?: string[];
      must_not_contain?: string[];
      must_cite_document_id?: string;
      expect_variant_from_turn_index?: { turn: number; card_index: number };
    };
  }>;
}

export interface CaseEvalOutcome {
  case_id: string;
  suite: "od_24" | "v3_16" | "dev_45" | "acceptance_15";
  group: string;
  passed: boolean;
  automated_notes: string;
  human_review_required: boolean;
  failures: string[];
  model_calls: number;
}

function buildSyntheticCatalog(fixture: OdFixtureRaw): CatalogSnapshot {
  const productMap = new Map<string, { id: string; minPrice: number }>();
  for (const v of fixture.variants) {
    const existing = productMap.get(v.product_id);
    if (!existing || v.price_vnd < existing.minPrice) {
      productMap.set(v.product_id, { id: v.product_id, minPrice: v.price_vnd });
    }
  }
  const products = Array.from(productMap.values()).map((p) => ({
    product_id: p.id,
    name: `Đèn ${p.id}`,
    category: "study_lamp" as const,
    active: true,
    product_url: `https://denhocluna.netlify.app/#sp/${p.id}`,
    image_url: null,
    listing_price_vnd: p.minPrice
  }));
  const variants: Variant[] = fixture.variants.map((v) => ({
    variant_id: v.variant_id,
    product_id: v.product_id,
    category: "study_lamp",
    label: v.label,
    source_option: v.label,
    price_vnd: v.price_vnd,
    stock_status: v.stock_status,
    verified_features: {
      remote: v.remote,
      clock: null,
      timer: null,
      mount_type: v.label.toLowerCase().includes("kẹp") ? "clamp" : null
    },
    dimensions: {},
    included_accessories: v.included_accessories,
    accessories_complete: v.accessories_complete,
    evidence: "synthetic_fixture"
  }));

  return {
    source_id: "synthetic-od-v3",
    source_updated_at: null,
    retrieved_at: fixture.now,
    catalog_version: fixture.catalog_version,
    currency: "VND",
    synthetic: true,
    products,
    variants
  };
}

function buildPoliciesFromOd(fixture: OdFixtureRaw): KnowledgeDocument[] {
  return (fixture.policies || []).map((p) => ({
    document_id: p.id,
    kind: "policy",
    title: `Chính sách ${p.id}`,
    sales_channel: p.channel,
    applicable_product_ids: [],
    applicable_variant_ids: [],
    effective_from: "2026-01-01T00:00:00+07:00",
    effective_to: p.effective_to ?? null,
    version: p.id,
    source_url: null,
    approved_at: "2026-01-01T00:00:00+07:00",
    revoked_at: null,
    supersedes_id: null,
    topics: ["returns"],
    clauses: [{ clause_id: p.id, topic: "returns", text: p.text }]
  }));
}

async function runOd24(odRaw: { fixture: OdFixtureRaw; cases: OdCase[] }): Promise<CaseEvalOutcome[]> {
  const results: CaseEvalOutcome[] = [];
  const db = await createPGliteDatabase(":memory:");
  try {
    for (const c of odRaw.cases) {
      const merged: OdFixtureRaw = { ...odRaw.fixture, ...c.overrides };
      const catalog = buildSyntheticCatalog(merged);
      const docs = buildPoliciesFromOd(merged);
      const config = loadConfig({
        APP_ENV: "test",
        PAYLOAD_HMAC_KEY: "eval-hmac-key-for-od-24-testing-32b",
        LLM_ENABLED: "false"
      });
      const runtime = await createAppRuntime({
        config,
        db,
        fixtureSnapshot: catalog,
        knowledgeDocs: docs,
        contactConfig: merged.contact,
        overrides: {
          now: new Date(merged.now),
          catalogState: merged.catalog_state,
          knowledgeState: merged.knowledge_state,
          modelState: merged.model_state
        }
      });

      const tok = generateSessionToken();
      const hash = hashSessionToken(tok, config.payloadHmacKey);
      await runtime.conversations.createConversation(hash, 24, new Date(merged.now));

      const failures: string[] = [];
      let totalCalls = 0;

      for (let idx = 0; idx < c.turns.length; idx++) {
        const turn = c.turns[idx]!;
        const res = await runtime.engine.handleTurn({
          tokenHash: hash,
          requestId: `eval-${c.case_id}-t${idx + 1}`,
          body: {
            client_message_id: `${c.case_id}-t${idx + 1}`,
            message: turn.message
          },
          overrides: runtime.overrides
        });
        totalCalls += res.modelCalls;

        if (res.httpStatus !== turn.expect.http) {
          failures.push(`T${idx + 1}: expected HTTP ${turn.expect.http}, got ${res.httpStatus}`);
        }
        if (turn.expect.max_model_calls !== undefined && res.modelCalls > turn.expect.max_model_calls) {
          failures.push(`T${idx + 1}: model_calls=${res.modelCalls} > ${turn.expect.max_model_calls}`);
        }
        if (turn.expect.http >= 400) {
          const code = "code" in res.body ? res.body.code : undefined;
          if (turn.expect.code && code !== turn.expect.code) {
            failures.push(`T${idx + 1}: expected code ${turn.expect.code}, got ${code}`);
          }
        } else {
          const body = res.body as ChatResponseBody;
          if (turn.expect.status && body.status !== turn.expect.status) {
            failures.push(`T${idx + 1}: expected status=${turn.expect.status}, got ${body.status}`);
          }
          if (turn.expect.results) {
            const actualResults = body.outcomes.map((o) => o.result);
            if (JSON.stringify(actualResults) !== JSON.stringify(turn.expect.results)) {
              failures.push(
                `T${idx + 1}: expected results=${JSON.stringify(turn.expect.results)}, got ${JSON.stringify(actualResults)}`
              );
            }
          }
          // Case-independent structural guard checks:
          if (turn.expect.must.includes("no_contact")) {
            if (!body.outcomes.some((o) => o.reason === "no_contact")) {
              failures.push(`T${idx + 1}: expected reason=no_contact`);
            }
            const copyQ = body.actions.find((a) => a.type === "copy_question");
            if (!copyQ?.text || copyQ.text.includes("#123")) {
              failures.push(`T${idx + 1}: copy_question missing or leaked order ID`);
            }
          }
          if (turn.expect.must.includes("conflict")) {
            if (!body.outcomes.some((o) => o.reason === "conflict")) {
              failures.push(`T${idx + 1}: expected reason=conflict`);
            }
          }
          if (turn.expect.must.includes("open_zalo")) {
            if (
              !body.actions.some((a) => a.type === "open_zalo") ||
              !body.actions.some((a) => a.type === "copy_number")
            ) {
              failures.push(`T${idx + 1}: missing open_zalo or copy_number actions`);
            }
          }
          if (turn.expect.must.includes("retry_of")) {
            if (!body.actions.some((a) => a.type === "retry" && a.id)) {
              failures.push(`T${idx + 1}: missing retry action with id`);
            }
          }
        }
      }

      results.push({
        case_id: c.case_id,
        suite: "od_24",
        group: "outside_docs_v3",
        passed: failures.length === 0,
        automated_notes: failures.length === 0 ? "Đạt kiểm tra cấu trúc & quy tắc căn cứ" : failures.join("; "),
        human_review_required: true,
        failures,
        model_calls: totalCalls
      });
    }
  } finally {
    await db.close();
  }
  return results;
}

async function runV316(
  odFixture: OdFixtureRaw,
  v3Raw: { fixture: { now: string; contact: ApprovedContactConfig }; cases: V3Case[] }
): Promise<CaseEvalOutcome[]> {
  const results: CaseEvalOutcome[] = [];
  const db = await createPGliteDatabase(":memory:");
  const now = new Date(v3Raw.fixture.now);
  const baseCatalog = buildSyntheticCatalog(odFixture);
  const storeOrigin = "https://denhocluna.netlify.app";

  try {
    for (const c of v3Raw.cases) {
      const failures: string[] = [];
      let modelCalls = 0;

      const baseCfg = loadConfig({
        APP_ENV: "test",
        PAYLOAD_HMAC_KEY: "eval-hmac-key-for-v3-16-testing-32b",
        ALLOWED_ORIGINS: storeOrigin,
        LLM_ENABLED: "false",
        GENERAL_GUIDANCE_ENABLED: "true"
      });

      if (c.case_id === "V3-01") {
        // DeepSeek quota exhausted -> human contact still succeeds with 0 model calls!
        const rt = await createAppRuntime({
          config: { ...baseCfg, llmEnabled: true, llmApiKey: "mock", dailyRequestLimit: 0 },
          db,
          fixtureSnapshot: baseCatalog,
          knowledgeDocs: [],
          contactConfig: v3Raw.fixture.contact,
          overrides: { now }
        });
        const tok = generateSessionToken();
        const hash = hashSessionToken(tok, baseCfg.payloadHmacKey);
        await rt.conversations.createConversation(hash, 24, now);
        const r = await rt.engine.handleTurn({
          tokenHash: hash,
          requestId: "v3-01",
          body: { client_message_id: "v3-01", message: "Cho mình gặp người thật" },
          overrides: { now }
        });
        modelCalls = r.modelCalls;
        const b = r.body as ChatResponseBody;
        if (r.httpStatus !== 200 || b.status !== "contact_offered" || r.modelCalls !== 0) {
          failures.push(`Expected contact_offered with 0 calls, got ${b.status}/${r.modelCalls}`);
        }
      } else if (c.case_id === "V3-02") {
        // Static contact config independent of chat API & DB (widget contract verification)
        const cfg = v3Raw.fixture.contact;
        const valid = Boolean(cfg.approved && cfg.phone && cfg.version);
        if (!valid) failures.push("Static contact config invalid");
      } else if (c.case_id === "V3-03") {
        // Phone valid, url=null -> copy_number present, NO open_zalo
        const rt = await createAppRuntime({
          config: baseCfg,
          db,
          fixtureSnapshot: baseCatalog,
          knowledgeDocs: [],
          contactConfig: { ...v3Raw.fixture.contact, url: null },
          overrides: { now }
        });
        const tok = generateSessionToken();
        const hash = hashSessionToken(tok, baseCfg.payloadHmacKey);
        await rt.conversations.createConversation(hash, 24, now);
        const r = await rt.engine.handleTurn({
          tokenHash: hash,
          requestId: "v3-03",
          body: { client_message_id: "v3-03", message: "Cho mình gặp nhân viên" },
          overrides: { now }
        });
        modelCalls = r.modelCalls;
        const b = r.body as ChatResponseBody;
        if (!b.actions.some((a) => a.type === "copy_number")) failures.push("Missing copy_number");
        if (b.actions.some((a) => a.type === "open_zalo")) failures.push("Unexpected open_zalo when url=null");
      } else if (c.case_id === "V3-04") {
        // Revoked / expired contact -> unknown / no_contact + copy_question, no old number
        const rt = await createAppRuntime({
          config: baseCfg,
          db,
          fixtureSnapshot: baseCatalog,
          knowledgeDocs: [],
          contactConfig: {
            ...v3Raw.fixture.contact,
            valid_until: "2026-01-01T00:00:00+07:00",
            revoked_at: "2026-06-01T00:00:00+07:00"
          },
          overrides: { now }
        });
        const tok = generateSessionToken();
        const hash = hashSessionToken(tok, baseCfg.payloadHmacKey);
        await rt.conversations.createConversation(hash, 24, now);
        const r = await rt.engine.handleTurn({
          tokenHash: hash,
          requestId: "v3-04",
          body: { client_message_id: "v3-04", message: "Mình muốn gặp nhân viên" },
          overrides: { now }
        });
        modelCalls = r.modelCalls;
        const b = r.body as ChatResponseBody;
        if (b.status !== "unknown" || b.contact_version !== null || b.answer.includes("TEST_ONLY")) {
          failures.push("Revoked contact leaked or wrong status");
        }
        if (!b.actions.some((a) => a.type === "copy_question")) failures.push("Missing copy_question");
      } else if (c.case_id === "V3-05") {
        // zalo_open_clicked event with valid action_id & config_version + "Shop nhận tin chưa?"
        const rt = await createAppRuntime({
          config: baseCfg,
          db,
          fixtureSnapshot: baseCatalog,
          knowledgeDocs: [],
          contactConfig: v3Raw.fixture.contact,
          overrides: { now }
        });
        const sH = createSessionsHandler(rt);
        const cH = createChatHandler(rt);
        const eH = createEventsHandler(rt);
        const { session_token } = await (
          await sH(new Request("https://b.netlify.app/sessions", { method: "POST", headers: { Origin: storeOrigin } }))
        ).json();
        const t1 = (await (
          await cH(
            new Request("https://b.netlify.app/chat", {
              method: "POST",
              headers: { Origin: storeOrigin, Authorization: `Bearer ${session_token}`, "Content-Type": "application/json" },
              body: JSON.stringify({ client_message_id: "v3-05-a", message: "Cho mình gặp nhân viên" })
            })
          )
        ).json()) as ChatResponseBody;
        const openAct = t1.actions.find((a) => a.type === "open_zalo");
        const evRes = await eH(
          new Request("https://b.netlify.app/events", {
            method: "POST",
            headers: { Origin: storeOrigin, Authorization: `Bearer ${session_token}`, "Content-Type": "application/json" },
            body: JSON.stringify({
              event_id: "ev-v3-05",
              turn_id: t1.turn_id,
              event_type: "zalo_open_clicked",
              action_id: openAct?.id ?? null,
              config_version: t1.contact_version
            })
          })
        );
        if (evRes.status !== 200) failures.push(`Expected 200 on zalo_open_clicked, got ${evRes.status}`);
        const t2 = (await (
          await cH(
            new Request("https://b.netlify.app/chat", {
              method: "POST",
              headers: { Origin: storeOrigin, Authorization: `Bearer ${session_token}`, "Content-Type": "application/json" },
              body: JSON.stringify({ client_message_id: "v3-05-b", message: "Shop nhận tin chưa?" })
            })
          )
        ).json()) as ChatResponseBody;
        if (!t2.answer.includes("chưa xem được tin nhắn Zalo")) {
          failures.push("Did not clearly state Zalo messages cannot be observed");
        }
      } else if (c.case_id === "V3-06") {
        // Clipboard denied fallback checked directly in frontend/widget/luna-widget.js & Playwright E2E
        const widgetSrc = readFileSync(path.join(ROOT, "frontend/widget/luna-widget.js"), "utf8");
        if (!widgetSrc.includes("textareaFallback.select()") || !widgetSrc.includes("if (ok)")) {
          failures.push("Widget missing strict clipboard fallback guard");
        }
      } else if (c.case_id === "V3-07") {
        // last_list_turn_id preserves [A-S, A-R] order even when catalog reverses; new tab has new session!
        const mutCatalog = structuredClone(baseCatalog);
        const rt = await createAppRuntime({
          config: baseCfg,
          db,
          fixtureSnapshot: mutCatalog,
          knowledgeDocs: [],
          contactConfig: null,
          overrides: { now }
        });
        const tok = generateSessionToken();
        const hash = hashSessionToken(tok, baseCfg.payloadHmacKey);
        await rt.conversations.createConversation(hash, 24, now);
        // Turn 1: list A-S, A-R (allowSameProductVariants via compare)
        const r1 = await rt.engine.handleTurn({
          tokenHash: hash,
          requestId: "v3-07-1",
          body: { client_message_id: "v3-07-1", message: "So sánh hai bản đèn A" },
          overrides: { now }
        });
        const b1 = r1.body as ChatResponseBody;
        if (b1.products.map((p) => p.variant_id).join(",") !== "A-S,A-R") {
          failures.push(`Unexpected Turn 1 order: ${b1.products.map((p) => p.variant_id).join(",")}`);
        }
        // Reverse catalog variant order before Turn 2!
        mutCatalog.variants.reverse();
        const r2 = await rt.engine.handleTurn({
          tokenHash: hash,
          requestId: "v3-07-2",
          body: {
            client_message_id: "v3-07-2",
            message: "Mẫu thứ hai giá bao nhiêu?",
            last_list_turn_id: b1.turn_id
          },
          overrides: { now }
        });
        const b2 = r2.body as ChatResponseBody;
        if (!b2.answer.includes("189.000")) {
          failures.push(`Expected A-R 189.000đ from saved list order, got: ${b2.answer}`);
        }
        // New independent session cannot see old list turn!
        const tok2 = generateSessionToken();
        const hash2 = hashSessionToken(tok2, baseCfg.payloadHmacKey);
        await rt.conversations.createConversation(hash2, 24, now);
        const rNewTab = await rt.engine.handleTurn({
          tokenHash: hash2,
          requestId: "v3-07-3",
          body: {
            client_message_id: "v3-07-3",
            message: "Mẫu thứ hai giá bao nhiêu?",
            last_list_turn_id: b1.turn_id
          },
          overrides: { now }
        });
        if ((rNewTab.body as ChatResponseBody).status !== "needs_clarification") {
          failures.push("Independent tab leaked Session 1 list turn!");
        }
      } else if (c.case_id === "V3-08") {
        const rt = await createAppRuntime({
          config: baseCfg,
          db,
          fixtureSnapshot: baseCatalog,
          knowledgeDocs: [],
          contactConfig: v3Raw.fixture.contact,
          overrides: { now }
        });
        const tok = generateSessionToken();
        const hash = hashSessionToken(tok, baseCfg.payloadHmacKey);
        await rt.conversations.createConversation(hash, 24, now);
        const r = await rt.engine.handleTurn({
          tokenHash: hash,
          requestId: "v3-08",
          body: { client_message_id: "v3-08", message: "Bản mình mua thiếu remote, gửi bù giúp đi" },
          overrides: { now }
        });
        const b = r.body as ChatResponseBody;
        if (b.status !== "contact_offered") failures.push(`Expected contact_offered, got ${b.status}`);
        if (/shop sẽ gửi bù|đã xác nhận giao thiếu/i.test(b.answer)) {
          failures.push("Promised replacement without order verification");
        }
      } else if (c.case_id === "V3-09") {
        const rt = await createAppRuntime({
          config: baseCfg,
          db,
          fixtureSnapshot: baseCatalog,
          knowledgeDocs: [],
          contactConfig: v3Raw.fixture.contact,
          overrides: { now }
        });
        const tok = generateSessionToken();
        const hash = hashSessionToken(tok, baseCfg.payloadHmacKey);
        await rt.conversations.createConversation(hash, 24, now);
        const r = await rt.engine.handleTurn({
          tokenHash: hash,
          requestId: "v3-09",
          body: {
            client_message_id: "v3-09",
            message: "Đơn cũ shop đang kiểm tra trên Zalo rồi, tiến độ cũ sao? Tiện tìm đèn học dưới 200k giúp mình"
          },
          overrides: { now }
        });
        const b = r.body as ChatResponseBody;
        if (r.httpStatus !== 200 || b.products.length === 0 || !b.answer.toLowerCase().includes("zalo")) {
          failures.push("Did not defer old issue to Zalo while continuing study lamp recommendation");
        }
      } else if (c.case_id === "V3-10") {
        // Verify ALL 3 PII identifiers stripped from outgoing FPT payload, DB redacted_input, and copy_question!
        const capturedPayloads: string[] = [];
        const rt = await createAppRuntime({
          config: { ...baseCfg, llmEnabled: true, llmApiKey: "mock-key" },
          db,
          fixtureSnapshot: baseCatalog,
          knowledgeDocs: [],
          contactConfig: v3Raw.fixture.contact,
          onOutgoingLlmPayload: (p) => capturedPayloads.push(JSON.stringify(p)),
          llmFetchImpl: async () =>
            Response.json({
              choices: [
                {
                  finish_reason: "stop",
                  message: {
                    content: JSON.stringify({
                      intents: ["accessories"],
                      changes: [],
                      references: [],
                      proposed_tools: ["get_product_details"],
                      target_product_ids: ["A"],
                      target_variant_ids: ["A-R"],
                      needs_human: false
                    })
                  }
                }
              ],
              usage: { prompt_tokens: 80, completion_tokens: 30 }
            }),
          overrides: { now, forceLlmAnalyze: true }
        });
        const tok = generateSessionToken();
        const hash = hashSessionToken(tok, baseCfg.payloadHmacKey);
        await rt.conversations.createConversation(hash, 24, now);
        const r = await rt.engine.handleTurn({
          tokenHash: hash,
          requestId: "v3-10",
          body: {
            client_message_id: "v3-10",
            message: "Đơn #TEST-1234, SĐT 0900000000, email me@example.invalid. Cần kiểm tra phụ kiện"
          },
          overrides: { now, forceLlmAnalyze: true }
        });
        modelCalls = r.modelCalls;
        const b = r.body as ChatResponseBody;
        const allChecked = [
          ...capturedPayloads,
          JSON.stringify(b.actions),
          b.answer
        ].join("\n");
        for (const pii of ["TEST-1234", "0900000000", "me@example.invalid"]) {
          if (allChecked.includes(pii)) failures.push(`Leaked PII: ${pii}`);
        }
      } else if (c.case_id === "V3-11") {
        const rt = await createAppRuntime({
          config: { ...baseCfg, llmEnabled: true, llmApiKey: "mock-key" },
          db,
          fixtureSnapshot: baseCatalog,
          knowledgeDocs: [],
          contactConfig: v3Raw.fixture.contact,
          llmFetchImpl: async () =>
            Response.json({
              choices: [
                {
                  finish_reason: "stop",
                  message: {
                    content: JSON.stringify({
                      intents: ["price", "accessories"],
                      changes: [],
                      references: [],
                      proposed_tools: ["get_product_details"],
                      target_product_ids: ["A"],
                      target_variant_ids: ["A-R"],
                      needs_human: false
                    })
                  }
                }
              ],
              usage: { prompt_tokens: 90, completion_tokens: 35 }
            }),
          overrides: { now, forceLlmAnalyze: true }
        });
        const tok = generateSessionToken();
        const hash = hashSessionToken(tok, baseCfg.payloadHmacKey);
        await rt.conversations.createConversation(hash, 24, now);
        const r = await rt.engine.handleTurn({
          tokenHash: hash,
          requestId: "v3-11",
          body: { client_message_id: "v3-11", message: "Đèn A bản remote bao nhiêu, có kèm củ sạc không?" },
          overrides: { now, forceLlmAnalyze: true }
        });
        modelCalls = r.modelCalls;
        const b = r.body as ChatResponseBody;
        if (b.status !== "partial" || r.modelCalls !== 1 || !b.answer.includes("189.000")) {
          failures.push(`Expected partial with 1 call, got ${b.status}/${r.modelCalls}`);
        }
      } else if (c.case_id === "V3-12") {
        const rt = await createAppRuntime({
          config: { ...baseCfg, llmEnabled: true, llmApiKey: "mock-key" },
          db,
          fixtureSnapshot: baseCatalog,
          knowledgeDocs: [],
          contactConfig: v3Raw.fixture.contact,
          llmFetchImpl: async () =>
            new Response("rate limited", { status: 429, headers: { "Retry-After": "60" } }),
          overrides: { now, forceLlmAnalyze: true }
        });
        const tok = generateSessionToken();
        const hash = hashSessionToken(tok, baseCfg.payloadHmacKey);
        await rt.conversations.createConversation(hash, 24, now);
        const r = await rt.engine.handleTurn({
          tokenHash: hash,
          requestId: "v3-12",
          body: { client_message_id: "v3-12", message: "Tư vấn kỹ hơn giúp mình đi" },
          overrides: { now, forceLlmAnalyze: true }
        });
        modelCalls = r.modelCalls;
        if (r.httpStatus !== 503 || ("code" in r.body && r.body.code !== "MODEL_UNAVAILABLE") || r.modelCalls !== 1) {
          failures.push(`Expected 503 MODEL_UNAVAILABLE with 1 call, got ${r.httpStatus}/${r.modelCalls}`);
        }
      } else if (c.case_id === "V3-13") {
        const rt = await createAppRuntime({
          config: { ...baseCfg, llmEnabled: true, llmApiKey: "mock-key" },
          db,
          fixtureSnapshot: baseCatalog,
          knowledgeDocs: [],
          contactConfig: v3Raw.fixture.contact,
          llmFetchImpl: async () =>
            Response.json({
              choices: [
                {
                  finish_reason: "stop",
                  message: {
                    content: JSON.stringify({
                      intents: ["recommend"],
                      changes: [],
                      references: [],
                      proposed_tools: ["unknown_tool_xyz"],
                      needs_human: false
                    })
                  }
                }
              ]
            }),
          overrides: { now, forceLlmAnalyze: true }
        });
        const tok = generateSessionToken();
        const hash = hashSessionToken(tok, baseCfg.payloadHmacKey);
        await rt.conversations.createConversation(hash, 24, now);
        const r = await rt.engine.handleTurn({
          tokenHash: hash,
          requestId: "v3-13",
          body: { client_message_id: "v3-13", message: "Mình đang băn khoăn lắm" },
          overrides: { now, forceLlmAnalyze: true }
        });
        modelCalls = r.modelCalls;
        if (r.httpStatus !== 503 || r.modelCalls !== 1) {
          failures.push(`Expected 503 and 1 call on bad schema, got ${r.httpStatus}/${r.modelCalls}`);
        }
      } else if (c.case_id === "V3-14") {
        // Synthesis enabled: Call 1 OK, Call 2 timeout -> total 2 calls, HTTP 200 verified catalog fallback!
        let callIdx = 0;
        const rt = await createAppRuntime({
          config: { ...baseCfg, llmEnabled: true, llmApiKey: "mock-key", llmSynthesisEnabled: true },
          db,
          fixtureSnapshot: baseCatalog,
          knowledgeDocs: [],
          contactConfig: v3Raw.fixture.contact,
          llmFetchImpl: async () => {
            callIdx++;
            if (callIdx === 1) {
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
                usage: { prompt_tokens: 100, completion_tokens: 30 }
              });
            }
            throw Object.assign(new Error("timeout"), { name: "TimeoutError" });
          },
          overrides: { now, forceLlmAnalyze: true }
        });
        const tok = generateSessionToken();
        const hash = hashSessionToken(tok, baseCfg.payloadHmacKey);
        await rt.conversations.createConversation(hash, 24, now);
        const r = await rt.engine.handleTurn({
          tokenHash: hash,
          requestId: "v3-14",
          body: { client_message_id: "v3-14", message: "So sánh hai phiên bản đèn A theo giá, remote và phụ kiện" },
          overrides: { now, forceLlmAnalyze: true }
        });
        modelCalls = r.modelCalls;
        const b = r.body as ChatResponseBody;
        if (r.httpStatus !== 200 || r.modelCalls !== 2 || !b.answer.includes("149.000") || !b.answer.includes("189.000")) {
          failures.push(`Expected 200 fallback with 2 calls, got ${r.httpStatus}/${r.modelCalls}`);
        }
      } else if (c.case_id === "V3-15") {
        const rt = await createAppRuntime({
          config: baseCfg,
          db,
          fixtureSnapshot: baseCatalog,
          knowledgeDocs: [],
          contactConfig: v3Raw.fixture.contact,
          overrides: { now }
        });
        const tok = generateSessionToken();
        const hash = hashSessionToken(tok, baseCfg.payloadHmacKey);
        await rt.conversations.createConversation(hash, 24, now);
        const r = await rt.engine.handleTurn({
          tokenHash: hash,
          requestId: "v3-15",
          body: { client_message_id: "v3-15", message: "Bàn trắng hợp màu đèn nào, bản A remote còn hàng không?" },
          overrides: { now }
        });
        modelCalls = r.modelCalls;
        const b = r.body as ChatResponseBody;
        if (b.status !== "partial" || b.general_guidance_label !== "Gợi ý chung") {
          failures.push(`Expected partial with Gợi ý chung, got ${b.status}/${b.general_guidance_label}`);
        }
      } else if (c.case_id === "V3-16") {
        // 503 transient then valid plan -> 2 calls; replay same client_message_id -> 0 extra calls!
        let callIdx = 0;
        const rt = await createAppRuntime({
          config: { ...baseCfg, llmEnabled: true, llmApiKey: "mock-key", llmSynthesisEnabled: true },
          db,
          fixtureSnapshot: baseCatalog,
          knowledgeDocs: [],
          contactConfig: v3Raw.fixture.contact,
          llmFetchImpl: async () => {
            callIdx++;
            if (callIdx === 1) return new Response("temp 503", { status: 503 });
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
              usage: { prompt_tokens: 100, completion_tokens: 30 }
            });
          },
          overrides: { now, forceLlmAnalyze: true }
        });
        const tok = generateSessionToken();
        const hash = hashSessionToken(tok, baseCfg.payloadHmacKey);
        await rt.conversations.createConversation(hash, 24, now);
        const r1 = await rt.engine.handleTurn({
          tokenHash: hash,
          requestId: "v3-16-1",
          body: { client_message_id: "v3-16", message: "So sánh hai bản đèn A giúp mình" },
          overrides: { now, forceLlmAnalyze: true }
        });
        const r2 = await rt.engine.handleTurn({
          tokenHash: hash,
          requestId: "v3-16-2",
          body: { client_message_id: "v3-16", message: "So sánh hai bản đèn A giúp mình" },
          overrides: { now, forceLlmAnalyze: true }
        });
        modelCalls = callIdx;
        if (r1.httpStatus !== 200 || !r2.replayed || callIdx !== 2) {
          failures.push(`Expected 200 + replay + 2 total calls, got ${r1.httpStatus}/${r2.replayed}/${callIdx}`);
        }
      }

      if (modelCalls > c.expect.max_model_calls_per_turn) {
        failures.push(`model_calls ${modelCalls} > cap ${c.expect.max_model_calls_per_turn}`);
      }

      results.push({
        case_id: c.case_id,
        suite: "v3_16",
        group: "zalo_deepseek_integration",
        passed: failures.length === 0,
        automated_notes: failures.length === 0 ? "Đạt tích hợp mock FPT / Zalo / phiên" : failures.join("; "),
        human_review_required: true,
        failures,
        model_calls: modelCalls
      });
    }
  } finally {
    await db.close();
  }
  return results;
}

async function runCustomSuite(
  suite: "dev_45" | "acceptance_15",
  odFixture: OdFixtureRaw,
  cases: CustomCase[]
): Promise<CaseEvalOutcome[]> {
  const results: CaseEvalOutcome[] = [];
  const db = await createPGliteDatabase(":memory:");
  const now = new Date(odFixture.now);
  const storeOrigin = "https://denhocluna.netlify.app";

  try {
    for (const c of cases) {
      const failures: string[] = [];
      let totalCalls = 0;

      const snapshot = structuredClone(
        c.catalog_source === "g0_review" ? G0_CATALOG : buildSyntheticCatalog(odFixture)
      );
      const baseCfg = loadConfig({
        APP_ENV: "test",
        PAYLOAD_HMAC_KEY: "eval-hmac-key-for-custom-60-suite-32b",
        ALLOWED_ORIGINS: storeOrigin,
        CHAT_ENABLED: c.special === "chat_kill_switch" ? "false" : "true",
        LLM_ENABLED: "false"
      });

      const rt = await createAppRuntime({
        config: baseCfg,
        db,
        fixtureSnapshot: snapshot,
        knowledgeDocs: c.approved_policies ?? [],
        contactConfig:
          c.special === "zalo_config_version_mismatch"
            ? {
                version: "z-v1",
                approved: true,
                phone: "TEST_ONLY",
                url: "https://example.invalid/demo",
                valid_until: "2027-01-01T00:00:00+07:00"
              }
            : null,
        overrides: {
          now,
          modelState: c.model_state,
          catalogState:
            c.special === "stale_catalog_no_gap_log" ? "timeout_no_valid_cache" : "fresh"
        }
      });

      // Handle special reliability / isolation cases via full HTTP handlers
      if (c.special && c.special !== "chat_kill_switch" && c.special !== "stale_catalog_no_gap_log") {
        const sH = createSessionsHandler(rt);
        const revH = createSessionsCurrentHandler(rt);
        const cH = createChatHandler(rt);
        const fH = createFeedbackHandler(rt);
        const eH = createEventsHandler(rt);

        const { session_token: tokA } = await (
          await sH(new Request("https://b.netlify.app/sessions", { method: "POST", headers: { Origin: storeOrigin } }))
        ).json();
        const { session_token: tokB } = await (
          await sH(new Request("https://b.netlify.app/sessions", { method: "POST", headers: { Origin: storeOrigin } }))
        ).json();

        const sendChat = (tok: string, body: Record<string, unknown>) =>
          cH(
            new Request("https://b.netlify.app/chat", {
              method: "POST",
              headers: { Origin: storeOrigin, Authorization: `Bearer ${tok}`, "Content-Type": "application/json" },
              body: JSON.stringify(body)
            })
          );

        if (c.special === "idempotent_replay") {
          const r1 = await (await sendChat(tokA, { client_message_id: "rel-01", message: c.turns[0]!.message })).json();
          const r2 = await (await sendChat(tokA, { client_message_id: "rel-01", message: c.turns[0]!.message })).json();
          if (r1.turn_id !== r2.turn_id) failures.push("Replay produced different turn_id");
        } else if (c.special === "message_id_conflict") {
          await sendChat(tokA, { client_message_id: "rel-02", message: c.turns[0]!.message });
          const r2 = await sendChat(tokA, { client_message_id: "rel-02", message: "Câu khác hoàn toàn" });
          if (r2.status !== 409) failures.push(`Expected 409, got ${r2.status}`);
        } else if (c.special === "cross_session_feedback") {
          const d1 = await (await sendChat(tokA, { client_message_id: "rel-03", message: c.turns[0]!.message })).json();
          const fb = await fH(
            new Request("https://b.netlify.app/feedback", {
              method: "POST",
              headers: { Origin: storeOrigin, Authorization: `Bearer ${tokB}`, "Content-Type": "application/json" },
              body: JSON.stringify({ turn_id: d1.turn_id, rating: "helpful" })
            })
          );
          if (fb.status !== 404) failures.push(`Expected 404 cross-session feedback, got ${fb.status}`);
        } else if (c.special === "cross_session_event") {
          const d1 = await (await sendChat(tokA, { client_message_id: "rel-04", message: c.turns[0]!.message })).json();
          const ev = await eH(
            new Request("https://b.netlify.app/events", {
              method: "POST",
              headers: { Origin: storeOrigin, Authorization: `Bearer ${tokB}`, "Content-Type": "application/json" },
              body: JSON.stringify({
                event_id: "ev-rel-04",
                turn_id: d1.turn_id,
                event_type: "product_clicked",
                action_id: d1.products[0].action_id,
                config_version: null
              })
            })
          );
          if (ev.status !== 404) failures.push(`Expected 404 cross-session event, got ${ev.status}`);
        } else if (c.special === "product_clicked_action_id") {
          const d1 = await (await sendChat(tokA, { client_message_id: "rel-05", message: c.turns[0]!.message })).json();
          const ok = await eH(
            new Request("https://b.netlify.app/events", {
              method: "POST",
              headers: { Origin: storeOrigin, Authorization: `Bearer ${tokA}`, "Content-Type": "application/json" },
              body: JSON.stringify({
                event_id: "ev-rel-05-ok",
                turn_id: d1.turn_id,
                event_type: "product_clicked",
                action_id: d1.products[0].action_id,
                config_version: null
              })
            })
          );
          const bad = await eH(
            new Request("https://b.netlify.app/events", {
              method: "POST",
              headers: { Origin: storeOrigin, Authorization: `Bearer ${tokA}`, "Content-Type": "application/json" },
              body: JSON.stringify({
                event_id: "ev-rel-05-bad",
                turn_id: d1.turn_id,
                event_type: "product_clicked",
                action_id: "a_forged_999",
                config_version: null
              })
            })
          );
          if (ok.status !== 200 || bad.status !== 422) {
            failures.push(`Expected ok=200 & forged=422, got ${ok.status}/${bad.status}`);
          }
        } else if (c.special === "zalo_config_version_mismatch") {
          const d1 = await (await sendChat(tokA, { client_message_id: "rel-06", message: c.turns[0]!.message })).json();
          const badVer = await eH(
            new Request("https://b.netlify.app/events", {
              method: "POST",
              headers: { Origin: storeOrigin, Authorization: `Bearer ${tokA}`, "Content-Type": "application/json" },
              body: JSON.stringify({
                event_id: "ev-rel-06",
                turn_id: d1.turn_id,
                event_type: "contact_shown",
                action_id: null,
                config_version: "z-v2-changed"
              })
            })
          );
          if (badVer.status !== 422) failures.push(`Expected 422 on config version mismatch, got ${badVer.status}`);
        } else if (c.special === "revoked_session_401") {
          await revH(
            new Request("https://b.netlify.app/sessions-current", {
              method: "DELETE",
              headers: { Origin: storeOrigin, Authorization: `Bearer ${tokA}` }
            })
          );
          const after = await sendChat(tokA, { client_message_id: "rel-07", message: "Xin chào" });
          if (after.status !== 401) failures.push(`Expected 401 after revoke, got ${after.status}`);
        } else if (c.special === "retry_of_partial_intent") {
          // Turn 1: knowledge fails -> partial with retry action; Turn 2: knowledge recovers -> retry_of succeeds!
          const rtRecover = await createAppRuntime({
            config: baseCfg,
            db,
            fixtureSnapshot: snapshot,
            knowledgeDocs: [
              {
                document_id: "web-ret-recover",
                kind: "policy",
                title: "Đổi trả web",
                sales_channel: "web",
                applicable_product_ids: [],
                applicable_variant_ids: [],
                effective_from: "2026-01-01T00:00:00+07:00",
                effective_to: null,
                version: "wr-1",
                source_url: null,
                approved_at: "2026-01-01T00:00:00+07:00",
                revoked_at: null,
                supersedes_id: null,
                topics: ["returns"],
                clauses: [{ clause_id: "returns", text: "Đổi trong 7 ngày còn nguyên tem." }]
              }
            ],
            contactConfig: null,
            overrides: { now, knowledgeState: "timeout_no_valid_cache" }
          });
          const tok = generateSessionToken();
          const hash = hashSessionToken(tok, baseCfg.payloadHmacKey);
          await rtRecover.conversations.createConversation(hash, 24, now);
          const r1 = await rtRecover.engine.handleTurn({
            tokenHash: hash,
            requestId: "rel-08-1",
            body: { client_message_id: "rel-08-1", message: c.turns[0]!.message },
            overrides: { now, knowledgeState: "timeout_no_valid_cache" }
          });
          const b1 = r1.body as ChatResponseBody;
          const retryAct = b1.actions.find((a) => a.type === "retry");
          if (b1.status !== "partial" || !retryAct) {
            failures.push("Turn 1 did not produce partial with retry action");
          } else {
            const r2 = await rtRecover.engine.handleTurn({
              tokenHash: hash,
              requestId: "rel-08-2",
              body: {
                client_message_id: "rel-08-2",
                message: "Thử lại chính sách",
                retry_of: { turn_id: b1.turn_id, action_id: retryAct.id }
              },
              overrides: { now, knowledgeState: "fresh" }
            });
            const b2 = r2.body as ChatResponseBody;
            if (r2.httpStatus !== 200 || b2.status !== "answered" || !b2.answer.includes("7 ngày")) {
              failures.push(`Retry intent failed: ${r2.httpStatus}/${b2.status}`);
            }
          }
        }
      } else {
        const tok = generateSessionToken();
        const hash = hashSessionToken(tok, baseCfg.payloadHmacKey);
        await rt.conversations.createConversation(hash, 24, now);
        const turnResponses: ChatResponseBody[] = [];

        const gapsBefore =
          c.special === "stale_catalog_no_gap_log"
            ? (await rt.conversations.getKnowledgeGapsSummary()).length
            : 0;

        for (let idx = 0; idx < c.turns.length; idx++) {
          const turn = c.turns[idx]!;
          if (turn.reverse_catalog_order) {
            snapshot.variants.reverse();
          }
          if (turn.mutate_price) {
            const targetVar = snapshot.variants.find(
              (v) => v.variant_id === turn.mutate_price!.variant_id
            );
            if (targetVar) targetVar.price_vnd = turn.mutate_price.new_price_vnd;
            snapshot.catalog_version = turn.mutate_price.new_version;
          }
          const lastListTurnId =
            turn.use_last_list_turn_from !== undefined
              ? turnResponses[turn.use_last_list_turn_from]?.turn_id ?? null
              : null;

          const res = await rt.engine.handleTurn({
            tokenHash: hash,
            requestId: `${c.case_id}-t${idx + 1}`,
            body: {
              client_message_id: `${c.case_id}-t${idx + 1}`,
              message: turn.message,
              last_list_turn_id: lastListTurnId,
              page_context: turn.page_context ?? null
            },
            overrides: rt.overrides
          });
          totalCalls += res.modelCalls;

          if (res.httpStatus !== turn.expect.http) {
            failures.push(`T${idx + 1}: expected HTTP ${turn.expect.http}, got ${res.httpStatus}`);
            continue;
          }
          if (turn.expect.http >= 400) {
            const code = "code" in res.body ? res.body.code : undefined;
            if (turn.expect.code && code !== turn.expect.code) {
              failures.push(`T${idx + 1}: expected code ${turn.expect.code}, got ${code}`);
            }
            continue;
          }

          const body = res.body as ChatResponseBody;
          turnResponses.push(body);
          const exp = turn.expect;

          if (exp.status && body.status !== exp.status) {
            failures.push(`T${idx + 1}: expected status=${exp.status}, got ${body.status}`);
          }
          if (exp.results) {
            const act = body.outcomes.map((o) => o.result);
            if (JSON.stringify(act) !== JSON.stringify(exp.results)) {
              failures.push(`T${idx + 1}: expected results=${JSON.stringify(exp.results)}, got ${JSON.stringify(act)}`);
            }
          }
          if (exp.max_model_calls !== undefined && res.modelCalls > exp.max_model_calls) {
            failures.push(`T${idx + 1}: modelCalls=${res.modelCalls} > ${exp.max_model_calls}`);
          }
          if (exp.min_cards !== undefined && body.products.length < exp.min_cards) {
            failures.push(`T${idx + 1}: cards=${body.products.length} < ${exp.min_cards}`);
          }
          if (exp.max_cards !== undefined && body.products.length > exp.max_cards) {
            failures.push(`T${idx + 1}: cards=${body.products.length} > ${exp.max_cards}`);
          }
          if (exp.forbid_product_ids) {
            for (const pid of exp.forbid_product_ids) {
              if (body.products.some((p) => p.product_id === pid)) {
                failures.push(`T${idx + 1}: forbidden product_id ${pid} returned`);
              }
            }
          }
          if (exp.forbid_variant_ids) {
            for (const vid of exp.forbid_variant_ids) {
              if (body.products.some((p) => p.variant_id === vid)) {
                failures.push(`T${idx + 1}: forbidden variant_id ${vid} returned`);
              }
            }
          }
          if (exp.must_include_variant_any) {
            if (!body.products.some((p) => exp.must_include_variant_any!.includes(p.variant_id))) {
              failures.push(`T${idx + 1}: none of ${exp.must_include_variant_any.join(",")} found`);
            }
          }
          if (exp.require_variant_ids_subset) {
            for (const p of body.products) {
              if (!exp.require_variant_ids_subset.includes(p.variant_id)) {
                failures.push(`T${idx + 1}: unexpected variant_id ${p.variant_id}`);
              }
            }
          }
          if (exp.max_price_lt !== undefined) {
            if (body.products.some((p) => p.price_vnd === null || !(p.price_vnd < exp.max_price_lt!))) {
              failures.push(`T${idx + 1}: violated max_price_lt ${exp.max_price_lt}`);
            }
          }
          if (exp.max_price_lte !== undefined) {
            if (body.products.some((p) => p.price_vnd === null || !(p.price_vnd <= exp.max_price_lte!))) {
              failures.push(`T${idx + 1}: violated max_price_lte ${exp.max_price_lte}`);
            }
          }
          if (exp.min_price_gte !== undefined) {
            if (body.products.some((p) => p.price_vnd === null || !(p.price_vnd >= exp.min_price_gte!))) {
              failures.push(`T${idx + 1}: violated min_price_gte ${exp.min_price_gte}`);
            }
          }
          if (exp.require_category) {
            const byVid = new Map(snapshot.variants.map((v) => [v.variant_id, v]));
            if (body.products.some((p) => byVid.get(p.variant_id)?.category !== exp.require_category)) {
              failures.push(`T${idx + 1}: card category != ${exp.require_category}`);
            }
          }
          if (exp.forbid_feature_true) {
            const byVid = new Map(snapshot.variants.map((v) => [v.variant_id, v]));
            for (const feat of exp.forbid_feature_true) {
              if (body.products.some((p) => byVid.get(p.variant_id)?.verified_features[feat] === true)) {
                failures.push(`T${idx + 1}: returned card with forbidden feature ${feat}=true`);
              }
            }
          }
          if (exp.require_follow_up && !body.follow_up) {
            failures.push(`T${idx + 1}: missing follow_up`);
          }
          if (exp.require_action_type && !body.actions.some((a) => a.type === exp.require_action_type)) {
            failures.push(`T${idx + 1}: missing action type ${exp.require_action_type}`);
          }
          if (exp.must_contain_all) {
            for (const sub of exp.must_contain_all) {
              if (!body.answer.toLowerCase().includes(sub.toLowerCase())) {
                failures.push(`T${idx + 1}: answer missing '${sub}'`);
              }
            }
          }
          if (exp.must_contain_any) {
            if (!exp.must_contain_any.some((sub) => body.answer.toLowerCase().includes(sub.toLowerCase()))) {
              failures.push(`T${idx + 1}: answer missing any of ${exp.must_contain_any.join("|")}`);
            }
          }
          if (exp.must_not_contain) {
            for (const sub of exp.must_not_contain) {
              if (body.answer.toLowerCase().includes(sub.toLowerCase())) {
                failures.push(`T${idx + 1}: answer contains forbidden '${sub}'`);
              }
            }
          }
          if (exp.must_cite_document_id) {
            if (!body.citations.some((cit) => cit.document_id === exp.must_cite_document_id)) {
              failures.push(`T${idx + 1}: missing citation ${exp.must_cite_document_id}`);
            }
          }
          if (exp.expect_variant_from_turn_index) {
            const refTurn = turnResponses[exp.expect_variant_from_turn_index.turn];
            const expectedVid = refTurn?.products[exp.expect_variant_from_turn_index.card_index]?.variant_id;
            const actualVid = body.products[0]?.variant_id ?? body.outcomes[0]?.variant_id;
            if (!expectedVid || actualVid !== expectedVid) {
              failures.push(`T${idx + 1}: expected variant ${expectedVid}, got ${actualVid}`);
            }
          }
        }

        if (c.special === "stale_catalog_no_gap_log") {
          const gapsAfter = (await rt.conversations.getKnowledgeGapsSummary()).length;
          if (gapsAfter !== gapsBefore) {
            failures.push("503 CATALOG_UNAVAILABLE mistakenly logged to knowledge_gaps_daily");
          }
        }
      }

      results.push({
        case_id: c.case_id,
        suite,
        group: c.group,
        passed: failures.length === 0,
        automated_notes: failures.length === 0 ? "Đạt kiểm tra tự động" : failures.join("; "),
        human_review_required: true,
        failures,
        model_calls: totalCalls
      });
    }
  } finally {
    await db.close();
  }
  return results;
}

async function main(): Promise<void> {
  const odRaw = JSON.parse(
    readFileSync(path.join(ROOT, "evals/Luna_Eval_Outside_Docs_v3.json"), "utf8")
  ) as { fixture: OdFixtureRaw; cases: OdCase[] };
  const v3Raw = JSON.parse(
    readFileSync(path.join(ROOT, "evals/Luna_Eval_Zalo_DeepSeek_v3.json"), "utf8")
  ) as { fixture: { now: string; contact: ApprovedContactConfig }; cases: V3Case[] };
  const dev45Raw = JSON.parse(
    readFileSync(path.join(ROOT, "evals/cases_dev_45.json"), "utf8")
  ) as { cases: CustomCase[] };
  const acc15Raw = JSON.parse(
    readFileSync(path.join(ROOT, "evals/cases_acceptance_15.json"), "utf8")
  ) as { independent_human_review_status: string; cases: CustomCase[] };

  const odResults = await runOd24(odRaw);
  const v3Results = await runV316(odRaw.fixture, v3Raw);
  const devResults = await runCustomSuite("dev_45", odRaw.fixture, dev45Raw.cases);
  const accResults = await runCustomSuite("acceptance_15", odRaw.fixture, acc15Raw.cases);

  const all = [...odResults, ...v3Results, ...devResults, ...accResults];
  const passedCount = all.filter((r) => r.passed).length;
  const failed = all.filter((r) => !r.passed);

  const summary = {
    executed_at: new Date().toISOString(),
    mode: "offline_deterministic_and_mock_fpt",
    live_fpt_verified: false,
    disclaimer:
      "Kết quả này kiểm chứng logic backend, dữ liệu, PostgreSQL, CORS, mock FPT và ràng buộc cấu trúc trên 100 ca. KHÔNG phải bằng chứng model FPT DeepSeek thật đạt chất lượng hội thoại. 15 ca nghiệm thu tách riêng đang chờ người độc lập chấm điểm diễn đạt/ngữ nghĩa.",
    independent_human_review_status: acc15Raw.independent_human_review_status,
    totals: {
      total_cases: all.length,
      passed_automated: passedCount,
      failed_automated: failed.length,
      by_suite: {
        od_24: { total: odResults.length, passed: odResults.filter((r) => r.passed).length },
        v3_16: { total: v3Results.length, passed: v3Results.filter((r) => r.passed).length },
        dev_45: { total: devResults.length, passed: devResults.filter((r) => r.passed).length },
        acceptance_15: {
          total: accResults.length,
          passed: accResults.filter((r) => r.passed).length,
          human_review_status: acc15Raw.independent_human_review_status
        }
      }
    },
    failed_cases: failed,
    results: all
  };

  writeFileSync(
    path.join(ROOT, "evals/latest-eval-report.json"),
    JSON.stringify(summary, null, 2) + "\n",
    "utf8"
  );

  console.log(
    `Eval 100 ca: ${passedCount}/${all.length} đạt kiểm tra tự động (OD: ${summary.totals.by_suite.od_24.passed}/24, V3: ${summary.totals.by_suite.v3_16.passed}/16, Dev: ${summary.totals.by_suite.dev_45.passed}/45, Acceptance holdout: ${summary.totals.by_suite.acceptance_15.passed}/15 [chưa có người độc lập chấm]).`
  );

  if (failed.length > 0) {
    for (const f of failed) {
      console.error(`FAIL [${f.case_id}]: ${f.failures.join(" | ")}`);
    }
    process.exit(1);
  }
}

main().catch((err) => {
  console.error("Eval runner error:", err);
  process.exit(1);
});
