import { z } from "zod";
import type { AppConfig } from "../config/env.js";
import type { LunaRepository } from "../db/repository.js";
import { redactPii } from "./privacy.js";

export const ALLOWED_TOOLS = [
  "search_products",
  "get_product_details",
  "search_knowledge"
] as const;

export const planChangeSchema = z
  .object({
    field: z.enum([
      "category",
      "budget_amount_vnd",
      "budget_min_vnd",
      "budget_operator",
      "preferred_budget_vnd",
      "required_features",
      "preferred_features",
      "excluded_features",
      "require_in_stock",
      "mount_type"
    ]),
    op: z.enum(["set", "add", "remove", "clear"]),
    value: z.union([z.string(), z.number(), z.boolean(), z.array(z.string()), z.null()]).optional()
  })
  .strict();

export const llmAnalysisPlanSchema = z
  .object({
    intents: z
      .array(
        z.enum([
          "recommend",
          "price",
          "compare",
          "price_diff",
          "feature_check",
          "accessories",
          "spec_check",
          "stock_check",
          "policy",
          "usage_guide",
          "safety_hazard",
          "human_contact",
          "order_issue",
          "complaint",
          "zalo_followup",
          "general_guidance",
          "medical_or_safety_guarantee",
          "delivery_eta",
          "greeting",
          "out_of_scope"
        ])
      )
      .min(1)
      .max(5),
    changes: z.array(planChangeSchema).default([]),
    references: z.array(z.string()).default([]),
    proposed_tools: z.array(z.enum(ALLOWED_TOOLS)).default([]),
    target_product_ids: z.array(z.string()).default([]),
    target_variant_ids: z.array(z.string()).default([]),
    topic: z.string().nullable().optional(),
    general_tip: z.string().max(320).nullable().optional(),
    needs_human: z.boolean().default(false)
  })
  .strict();

export type LlmAnalysisPlan = z.infer<typeof llmAnalysisPlanSchema>;

export const llmSynthesisSchema = z
  .object({
    summary: z.string().min(1).max(600),
    cited_evidence_ids: z.array(z.string()).default([])
  })
  .strict();

export type LlmSynthesisOutput = z.infer<typeof llmSynthesisSchema>;

export interface LlmAttemptRecord {
  stage: "analyze" | "synthesize";
  attempt: number;
  status: "ok" | "http_error" | "timeout" | "schema_error" | "quota_denied" | "circuit_open";
  http_status?: number;
  latency_ms: number;
  finish_reason?: string;
  input_tokens?: number | null;
  output_tokens?: number | null;
  retry_after_seconds?: number;
  request_id?: string | null;
  error_summary?: string;
  mock?: boolean;
}

export interface LlmUsageSummary {
  model_calls: number;
  input_tokens: number;
  output_tokens: number;
  cost_usd: number;
  unreconciled: boolean;
}

export type LlmCallOutcome<T> =
  | {
      ok: true;
      data: T;
      attempt: LlmAttemptRecord;
      usage: { input_tokens: number | null; output_tokens: number | null; cost_usd: number | null };
    }
  | {
      ok: false;
      code:
        | "MODEL_UNAVAILABLE"
        | "TURN_TIMEOUT"
        | "SCHEMA_INVALID"
        | "AUTH_OR_CONFIG_ERROR"
        | "QUOTA_EXCEEDED";
      retryable: boolean;
      retryAfterSeconds?: number;
      attempt: LlmAttemptRecord;
    };

export const ANALYSIS_JSON_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: [
    "intents",
    "changes",
    "references",
    "proposed_tools",
    "target_product_ids",
    "target_variant_ids",
    "topic",
    "general_tip",
    "needs_human"
  ],
  properties: {
    intents: {
      type: "array",
      minItems: 1,
      maxItems: 5,
      items: {
        type: "string",
        enum: [
          "recommend",
          "price",
          "compare",
          "price_diff",
          "feature_check",
          "accessories",
          "spec_check",
          "stock_check",
          "policy",
          "usage_guide",
          "safety_hazard",
          "human_contact",
          "order_issue",
          "complaint",
          "zalo_followup",
          "general_guidance",
          "medical_or_safety_guarantee",
          "delivery_eta",
          "greeting",
          "out_of_scope"
        ]
      }
    },
    changes: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["field", "op", "value"],
        properties: {
          field: {
            type: "string",
            enum: [
              "category",
              "budget_amount_vnd",
              "budget_min_vnd",
              "budget_operator",
              "preferred_budget_vnd",
              "required_features",
              "preferred_features",
              "excluded_features",
              "require_in_stock",
              "mount_type"
            ]
          },
          op: { type: "string", enum: ["set", "add", "remove", "clear"] },
          value: {
            anyOf: [
              { type: "string" },
              { type: "number" },
              { type: "boolean" },
              { type: "array", items: { type: "string" } },
              { type: "null" }
            ]
          }
        }
      }
    },
    references: { type: "array", items: { type: "string" } },
    proposed_tools: {
      type: "array",
      items: { type: "string", enum: [...ALLOWED_TOOLS] }
    },
    target_product_ids: { type: "array", items: { type: "string" } },
    target_variant_ids: { type: "array", items: { type: "string" } },
    topic: { anyOf: [{ type: "string" }, { type: "null" }] },
    general_tip: { anyOf: [{ type: "string" }, { type: "null" }] },
    needs_human: { type: "boolean" }
  }
} as const;

export const SYNTHESIS_JSON_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["summary", "cited_evidence_ids"],
  properties: {
    summary: { type: "string" },
    cited_evidence_ids: { type: "array", items: { type: "string" } }
  }
} as const;

export interface FptClientOptions {
  config: AppConfig;
  repo?: LunaRepository;
  fetchImpl?: typeof fetch;
  onOutgoingPayload?: (payload: Record<string, unknown>) => void;
}

export class FptDeepSeekClient {
  private consecutiveFailures = 0;
  private circuitOpenUntilMs = 0;
  private cooldownUntilMs = 0;
  private readonly fetchImpl: typeof fetch;

  constructor(private readonly opts: FptClientOptions) {
    this.fetchImpl = opts.fetchImpl ?? fetch;
  }

  isConfiguredForLive(): boolean {
    const c = this.opts.config;
    return (
      c.llmEnabled &&
      Boolean(c.llmApiKey.trim()) &&
      c.llmProvider === "fpt" &&
      c.llmBaseUrl === "https://token-api.fpt.ai/v1" &&
      c.llmModel === "DeepSeek-V4.1-Flash-1214"
    );
  }

  estimateTokens(text: string): number {
    return Math.ceil(text.length / 3.5);
  }

  computeCostUsd(inputTokens: number, outputTokens: number): number {
    const c = this.opts.config;
    return (
      (inputTokens * c.llmInputCostPer1MUsd + outputTokens * c.llmOutputCostPer1MUsd) / 1_000_000
    );
  }

  resetCircuit(): void {
    this.consecutiveFailures = 0;
    this.circuitOpenUntilMs = 0;
    this.cooldownUntilMs = 0;
  }

  async analyze(params: {
    redactedMessage: string;
    minimalState: Record<string, unknown>;
    recentTurns: Array<{ role: "user" | "assistant"; text: string }>;
    remainingMs: number;
    attemptNumber: number;
    preservedCatalogIds?: ReadonlySet<string>;
  }): Promise<LlmCallOutcome<LlmAnalysisPlan>> {
    const systemPrompt = [
      "Bạn là bộ phân tích ý định cho Luna Chatbot (bán đèn học, đèn ngủ, phụ kiện tại Việt Nam).",
      "CHỈ trả về JSON đúng schema. KHÔNG bịa giá, URL, tồn kho, chính sách hay tên công cụ ngoài danh sách cho phép.",
      "Mảng intents BẮT BUỘC có ít nhất 1 phần tử (tuyệt đối không để rỗng []).",
      "Công cụ chỉ đọc hợp lệ: search_products, get_product_details, search_knowledge.",
      "Nếu khách mô tả bối cảnh sử dụng (góc học chật, ký túc xá, học khuya gọn nhẹ...) và muốn gợi ý chọn đèn, hãy đưa cả 'general_guidance' và 'recommend' vào intents, đồng thời set category='study_lamp' (hoặc 'night_lamp') và mount_type hợp lệ ('clamp', 'wall_mount', 'foldable', 'desk_stand') trong changes khi phù hợp.",
      "Khi intents có 'general_guidance', hãy điền general_tip là lời khuyên tiếng Việt ngắn gọn (dưới 200 ký tự), đúng trọng tâm câu hỏi của khách, KHÔNG nhắc giá tiền hay thông số số học (đ, k, cm, mAh, lumen).",
      "Phân biệt rõ 'dưới' (lt), 'tối đa' (lte) và 'khoảng' (preferred_budget_vnd).",
      "Phân biệt phủ định ('không lấy remote' -> excluded_features) với bỏ yêu cầu ('không cần remote' -> remove required_features)."
    ].join("\n");

    const safeMessage = redactPii(params.redactedMessage, params.preservedCatalogIds).redacted;
    const safeHistory = params.recentTurns
      .slice(-this.opts.config.maxContextTurns)
      .map((t) => ({
        role: t.role,
        content: redactPii(t.text, params.preservedCatalogIds).redacted.slice(0, 300)
      }));

    const userContent = JSON.stringify({
      message: safeMessage,
      state: params.minimalState
    });

    const messages = [
      { role: "system", content: systemPrompt },
      ...safeHistory,
      { role: "user", content: userContent }
    ];

    return this.callStructured({
      stage: "analyze",
      attemptNumber: params.attemptNumber,
      messages,
      schemaName: "luna_analyze_v3",
      schema: ANALYSIS_JSON_SCHEMA,
      validator: llmAnalysisPlanSchema,
      remainingMs: params.remainingMs
    });
  }

  async synthesize(params: {
    redactedMessage: string;
    verifiedEvidence: Array<{ evidence_id: string; summary: string }>;
    remainingMs: number;
    attemptNumber: number;
    preservedCatalogIds?: ReadonlySet<string>;
  }): Promise<LlmCallOutcome<LlmSynthesisOutput>> {
    const systemPrompt = [
      "Bạn tổng hợp câu trả lời so sánh ngắn gọn bằng tiếng Việt dựa HOÀN TOÀN vào danh sách căn cứ đã kiểm tra.",
      "KHÔNG tự thêm giá, thông số, phụ kiện hay chính sách không có trong căn cứ.",
      "Nếu có trường chưa rõ, giữ nguyên là chưa xác nhận. Trả về JSON đúng schema."
    ].join("\n");

    const safeMessage = redactPii(params.redactedMessage, params.preservedCatalogIds).redacted;
    const messages = [
      { role: "system", content: systemPrompt },
      {
        role: "user",
        content: JSON.stringify({
          question: safeMessage,
          evidence: params.verifiedEvidence
        })
      }
    ];

    return this.callStructured({
      stage: "synthesize",
      attemptNumber: params.attemptNumber,
      messages,
      schemaName: "luna_synthesize_v3",
      schema: SYNTHESIS_JSON_SCHEMA,
      validator: llmSynthesisSchema,
      remainingMs: params.remainingMs
    });
  }

  private async callStructured<T>(params: {
    stage: "analyze" | "synthesize";
    attemptNumber: number;
    messages: Array<{ role: string; content: string }>;
    schemaName: string;
    schema: Record<string, unknown>;
    validator: z.ZodType<T, z.ZodTypeDef, unknown>;
    remainingMs: number;
  }): Promise<LlmCallOutcome<T>> {
    const c = this.opts.config;
    const started = performance.now();
    const nowMs = Date.now();

    if (nowMs < this.circuitOpenUntilMs || nowMs < this.cooldownUntilMs) {
      const retryAfterSeconds = Math.max(
        1,
        Math.ceil((Math.max(this.circuitOpenUntilMs, this.cooldownUntilMs) - nowMs) / 1000)
      );
      return {
        ok: false,
        code: "MODEL_UNAVAILABLE",
        retryable: false,
        retryAfterSeconds,
        attempt: {
          stage: params.stage,
          attempt: params.attemptNumber,
          status: "circuit_open",
          latency_ms: 0,
          retry_after_seconds: retryAfterSeconds
        }
      };
    }

    if (!c.llmEnabled || !c.llmApiKey.trim()) {
      return {
        ok: false,
        code: "MODEL_UNAVAILABLE",
        retryable: false,
        attempt: {
          stage: params.stage,
          attempt: params.attemptNumber,
          status: "http_error",
          latency_ms: 0
        }
      };
    }

    const timeoutMs = Math.max(
      1,
      Math.floor(Math.min(c.modelTimeoutSeconds * 1000, Math.max(200, params.remainingMs)))
    );
    if (params.remainingMs <= 150) {
      return {
        ok: false,
        code: "TURN_TIMEOUT",
        retryable: false,
        attempt: {
          stage: params.stage,
          attempt: params.attemptNumber,
          status: "timeout",
          latency_ms: 0
        }
      };
    }

    // Trim oldest history if input estimate exceeds MAX_MODEL_INPUT_TOKENS (never silently cut current message!)
    const trimmedMessages = [...params.messages];
    const schemaChars = JSON.stringify(params.schema).length;
    while (
      trimmedMessages.length > 2 &&
      this.estimateTokens(
        trimmedMessages.map((m) => m.content).join("\n") + " ".repeat(schemaChars)
      ) > c.maxModelInputTokens
    ) {
      trimmedMessages.splice(1, 1);
    }

    const estimatedInputTokens = Math.min(
      c.maxModelInputTokens,
      this.estimateTokens(trimmedMessages.map((m) => m.content).join("\n")) +
        Math.ceil(schemaChars / 4)
    );
    const maxOutputTokens = Math.min(500, c.maxModelOutputTokens);
    const estimatedCostUsd = this.computeCostUsd(estimatedInputTokens, maxOutputTokens);

    // Reserve shared quota in PostgreSQL before calling FPT
    let leaseId: string | undefined;
    if (this.opts.repo) {
      const reserve = await this.opts.repo.reserveLlmQuota({
        estimatedInputTokens,
        maxOutputTokens,
        estimatedCostUsd,
        rpmBudget: c.llmRpmBudget,
        tpmBudget: c.llmTpmBudget,
        dailyRequestLimit: c.dailyRequestLimit,
        dailyBudgetUsd: c.dailyBudgetUsd,
        maxConcurrency: c.modelConcurrency,
        leaseTtlSeconds: Math.ceil(c.modelTimeoutSeconds) + 5
      });
      if (!reserve.allowed) {
        return {
          ok: false,
          code: "QUOTA_EXCEEDED",
          retryable: false,
          retryAfterSeconds: reserve.retryAfterSeconds,
          attempt: {
            stage: params.stage,
            attempt: params.attemptNumber,
            status: "quota_denied",
            latency_ms: Math.round(performance.now() - started),
            retry_after_seconds: reserve.retryAfterSeconds
          }
        };
      }
      leaseId = reserve.leaseId;
    }

    const body = {
      model: c.llmModel,
      messages: trimmedMessages,
      max_tokens: maxOutputTokens,
      stream: false,
      chat_template_kwargs: { thinking: false },
      response_format: {
        type: "json_schema",
        json_schema: {
          name: params.schemaName,
          strict: true,
          schema: params.schema
        }
      }
    };

    if (this.opts.onOutgoingPayload) {
      this.opts.onOutgoingPayload(body);
    }

    const endpoint = `${c.llmBaseUrl.replace(/\/+$/, "")}/chat/completions`;
    let res: Response;
    try {
      res = await this.fetchImpl(endpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${c.llmApiKey}`
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
        redirect: "error"
      });
    } catch (err) {
      const latency = Math.round(performance.now() - started);
      this.recordFailure();
      if (this.opts.repo && leaseId) {
        // Request may have reached provider; mark unreconciled instead of writing 0
        await this.opts.repo
          .reconcileLlmQuota({
            leaseId,
            actualInputTokens: null,
            actualOutputTokens: null,
            actualCostUsd: null
          })
          .catch(() => undefined);
      }
      const isTimeout = err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError");
      const errDetail =
        err instanceof Error
          ? redactPii(`${err.name}: ${err.message}`).redacted.slice(0, 140)
          : "fetch_failed";
      return {
        ok: false,
        code: isTimeout ? "TURN_TIMEOUT" : "MODEL_UNAVAILABLE",
        retryable: true,
        attempt: {
          stage: params.stage,
          attempt: params.attemptNumber,
          status: isTimeout ? "timeout" : "http_error",
          latency_ms: latency,
          error_summary: errDetail
        }
      };
    }

    const latency = Math.round(performance.now() - started);
    const providerReqId = res.headers.get("x-request-id");

    // 429 rate limit from FPT: honor Retry-After, do NOT wait 60s or retry immediately!
    if (res.status === 429) {
      const retryAfterRaw = res.headers.get("retry-after");
      const retryAfterSeconds = retryAfterRaw ? Math.max(1, Number.parseInt(retryAfterRaw, 10) || 10) : 10;
      this.cooldownUntilMs = Date.now() + Math.min(retryAfterSeconds, 120) * 1000;
      if (this.opts.repo && leaseId) {
        await this.opts.repo
          .reconcileLlmQuota({
            leaseId,
            actualInputTokens: 0,
            actualOutputTokens: 0,
            actualCostUsd: 0,
            wasPreSendAbort: true
          })
          .catch(() => undefined);
      }
      return {
        ok: false,
        code: "MODEL_UNAVAILABLE",
        retryable: false,
        retryAfterSeconds,
        attempt: {
          stage: params.stage,
          attempt: params.attemptNumber,
          status: "http_error",
          http_status: 429,
          latency_ms: latency,
          retry_after_seconds: retryAfterSeconds,
          request_id: providerReqId
        }
      };
    }

    // 400/401/403/404: stop retry, NEVER turn into customer 401 session error!
    if (res.status >= 400 && res.status < 500) {
      const rawErrText = await res.text().catch(() => "");
      const safeErrSummary = redactPii(rawErrText).redacted.replace(/\s+/g, " ").trim().slice(0, 180);
      if (this.opts.repo && leaseId) {
        await this.opts.repo
          .reconcileLlmQuota({
            leaseId,
            actualInputTokens: 0,
            actualOutputTokens: 0,
            actualCostUsd: 0,
            wasPreSendAbort: true
          })
          .catch(() => undefined);
      }
      return {
        ok: false,
        code: "AUTH_OR_CONFIG_ERROR",
        retryable: false,
        attempt: {
          stage: params.stage,
          attempt: params.attemptNumber,
          status: "http_error",
          http_status: res.status,
          latency_ms: latency,
          request_id: providerReqId,
          ...(safeErrSummary ? { error_summary: safeErrSummary } : {})
        }
      };
    }

    if (res.status >= 500) {
      const rawErrText = await res.text().catch(() => "");
      const safeErrSummary = redactPii(rawErrText).redacted.replace(/\s+/g, " ").trim().slice(0, 160);
      this.recordFailure();
      if (this.opts.repo && leaseId) {
        await this.opts.repo
          .reconcileLlmQuota({
            leaseId,
            actualInputTokens: null,
            actualOutputTokens: null,
            actualCostUsd: null
          })
          .catch(() => undefined);
      }
      return {
        ok: false,
        code: "MODEL_UNAVAILABLE",
        retryable: true,
        attempt: {
          stage: params.stage,
          attempt: params.attemptNumber,
          status: "http_error",
          http_status: res.status,
          latency_ms: latency,
          request_id: providerReqId,
          ...(safeErrSummary ? { error_summary: safeErrSummary } : {})
        }
      };
    }

    // Parse 200 JSON safely
    let payload: Record<string, unknown>;
    try {
      payload = (await res.json()) as Record<string, unknown>;
    } catch {
      if (this.opts.repo && leaseId) {
        await this.opts.repo
          .reconcileLlmQuota({
            leaseId,
            actualInputTokens: null,
            actualOutputTokens: null,
            actualCostUsd: null
          })
          .catch(() => undefined);
      }
      return {
        ok: false,
        code: "SCHEMA_INVALID",
        retryable: false,
        attempt: {
          stage: params.stage,
          attempt: params.attemptNumber,
          status: "schema_error",
          http_status: res.status,
          latency_ms: latency,
          request_id: providerReqId
        }
      };
    }

    const usageObj = (payload.usage as Record<string, unknown> | undefined) ?? undefined;
    const inputTokens =
      typeof usageObj?.prompt_tokens === "number" ? usageObj.prompt_tokens : null;
    const outputTokens =
      typeof usageObj?.completion_tokens === "number" ? usageObj.completion_tokens : null;
    const costUsd =
      inputTokens !== null && outputTokens !== null
        ? this.computeCostUsd(inputTokens, outputTokens)
        : null;

    if (this.opts.repo && leaseId) {
      await this.opts.repo
        .reconcileLlmQuota({
          leaseId,
          actualInputTokens: inputTokens,
          actualOutputTokens: outputTokens,
          actualCostUsd: costUsd
        })
        .catch(() => undefined);
    }

    const choices = Array.isArray(payload.choices) ? payload.choices : [];
    const firstChoice = choices[0] as Record<string, unknown> | undefined;
    const finishReason =
      typeof firstChoice?.finish_reason === "string" ? firstChoice.finish_reason : undefined;
    const messageObj = firstChoice?.message as Record<string, unknown> | undefined;
    const content = typeof messageObj?.content === "string" ? messageObj.content : null;

    if (!content || finishReason !== "stop") {
      return {
        ok: false,
        code: "SCHEMA_INVALID",
        retryable: false,
        attempt: {
          stage: params.stage,
          attempt: params.attemptNumber,
          status: "schema_error",
          http_status: res.status,
          finish_reason: finishReason,
          latency_ms: latency,
          input_tokens: inputTokens,
          output_tokens: outputTokens,
          request_id: providerReqId,
          error_summary: !content ? `empty_content(finish=${finishReason ?? "none"})` : `finish_reason=${finishReason}`
        }
      };
    }

    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(content);
    } catch {
      return {
        ok: false,
        code: "SCHEMA_INVALID",
        retryable: false,
        attempt: {
          stage: params.stage,
          attempt: params.attemptNumber,
          status: "schema_error",
          http_status: res.status,
          finish_reason: finishReason,
          latency_ms: latency,
          input_tokens: inputTokens,
          output_tokens: outputTokens,
          request_id: providerReqId,
          error_summary: "json_parse_failed"
        }
      };
    }

    const validated = params.validator.safeParse(parsedJson);
    if (!validated.success) {
      const issues = validated.error.issues
        .slice(0, 3)
        .map((i) => `${i.path.join(".") || "root"}:${i.code}`)
        .join("; ");
      return {
        ok: false,
        code: "SCHEMA_INVALID",
        retryable: false,
        attempt: {
          stage: params.stage,
          attempt: params.attemptNumber,
          status: "schema_error",
          http_status: res.status,
          finish_reason: finishReason,
          latency_ms: latency,
          input_tokens: inputTokens,
          output_tokens: outputTokens,
          request_id: providerReqId,
          error_summary: `zod(${issues})`.slice(0, 160)
        }
      };
    }

    this.consecutiveFailures = 0;
    return {
      ok: true,
      data: validated.data,
      usage: {
        input_tokens: inputTokens,
        output_tokens: outputTokens,
        cost_usd: costUsd
      },
      attempt: {
        stage: params.stage,
        attempt: params.attemptNumber,
        status: "ok",
        http_status: res.status,
        finish_reason: finishReason,
        latency_ms: latency,
        input_tokens: inputTokens,
        output_tokens: outputTokens,
        request_id: providerReqId
      }
    };
  }

  private recordFailure(): void {
    this.consecutiveFailures += 1;
    if (this.consecutiveFailures >= 3) {
      this.circuitOpenUntilMs = Date.now() + 15_000;
    }
  }
}
