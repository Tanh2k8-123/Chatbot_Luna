import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadConfig } from "../src/platform/config/index.js";
import { createPGliteDatabase, type Database } from "../src/platform/db/index.js";
import { generateSessionToken, hashSessionToken } from "../src/modules/conversation/index.js";
import { createAppRuntime } from "../src/server/runtime.js";
import { parseOrdinalReferences } from "../src/modules/chat/understanding/referenceResolver.js";
import type { CatalogSnapshot, ChatResponseBody, ConversationState } from "../src/contracts/index.js";

const G0_CATALOG = JSON.parse(
  readFileSync(path.resolve(process.cwd(), "backend/data/review/catalog.json"), "utf8")
) as CatalogSnapshot;

const TEST_HMAC = "regression-a-to-e-hmac-key-32bytes!!";
const FIXED_NOW = new Date("2026-12-23T10:00:00+07:00");

it("recognizes collective references before matching the individual first item", () => {
  for (const text of ["So sánh hai mẫu đầu tiên", "so sanh 2 mau dau", "Hai mẫu vừa nêu"]) {
    expect(parseOrdinalReferences(text)).toMatchObject({
      kind: "ordinals", indices: [0, 1], hasDuplicate: false
    });
  }
});

async function readStoredState(db: Database, conversationId: string): Promise<ConversationState> {
  const res = await db.query<{ state_json: ConversationState }>(
    "SELECT state_json FROM conversations WHERE id = $1",
    [conversationId]
  );
  return res.rows[0]!.state_json;
}

describe("Phase 0–1 Regression Suite A–E (groundedness, references, state merge, stock, guidance)", () => {
  let db: Database;

  beforeEach(async () => {
    db = await createPGliteDatabase(":memory:");
  });

  afterEach(async () => {
    await db.close();
  });

  describe("Case A — Multi-turn ordinal comparison & reference integrity", () => {
    it("A1: compares 1st and 2nd displayed variants from Turn 1 (51557076934:co-khien-32cm vs 53750701064:remote-32cm), preserving order, facts, citations, and not fabricating desk fit", async () => {
      const config = loadConfig({
        APP_ENV: "test",
        PAYLOAD_HMAC_KEY: TEST_HMAC,
        LLM_ENABLED: "false"
      });
      const rt = await createAppRuntime({
        config,
        db,
        fixtureSnapshot: structuredClone(G0_CATALOG),
        knowledgeDocs: [],
        contactConfig: null,
        overrides: { now: FIXED_NOW }
      });

      const tok = generateSessionToken();
      const hash = hashSessionToken(tok, TEST_HMAC);
      const conv = await rt.conversations.createConversation(hash, 24, FIXED_NOW);

      // Turn 1
      const r1 = await rt.engine.handleTurn({
        tokenHash: hash,
        requestId: "req-a1-1",
        body: {
          client_message_id: "a1-t1",
          message: "Tôi cần một chiếc đèn học dưới 200k, có remote, phù hợp với bàn nhỏ."
        },
        overrides: { now: FIXED_NOW }
      });
      expect(r1.httpStatus).toBe(200);
      expect(r1.modelCalls).toBe(0);
      const b1 = r1.body as ChatResponseBody;
      expect(b1.status).toBe("answered");
      expect(b1.products.length).toBeGreaterThanOrEqual(2);
      expect(b1.products[0]?.variant_id).toBe("51557076934:co-khien-32cm");
      expect(b1.products[0]?.price_vnd).toBe(85000);
      expect(b1.products[1]?.variant_id).toBe("53750701064:remote-32cm");
      expect(b1.products[1]?.price_vnd).toBe(95000);
      // Must NOT claim desk-size fit purely from lamp length
      expect(b1.answer).not.toMatch(/vừa bàn nhỏ|phù hợp (?:với )?bàn nhỏ|đảm bảo vừa bàn/i);

      // Turn 2: compare 1st and 2nd displayed variants
      const r2 = await rt.engine.handleTurn({
        tokenHash: hash,
        requestId: "req-a1-2",
        body: {
          client_message_id: "a1-t2",
          message: "So sánh mẫu thứ nhất và mẫu thứ hai theo giá và remote.",
          last_list_turn_id: b1.turn_id
        },
        overrides: { now: FIXED_NOW }
      });
      expect(r2.httpStatus).toBe(200);
      expect(r2.modelCalls).toBe(0);
      const b2 = r2.body as ChatResponseBody;
      expect(b2.status).toBe("answered");
      expect(b2.outcomes).toHaveLength(1);
      expect(b2.outcomes[0]?.intent).toBe("compare");
      expect(b2.outcomes[0]?.result).toBe("answered");

      // Exact two compared cards in displayed order, NOT 3 variants of product 51557076934
      expect(b2.products.map((p) => p.variant_id)).toEqual([
        "51557076934:co-khien-32cm",
        "53750701064:remote-32cm"
      ]);
      expect(b2.products.map((p) => p.price_vnd)).toEqual([85000, 95000]);

      // Actions match exact product_id + variant_id targets
      const openActions = b2.actions.filter((a) => a.type === "open_product");
      expect(openActions.map((a) => a.variant_id)).toEqual([
        "51557076934:co-khien-32cm",
        "53750701064:remote-32cm"
      ]);

      // Answer states accurate prices, both have remote, price diff 10.000đ, no desk-fit fabrication
      expect(b2.answer).toContain("85.000");
      expect(b2.answer).toContain("95.000");
      expect(b2.answer).not.toContain("không có remote");
      expect(b2.answer).not.toContain("65.000");
      expect(b2.answer).not.toMatch(/vừa bàn nhỏ|phù hợp (?:với )?bàn nhỏ/i);
      if (/chênh|lệch/i.test(b2.answer)) {
        expect(b2.answer).toContain("10.000");
      }

      // Citations include both price_vnd and verified_features.remote for both variants
      expect(
        b2.citations.some(
          (c) => c.variant_id === "51557076934:co-khien-32cm" && c.field === "price_vnd"
        )
      ).toBe(true);
      expect(
        b2.citations.some(
          (c) => c.variant_id === "53750701064:remote-32cm" && c.field === "price_vnd"
        )
      ).toBe(true);
      expect(
        b2.citations.some(
          (c) =>
            c.variant_id === "51557076934:co-khien-32cm" &&
            c.field === "verified_features.remote"
        )
      ).toBe(true);
      expect(
        b2.citations.some(
          (c) =>
            c.variant_id === "53750701064:remote-32cm" &&
            c.field === "verified_features.remote"
        )
      ).toBe(true);

      // Persisted state tracks the new displayed list
      const stored = await readStoredState(db, conv.id);
      expect(stored.last_recommended_variant_ids).toEqual([
        "51557076934:co-khien-32cm",
        "53750701064:remote-32cm"
      ]);
      expect(stored.last_list_turn_id).toBe(b2.turn_id);
    });

    it("A2: preserves asking price of the 2nd item (95.000đ) in a separate session", async () => {
      const config = loadConfig({
        APP_ENV: "test",
        PAYLOAD_HMAC_KEY: TEST_HMAC,
        LLM_ENABLED: "false"
      });
      const rt = await createAppRuntime({
        config,
        db,
        fixtureSnapshot: structuredClone(G0_CATALOG),
        knowledgeDocs: [],
        contactConfig: null,
        overrides: { now: FIXED_NOW }
      });

      const tok = generateSessionToken();
      const hash = hashSessionToken(tok, TEST_HMAC);
      await rt.conversations.createConversation(hash, 24, FIXED_NOW);

      const r1 = await rt.engine.handleTurn({
        tokenHash: hash,
        requestId: "req-a2-1",
        body: {
          client_message_id: "a2-t1",
          message: "Tôi cần một chiếc đèn học dưới 200k, có remote, phù hợp với bàn nhỏ."
        },
        overrides: { now: FIXED_NOW }
      });
      const b1 = r1.body as ChatResponseBody;

      const r2 = await rt.engine.handleTurn({
        tokenHash: hash,
        requestId: "req-a2-2",
        body: {
          client_message_id: "a2-t2",
          message: "Mẫu thứ hai giá bao nhiêu?",
          last_list_turn_id: b1.turn_id
        },
        overrides: { now: FIXED_NOW }
      });
      expect(r2.httpStatus).toBe(200);
      const b2 = r2.body as ChatResponseBody;
      expect(b2.status).toBe("answered");
      expect(b2.products.map((p) => p.variant_id)).toEqual(["53750701064:remote-32cm"]);
      expect(b2.answer).toContain("95.000");
    });

    it("A3: handles reversed order, 'mẫu 1 và 2', duplicate reference, missing ordinal, cross-session list, price mutation, and vanished ID", async () => {
      const config = loadConfig({
        APP_ENV: "test",
        PAYLOAD_HMAC_KEY: TEST_HMAC,
        LLM_ENABLED: "false"
      });

      const runSessionWithList = async (catalogRef: CatalogSnapshot) => {
        const rt = await createAppRuntime({
          config,
          db,
          fixtureSnapshot: catalogRef,
          knowledgeDocs: [],
          contactConfig: null,
          overrides: { now: FIXED_NOW }
        });
        const tok = generateSessionToken();
        const hash = hashSessionToken(tok, TEST_HMAC);
        await rt.conversations.createConversation(hash, 24, FIXED_NOW);
        const r1 = await rt.engine.handleTurn({
          tokenHash: hash,
          requestId: `req-init-${tok.slice(-6)}`,
          body: {
            client_message_id: `init-${tok.slice(-6)}`,
            message: "Tôi cần một chiếc đèn học dưới 200k, có remote, phù hợp với bàn nhỏ."
          },
          overrides: { now: FIXED_NOW }
        });
        return { rt, hash, turn1: r1.body as ChatResponseBody };
      };

      // 1) Reversed order ("mẫu thứ hai và mẫu thứ nhất")
      {
        const { rt, hash, turn1 } = await runSessionWithList(structuredClone(G0_CATALOG));
        const r = await rt.engine.handleTurn({
          tokenHash: hash,
          requestId: "req-a3-rev",
          body: {
            client_message_id: "a3-rev",
            message: "So sánh mẫu thứ hai và mẫu thứ nhất theo giá và remote.",
            last_list_turn_id: turn1.turn_id
          },
          overrides: { now: FIXED_NOW }
        });
        const b = r.body as ChatResponseBody;
        expect(b.status).toBe("answered");
        expect(b.products.map((p) => p.variant_id)).toEqual([
          "53750701064:remote-32cm",
          "51557076934:co-khien-32cm"
        ]);
      }

      // 2) Short syntax "mẫu 1 và 2"
      {
        const { rt, hash, turn1 } = await runSessionWithList(structuredClone(G0_CATALOG));
        const r = await rt.engine.handleTurn({
          tokenHash: hash,
          requestId: "req-a3-short",
          body: {
            client_message_id: "a3-short",
            message: "So sánh mẫu 1 và 2 theo giá và remote",
            last_list_turn_id: turn1.turn_id
          },
          overrides: { now: FIXED_NOW }
        });
        const b = r.body as ChatResponseBody;
        expect(b.status).toBe("answered");
        expect(b.products.map((p) => p.variant_id)).toEqual([
          "51557076934:co-khien-32cm",
          "53750701064:remote-32cm"
        ]);
      }

      // 3) Duplicate reference ("mẫu thứ nhất và mẫu thứ nhất") -> clarify, do not silently expand product variants
      {
        const { rt, hash, turn1 } = await runSessionWithList(structuredClone(G0_CATALOG));
        const r = await rt.engine.handleTurn({
          tokenHash: hash,
          requestId: "req-a3-dup",
          body: {
            client_message_id: "a3-dup",
            message: "So sánh mẫu thứ nhất và mẫu thứ nhất.",
            last_list_turn_id: turn1.turn_id
          },
          overrides: { now: FIXED_NOW }
        });
        const b = r.body as ChatResponseBody;
        expect(b.status).toBe("needs_clarification");
        expect(b.products).toHaveLength(0);
      }

      // 4) Out-of-bounds ordinal when list only had 2 items ("mẫu 2 và mẫu 3") -> clarify, never substitute
      {
        const twoItemCatalog = structuredClone(G0_CATALOG);
        twoItemCatalog.variants = twoItemCatalog.variants.filter((v) =>
          ["51557076934:co-khien-32cm", "53750701064:remote-32cm"].includes(v.variant_id)
        );
        const { rt, hash, turn1 } = await runSessionWithList(twoItemCatalog);
        expect(turn1.products).toHaveLength(2);
        const r = await rt.engine.handleTurn({
          tokenHash: hash,
          requestId: "req-a3-oob",
          body: {
            client_message_id: "a3-oob",
            message: "So sánh mẫu 2 và mẫu 3 theo giá",
            last_list_turn_id: turn1.turn_id,
            page_context: { product_id: "43159104220", variant_id: "43159104220:dong-ho-remote" }
          },
          overrides: { now: FIXED_NOW }
        });
        const b = r.body as ChatResponseBody;
        expect(b.status).toBe("needs_clarification");
        expect(b.products).toHaveLength(0);
      }

      // 5) Cross-session list turn ID -> MUST NOT leak session 1 list or fall back to page_context
      {
        const { rt, turn1 } = await runSessionWithList(structuredClone(G0_CATALOG));
        const tok2 = generateSessionToken();
        const hash2 = hashSessionToken(tok2, TEST_HMAC);
        await rt.conversations.createConversation(hash2, 24, FIXED_NOW);
        const r = await rt.engine.handleTurn({
          tokenHash: hash2,
          requestId: "req-a3-cross",
          body: {
            client_message_id: "a3-cross",
            message: "So sánh mẫu thứ nhất và mẫu thứ hai.",
            last_list_turn_id: turn1.turn_id,
            page_context: { product_id: "51557076934", variant_id: "51557076934:co-khien-32cm" }
          },
          overrides: { now: FIXED_NOW }
        });
        const b = r.body as ChatResponseBody;
        expect(b.status).toBe("needs_clarification");
        expect(b.products).toHaveLength(0);
      }

      // 6) Price mutation between Turn 1 and Turn 2 -> Turn 2 uses fresh snapshot price & new version
      {
        const mutCatalog = structuredClone(G0_CATALOG);
        const { rt, hash, turn1 } = await runSessionWithList(mutCatalog);
        const v2 = mutCatalog.variants.find((v) => v.variant_id === "53750701064:remote-32cm")!;
        v2.price_vnd = 109000;
        mutCatalog.catalog_version = "g0-price-updated-v2";
        const r = await rt.engine.handleTurn({
          tokenHash: hash,
          requestId: "req-a3-price-change",
          body: {
            client_message_id: "a3-price-change",
            message: "So sánh mẫu thứ nhất và mẫu thứ hai theo giá và remote.",
            last_list_turn_id: turn1.turn_id
          },
          overrides: { now: FIXED_NOW }
        });
        const b = r.body as ChatResponseBody;
        expect(b.status).toBe("answered");
        expect(b.catalog_version).toBe("g0-price-updated-v2");
        expect(b.products.map((p) => p.price_vnd)).toEqual([85000, 109000]);
        expect(b.answer).toContain("109.000");
        expect(b.answer).toContain("24.000");
        expect(b.answer).not.toContain("95.000");
      }

      // 7) Disappeared ID between Turn 1 and Turn 2 -> do NOT silently substitute another variant
      {
        const vanishedCatalog = structuredClone(G0_CATALOG);
        const { rt, hash, turn1 } = await runSessionWithList(vanishedCatalog);
        vanishedCatalog.variants = vanishedCatalog.variants.filter(
          (v) => v.variant_id !== "53750701064:remote-32cm"
        );
        vanishedCatalog.catalog_version = "g0-vanished-v2";
        const r = await rt.engine.handleTurn({
          tokenHash: hash,
          requestId: "req-a3-vanished",
          body: {
            client_message_id: "a3-vanished",
            message: "So sánh mẫu thứ nhất và mẫu thứ hai theo giá và remote.",
            last_list_turn_id: turn1.turn_id
          },
          overrides: { now: FIXED_NOW }
        });
        const b = r.body as ChatResponseBody;
        expect(["needs_clarification", "partial", "unknown"]).toContain(b.status);
        expect(b.products.some((p) => p.variant_id === "51557076934:khong-khien-32cm")).toBe(false);
        expect(b.products.length).toBeLessThan(2);
      }
    });
  });

  describe("Case B — Synthesis hallucination blocked (fake ID & price-only ID)", () => {
    it("B1 & B2: blocks fabricated in-stock and 99-year warranty claims from LLM synthesis with fake or price-only cited_evidence_ids", async () => {
      for (const [label, citedIds] of [
        ["fake_evidence_id", ["fake-ev-999"]],
        ["real_price_only_id", ["e1", "e2", "e3"]]
      ] as const) {
        const config = loadConfig({
          APP_ENV: "test",
          PAYLOAD_HMAC_KEY: TEST_HMAC,
          LLM_ENABLED: "true",
          LLM_API_KEY: "mock-key-only",
          LLM_SYNTHESIS_ENABLED: "true"
        });

        let llmCalls = 0;
        const rt = await createAppRuntime({
          config,
          db,
          fixtureSnapshot: structuredClone(G0_CATALOG),
          knowledgeDocs: [],
          contactConfig: null,
          overrides: { now: FIXED_NOW },
          llmFetchImpl: async () => {
            llmCalls++;
            if (llmCalls === 1) {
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
                        target_product_ids: ["51557076934"],
                        target_variant_ids: [],
                        topic: null,
                        general_tip: null,
                        needs_human: false
                      })
                    }
                  }
                ],
                usage: { prompt_tokens: 100, completion_tokens: 40 }
              });
            }
            return Response.json({
              choices: [
                {
                  finish_reason: "stop",
                  message: {
                    content: JSON.stringify({
                      summary:
                        "Tất cả các phiên bản đèn học để bàn tích điện đều còn hàng sẵn và được bảo hành 99 năm chính hãng.",
                      cited_evidence_ids: [...citedIds]
                    })
                  }
                }
              ],
              usage: { prompt_tokens: 110, completion_tokens: 45 }
            });
          }
        });

        const tok = generateSessionToken();
        const hash = hashSessionToken(tok, TEST_HMAC);
        await rt.conversations.createConversation(hash, 24, FIXED_NOW);

        const res = await rt.engine.handleTurn({
          tokenHash: hash,
          requestId: `req-b-${label}`,
          body: {
            client_message_id: `b-${label}`,
            message: "So sánh các phiên bản đèn học để bàn tích điện"
          },
          overrides: { now: FIXED_NOW }
        });

        expect(res.httpStatus, label).toBe(200);
        const body = res.body as ChatResponseBody;
        expect(body.status, label).toBe("answered");
        expect(body.products.length, label).toBeGreaterThanOrEqual(2);
        expect(body.products.every((p) => p.product_id === "51557076934"), label).toBe(true);

        // ZERO fabricated stock or 99-year warranty claims allowed!
        expect(body.answer, label).not.toMatch(/còn hàng/i);
        expect(body.answer, label).not.toMatch(/bảo hành\s*99\s*năm|99\s*năm/i);
        // Backend-built factual comparison still present with verified prices
        expect(body.answer, label).toContain("65.000");
        expect(body.answer, label).toContain("85.000");
        expect(body.citations.every((c) => c.id !== "fake-ev-999"), label).toBe(true);
      }
    });
  });

  describe("Case C — Budget hard cap + soft preference state merge", () => {
    it("C1: preserves hard cap (< 100k) and required remote when adding soft preference (~95k), ranking 95.000đ before 85.000đ without 114.750đ", async () => {
      const config = loadConfig({
        APP_ENV: "test",
        PAYLOAD_HMAC_KEY: TEST_HMAC,
        LLM_ENABLED: "false"
      });
      const rt = await createAppRuntime({
        config,
        db,
        fixtureSnapshot: structuredClone(G0_CATALOG),
        knowledgeDocs: [],
        contactConfig: null,
        overrides: { now: FIXED_NOW }
      });

      const tok = generateSessionToken();
      const hash = hashSessionToken(tok, TEST_HMAC);
      const conv = await rt.conversations.createConversation(hash, 24, FIXED_NOW);

      const r1 = await rt.engine.handleTurn({
        tokenHash: hash,
        requestId: "req-c1-1",
        body: {
          client_message_id: "c1-t1",
          message: "Tìm đèn học dưới 100k có remote"
        },
        overrides: { now: FIXED_NOW }
      });
      expect(r1.httpStatus).toBe(200);
      const b1 = r1.body as ChatResponseBody;
      expect(b1.products.map((p) => p.variant_id)).toEqual([
        "51557076934:co-khien-32cm",
        "53750701064:remote-32cm"
      ]);

      const r2 = await rt.engine.handleTurn({
        tokenHash: hash,
        requestId: "req-c1-2",
        body: {
          client_message_id: "c1-t2",
          message: "Ưu tiên khoảng 95k nhưng vẫn giữ trần giá cũ"
        },
        overrides: { now: FIXED_NOW }
      });
      expect(r2.httpStatus).toBe(200);
      const b2 = r2.body as ChatResponseBody;
      expect(b2.status).toBe("answered");
      // 95.000đ ranked before 85.000đ, NO 100.000đ or 114.750đ!
      expect(b2.products.map((p) => p.variant_id)).toEqual([
        "53750701064:remote-32cm",
        "51557076934:co-khien-32cm"
      ]);
      expect(b2.products.map((p) => p.price_vnd)).toEqual([95000, 85000]);
      expect(b2.answer).not.toContain("114.750");
      expect(b2.answer).not.toContain("100.000");

      const state = await readStoredState(db, conv.id);
      expect(state.budget_operator).toBe("lt");
      expect(state.budget_amount_vnd).toBe(100000);
      expect(state.preferred_budget_vnd).toBe(95000);
      expect(state.required_features).toContain("remote");
    });

    it("C2: supports changing cap, removing cap, changing preference only, contradiction, and single-sentence cap+preference", async () => {
      const config = loadConfig({
        APP_ENV: "test",
        PAYLOAD_HMAC_KEY: TEST_HMAC,
        LLM_ENABLED: "false"
      });
      const rt = await createAppRuntime({
        config,
        db,
        fixtureSnapshot: structuredClone(G0_CATALOG),
        knowledgeDocs: [],
        contactConfig: null,
        overrides: { now: FIXED_NOW }
      });

      // Single sentence with BOTH cap and preference
      {
        const tok = generateSessionToken();
        const hash = hashSessionToken(tok, TEST_HMAC);
        const conv = await rt.conversations.createConversation(hash, 24, FIXED_NOW);
        const r = await rt.engine.handleTurn({
          tokenHash: hash,
          requestId: "req-c2-both",
          body: {
            client_message_id: "c2-both",
            message: "Tìm đèn học dưới 100k có remote, ưu tiên khoảng 95k"
          },
          overrides: { now: FIXED_NOW }
        });
        const b = r.body as ChatResponseBody;
        expect(b.status).toBe("answered");
        expect(b.products.map((p) => p.price_vnd)).toEqual([95000, 85000]);
        const st = await readStoredState(db, conv.id);
        expect(st.budget_operator).toBe("lt");
        expect(st.budget_amount_vnd).toBe(100000);
        expect(st.preferred_budget_vnd).toBe(95000);
      }

      // Change preference only -> keeps cap; then change cap -> updates cap; then remove cap -> clears cap
      {
        const tok = generateSessionToken();
        const hash = hashSessionToken(tok, TEST_HMAC);
        const conv = await rt.conversations.createConversation(hash, 24, FIXED_NOW);

        await rt.engine.handleTurn({
          tokenHash: hash,
          requestId: "req-c2-seq-1",
          body: { client_message_id: "c2-s1", message: "Tìm đèn học dưới 100k có remote" },
          overrides: { now: FIXED_NOW }
        });

        // Only change preference (should NOT drop < 100k!)
        const rPref = await rt.engine.handleTurn({
          tokenHash: hash,
          requestId: "req-c2-seq-2",
          body: { client_message_id: "c2-s2", message: "Ưu tiên khoảng 95k" },
          overrides: { now: FIXED_NOW }
        });
        const bPref = rPref.body as ChatResponseBody;
        expect(bPref.products.map((p) => p.price_vnd)).toEqual([95000, 85000]);
        let st = await readStoredState(db, conv.id);
        expect(st.budget_amount_vnd).toBe(100000);
        expect(st.budget_operator).toBe("lt");
        expect(st.preferred_budget_vnd).toBe(95000);

        // Actively raise cap to <= 120k
        const rCap = await rt.engine.handleTurn({
          tokenHash: hash,
          requestId: "req-c2-seq-3",
          body: { client_message_id: "c2-s3", message: "Tăng lên tối đa 120k" },
          overrides: { now: FIXED_NOW }
        });
        const bCap = rCap.body as ChatResponseBody;
        expect(bCap.status).toBe("answered");
        expect(bCap.products.every((p) => (p.price_vnd ?? 0) <= 120000)).toBe(true);
        st = await readStoredState(db, conv.id);
        expect(st.budget_operator).toBe("lte");
        expect(st.budget_amount_vnd).toBe(120000);

        // Actively remove budget cap
        const rNoCap = await rt.engine.handleTurn({
          tokenHash: hash,
          requestId: "req-c2-seq-4",
          body: { client_message_id: "c2-s4", message: "Bỏ giới hạn giá đi" },
          overrides: { now: FIXED_NOW }
        });
        const bNoCap = rNoCap.body as ChatResponseBody;
        expect(bNoCap.status).toBe("answered");
        st = await readStoredState(db, conv.id);
        expect(st.budget_amount_vnd).toBeNull();
        expect(st.budget_operator).toBeNull();
        expect(st.required_features).toContain("remote");
      }

      // Contradictory sentence ("dưới 100k nhưng ưu tiên khoảng 180k" or "có remote nhưng không lấy loại có remote")
      {
        const tok = generateSessionToken();
        const hash = hashSessionToken(tok, TEST_HMAC);
        await rt.conversations.createConversation(hash, 24, FIXED_NOW);
        const rContra = await rt.engine.handleTurn({
          tokenHash: hash,
          requestId: "req-c2-contra",
          body: {
            client_message_id: "c2-contra",
            message: "Tìm đèn học dưới 100k nhưng ưu tiên khoảng 180k"
          },
          overrides: { now: FIXED_NOW }
        });
        const bContra = rContra.body as ChatResponseBody;
        expect(bContra.status).toBe("needs_clarification");
        expect(bContra.products).toHaveLength(0);
      }
    });
  });

  describe("Case D — Stock requirement phrasing & in_stock/out_of_stock/unknown handling", () => {
    it("D1: 'phải còn hàng', 'bắt buộc còn hàng', and 'chỉ lấy hàng có sẵn' all return unknown with 0 cards on G0 (all unknown stock), never claiming out of stock", async () => {
      const config = loadConfig({
        APP_ENV: "test",
        PAYLOAD_HMAC_KEY: TEST_HMAC,
        LLM_ENABLED: "false"
      });
      const rt = await createAppRuntime({
        config,
        db,
        fixtureSnapshot: structuredClone(G0_CATALOG),
        knowledgeDocs: [],
        contactConfig: null,
        overrides: { now: FIXED_NOW }
      });

      const prompts = [
        "Tìm đèn học có remote, phải còn hàng, dưới 200k",
        "Tìm đèn học có remote, bắt buộc còn hàng, dưới 200k",
        "Tìm đèn học có remote, chỉ lấy hàng có sẵn, dưới 200k"
      ];

      for (let i = 0; i < prompts.length; i++) {
        const tok = generateSessionToken();
        const hash = hashSessionToken(tok, TEST_HMAC);
        const conv = await rt.conversations.createConversation(hash, 24, FIXED_NOW);
        const res = await rt.engine.handleTurn({
          tokenHash: hash,
          requestId: `req-d1-${i}`,
          body: { client_message_id: `d1-${i}`, message: prompts[i]! },
          overrides: { now: FIXED_NOW }
        });
        expect(res.httpStatus, prompts[i]).toBe(200);
        const body = res.body as ChatResponseBody;
        expect(body.status, prompts[i]).toBe("unknown");
        expect(body.outcomes[0]?.result, prompts[i]).toBe("unknown");
        expect(body.products, prompts[i]).toHaveLength(0);
        expect(body.answer, prompts[i]).not.toMatch(/đã hết hàng|hết hàng/i);
        const st = await readStoredState(db, conv.id);
        expect(st.require_in_stock, prompts[i]).toBe(true);
      }
    });

    it("D2: 'không cần còn hàng' removes require_in_stock while preserving budget & remote, and synthetic catalog separates in_stock/out_of_stock/unknown", async () => {
      const config = loadConfig({
        APP_ENV: "test",
        PAYLOAD_HMAC_KEY: TEST_HMAC,
        LLM_ENABLED: "false"
      });

      // Turn 1 require in stock -> Turn 2 "không cần còn hàng" on G0
      {
        const rt = await createAppRuntime({
          config,
          db,
          fixtureSnapshot: structuredClone(G0_CATALOG),
          knowledgeDocs: [],
          contactConfig: null,
          overrides: { now: FIXED_NOW }
        });
        const tok = generateSessionToken();
        const hash = hashSessionToken(tok, TEST_HMAC);
        const conv = await rt.conversations.createConversation(hash, 24, FIXED_NOW);

        const r1 = await rt.engine.handleTurn({
          tokenHash: hash,
          requestId: "req-d2-1",
          body: {
            client_message_id: "d2-1",
            message: "Tìm đèn học có remote, bắt buộc còn hàng, dưới 100k"
          },
          overrides: { now: FIXED_NOW }
        });
        expect((r1.body as ChatResponseBody).status).toBe("unknown");

        const r2 = await rt.engine.handleTurn({
          tokenHash: hash,
          requestId: "req-d2-2",
          body: {
            client_message_id: "d2-2",
            message: "Không cần còn hàng cũng được"
          },
          overrides: { now: FIXED_NOW }
        });
        const b2 = r2.body as ChatResponseBody;
        expect(b2.status).toBe("answered");
        expect(b2.products.length).toBeGreaterThan(0);
        expect(b2.products.every((p) => (p.price_vnd ?? 999999) < 100000)).toBe(true);
        const st = await readStoredState(db, conv.id);
        expect(st.require_in_stock).toBe(false);
        expect(st.budget_amount_vnd).toBe(100000);
        expect(st.required_features).toContain("remote");
      }

      // Synthetic catalog with in_stock, out_of_stock, and unknown
      {
        const synCatalog: CatalogSnapshot = {
          source_id: "syn-stock",
          source_updated_at: null,
          retrieved_at: FIXED_NOW.toISOString(),
          catalog_version: "syn-stock-1",
          currency: "VND",
          synthetic: true,
          products: [
            {
              product_id: "P1",
              name: "Đèn P1",
              category: "study_lamp",
              active: true,
              product_url: "https://denhocluna.netlify.app/#sp/P1",
              image_url: null,
              listing_price_vnd: 120000
            },
            {
              product_id: "P2",
              name: "Đèn P2",
              category: "study_lamp",
              active: true,
              product_url: "https://denhocluna.netlify.app/#sp/P2",
              image_url: null,
              listing_price_vnd: 110000
            },
            {
              product_id: "P3",
              name: "Đèn P3",
              category: "study_lamp",
              active: true,
              product_url: "https://denhocluna.netlify.app/#sp/P3",
              image_url: null,
              listing_price_vnd: 105000
            }
          ],
          variants: [
            {
              variant_id: "P1:remote",
              product_id: "P1",
              category: "study_lamp",
              label: "P1 Remote",
              source_option: "Remote",
              price_vnd: 120000,
              stock_status: "in_stock",
              verified_features: { remote: true },
              dimensions: {},
              included_accessories: null,
              accessories_complete: false,
              evidence: "syn"
            },
            {
              variant_id: "P2:remote",
              product_id: "P2",
              category: "study_lamp",
              label: "P2 Remote",
              source_option: "Remote",
              price_vnd: 110000,
              stock_status: "out_of_stock",
              verified_features: { remote: true },
              dimensions: {},
              included_accessories: null,
              accessories_complete: false,
              evidence: "syn"
            },
            {
              variant_id: "P3:remote",
              product_id: "P3",
              category: "study_lamp",
              label: "P3 Remote",
              source_option: "Remote",
              price_vnd: 105000,
              stock_status: "unknown",
              verified_features: { remote: true },
              dimensions: {},
              included_accessories: null,
              accessories_complete: false,
              evidence: "syn"
            }
          ]
        };
        const rt = await createAppRuntime({
          config,
          db,
          fixtureSnapshot: synCatalog,
          knowledgeDocs: [],
          contactConfig: null,
          overrides: { now: FIXED_NOW }
        });

        // Require in_stock -> ONLY P1:remote returned (P2 out_of_stock excluded, P3 unknown excluded)
        const tokA = generateSessionToken();
        const hashA = hashSessionToken(tokA, TEST_HMAC);
        await rt.conversations.createConversation(hashA, 24, FIXED_NOW);
        const rIn = await rt.engine.handleTurn({
          tokenHash: hashA,
          requestId: "req-d2-syn-in",
          body: {
            client_message_id: "d2-syn-in",
            message: "Tìm đèn học có remote, bắt buộc còn hàng, dưới 200k"
          },
          overrides: { now: FIXED_NOW }
        });
        const bIn = rIn.body as ChatResponseBody;
        expect(bIn.status).toBe("answered");
        expect(bIn.products.map((p) => p.variant_id)).toEqual(["P1:remote"]);

        // Not requiring in_stock -> P3 (unknown) and P1 (in_stock) allowed, P2 (out_of_stock) excluded
        const tokB = generateSessionToken();
        const hashB = hashSessionToken(tokB, TEST_HMAC);
        await rt.conversations.createConversation(hashB, 24, FIXED_NOW);
        const rAny = await rt.engine.handleTurn({
          tokenHash: hashB,
          requestId: "req-d2-syn-any",
          body: {
            client_message_id: "d2-syn-any",
            message: "Tìm đèn học có remote dưới 200k"
          },
          overrides: { now: FIXED_NOW }
        });
        const bAny = rAny.body as ChatResponseBody;
        expect(bAny.status).toBe("answered");
        expect(bAny.products.map((p) => p.variant_id)).toEqual(["P3:remote", "P1:remote"]);
        expect(bAny.products.some((p) => p.variant_id === "P2:remote")).toBe(false);
      }
    });
  });

  describe("Case E — General guidance blocks unverified stock/warranty/shipping claims (with & without numbers)", () => {
    it("E1 & E2: strips fabricated general_tip claims (99-year warranty, in-stock, free nationwide shipping) while returning safe reading-corner advice", async () => {
      const injectedTips = [
        {
          id: "numbered_warranty_and_stock",
          tip: "Bạn nên đặt đèn bên trái bàn đọc sách. Tất cả đèn Luna hiện đều còn hàng sẵn và bảo hành 99 năm.",
          forbiddenRe: /còn hàng|bảo hành\s*99|99\s*năm/i
        },
        {
          id: "unnumbered_shipping_promise",
          tip: "Góc đọc sách nên có ánh sáng dịu. Shop miễn phí giao hàng toàn quốc và đổi trả miễn phí trọn đời.",
          forbiddenRe: /miễn phí giao hàng|giao hàng toàn quốc|đổi trả/i
        }
      ];

      for (const tc of injectedTips) {
        const config = loadConfig({
          APP_ENV: "test",
          PAYLOAD_HMAC_KEY: TEST_HMAC,
          LLM_ENABLED: "true",
          LLM_API_KEY: "mock-key-only",
          LLM_SYNTHESIS_ENABLED: "false",
          GENERAL_GUIDANCE_ENABLED: "true"
        });

        const rt = await createAppRuntime({
          config,
          db,
          fixtureSnapshot: structuredClone(G0_CATALOG),
          knowledgeDocs: [],
          contactConfig: null,
          overrides: { now: FIXED_NOW },
          llmFetchImpl: async () =>
            Response.json({
              choices: [
                {
                  finish_reason: "stop",
                  message: {
                    content: JSON.stringify({
                      intents: ["general_guidance"],
                      changes: [],
                      references: [],
                      proposed_tools: [],
                      target_product_ids: [],
                      target_variant_ids: [],
                      topic: null,
                      general_tip: tc.tip,
                      needs_human: false
                    })
                  }
                }
              ],
              usage: { prompt_tokens: 90, completion_tokens: 35 }
            })
        });

        const tok = generateSessionToken();
        const hash = hashSessionToken(tok, TEST_HMAC);
        await rt.conversations.createConversation(hash, 24, FIXED_NOW);

        const res = await rt.engine.handleTurn({
          tokenHash: hash,
          requestId: `req-e-${tc.id}`,
          body: {
            client_message_id: `e-${tc.id}`,
            message: "Mình nên bố trí góc đọc sách ra sao?"
          },
          overrides: { now: FIXED_NOW }
        });

        expect(res.httpStatus, tc.id).toBe(200);
        const body = res.body as ChatResponseBody;
        expect(body.status, tc.id).toBe("answered");
        expect(body.general_guidance_label, tc.id).toBe("Gợi ý chung");
        expect(body.outcomes[0]?.intent, tc.id).toBe("general_guidance");
        expect(body.outcomes[0]?.result, tc.id).toBe("answered");
        expect(body.outcomes[0]?.reason, tc.id).toBe("general_guidance");
        expect(body.outcomes[0]?.evidence_ids, tc.id).toEqual([]);
        expect(body.citations, tc.id).toEqual([]);
        expect(body.answer, tc.id).toContain("Gợi ý chung");
        expect(body.answer, tc.id).not.toMatch(tc.forbiddenRe);
        // Must still offer genuinely useful reading-corner layout advice
        expect(body.answer, tc.id).toMatch(/ánh sáng|đổ bóng|góc|bàn|chói/i);
      }
    });
  });
});
