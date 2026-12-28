import crypto from "node:crypto";
import { z } from "zod";
import {
  getProductDetails,
  searchProducts,
  type ProductDetailsResult,
  type SearchProductsOutput
} from "../../catalog/index.js";
import type { KnowledgeService, SearchKnowledgeResult } from "../../knowledge/index.js";
import type { TurnContext } from "../context/turnContext.js";

export const READ_ONLY_TOOL_NAMES = [
  "search_products",
  "get_product_details",
  "search_knowledge"
] as const;

export type ReadOnlyToolName = (typeof READ_ONLY_TOOL_NAMES)[number];

export const ALLOWED_FEATURE_KEYS = [
  "remote",
  "clock",
  "timer",
  "rechargeable",
  "clamp",
  "wall_mount",
  "desk_stand",
  "foldable"
] as const;

export const ALLOWED_MOUNT_TYPES = ["clamp", "wall_mount", "desk_stand", "foldable"] as const;

export const ALLOWED_KNOWLEDGE_TOPICS = [
  "returns",
  "refunds",
  "warranty",
  "shipping",
  "payment",
  "inspection",
  "confirmation",
  "cancellation",
  "usage_guide",
  "safety_notice"
] as const;

export const searchProductsToolInputSchema = z
  .object({
    category: z.enum(["study_lamp", "night_lamp", "accessory"]).nullable().optional(),
    budget_amount_vnd: z.number().int().positive().max(100_000_000).nullable().optional(),
    budget_min_vnd: z.number().int().nonnegative().max(100_000_000).nullable().optional(),
    budget_operator: z.enum(["lt", "lte", "range"]).nullable().optional(),
    preferred_budget_vnd: z.number().int().positive().max(100_000_000).nullable().optional(),
    required_features: z.array(z.enum(ALLOWED_FEATURE_KEYS)).max(8).optional(),
    preferred_features: z.array(z.enum(ALLOWED_FEATURE_KEYS)).max(8).optional(),
    excluded_features: z.array(z.enum(ALLOWED_FEATURE_KEYS)).max(8).optional(),
    require_in_stock: z.boolean().optional(),
    mount_type: z.enum(ALLOWED_MOUNT_TYPES).nullable().optional(),
    query: z.string().max(120).nullable().optional(),
    limit: z.number().int().min(1).max(3).optional(),
    allow_same_product_variants: z.boolean().optional()
  })
  .strict();

export type SearchProductsToolInput = z.infer<typeof searchProductsToolInputSchema>;

export const getProductDetailsToolInputSchema = z
  .object({
    product_ids: z.array(z.string().min(1).max(64)).max(6).optional(),
    variant_ids: z.array(z.string().min(1).max(128)).max(6).optional()
  })
  .strict();

export type GetProductDetailsToolInput = z.infer<typeof getProductDetailsToolInputSchema>;

export const searchKnowledgeToolInputSchema = z
  .object({
    kind: z.enum(["policy", "faq", "usage_guide", "safety_notice"]),
    topic: z.enum(ALLOWED_KNOWLEDGE_TOPICS),
    channel: z.enum(["web", "shopee", "marketplace", "unspecified"]).optional(),
    product_id: z.string().min(1).max(64).nullable().optional(),
    variant_id: z.string().min(1).max(128).nullable().optional()
  })
  .strict();

export type SearchKnowledgeToolInput = z.infer<typeof searchKnowledgeToolInputSchema>;

export type ToolCallRequest =
  | { name: "search_products"; args: SearchProductsToolInput }
  | { name: "get_product_details"; args: GetProductDetailsToolInput }
  | { name: "search_knowledge"; args: SearchKnowledgeToolInput };

export type ToolErrorCode =
  | "INVALID_INPUT"
  | "SEMANTIC_ERROR"
  | "BUDGET_EXCEEDED"
  | "DUPLICATE_BLOCKED"
  | "TIMEOUT"
  | "CATALOG_UNAVAILABLE"
  | "KNOWLEDGE_UNAVAILABLE";

export interface ToolSuccess<T> {
  ok: true;
  tool: ReadOnlyToolName;
  data: T;
  sourceVersion: string | null;
  latencyMs: number;
  cachedSnapshot: boolean;
}

export interface ToolFailure {
  ok: false;
  tool: ReadOnlyToolName;
  errorCode: ToolErrorCode;
  message: string;
  retryable: boolean;
  latencyMs: number;
}

export type ToolResult<T = unknown> = ToolSuccess<T> | ToolFailure;

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return "[" + value.map(canonicalJson).join(",") + "]";
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj)
    .filter((k) => obj[k] !== undefined)
    .sort();
  return "{" + keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(",") + "}";
}

function hashArgs(tool: string, args: unknown): string {
  return crypto
    .createHash("sha256")
    .update(`${tool}:${canonicalJson(args)}`, "utf8")
    .digest("hex")
    .slice(0, 16);
}

function normalizeSearchArgs(raw: SearchProductsToolInput): SearchProductsToolInput {
  const uniqSorted = (arr?: string[]) =>
    arr && arr.length > 0 ? (Array.from(new Set(arr)).sort() as SearchProductsToolInput["required_features"]) : [];
  return {
    category: raw.category ?? null,
    budget_amount_vnd: raw.budget_amount_vnd ?? null,
    budget_min_vnd: raw.budget_min_vnd ?? null,
    budget_operator: raw.budget_operator ?? null,
    preferred_budget_vnd: raw.preferred_budget_vnd ?? null,
    required_features: uniqSorted(raw.required_features),
    preferred_features: uniqSorted(raw.preferred_features),
    excluded_features: uniqSorted(raw.excluded_features),
    require_in_stock: Boolean(raw.require_in_stock),
    mount_type: raw.mount_type ?? null,
    query: raw.query?.trim() ? raw.query.trim().toLowerCase() : null,
    limit: Math.min(Math.max(raw.limit ?? 3, 1), 3),
    allow_same_product_variants: Boolean(raw.allow_same_product_variants)
  };
}

function normalizeDetailsArgs(raw: GetProductDetailsToolInput): GetProductDetailsToolInput {
  return {
    product_ids: Array.from(new Set((raw.product_ids ?? []).map((s) => s.trim()).filter(Boolean))).slice(0, 6),
    variant_ids: Array.from(new Set((raw.variant_ids ?? []).map((s) => s.trim()).filter(Boolean))).slice(0, 6)
  };
}

function normalizeKnowledgeArgs(raw: SearchKnowledgeToolInput): SearchKnowledgeToolInput {
  return {
    kind: raw.kind,
    topic: raw.topic,
    channel: raw.channel ?? "web",
    product_id: raw.product_id?.trim() || null,
    variant_id: raw.variant_id?.trim() || null
  };
}

/**
 * Shared read-only ToolExecutor used by both M1 direct flows and M2 Single Agent.
 * - Server injects time, web channel, session/snapshot, limits and permissions.
 * - Strictly enforces maxToolCallsPerTurn (<=4), maxParallelTools (<=2),
 *   per-tool timeout bounded by turn remaining deadline, and duplicate suppression
 *   keyed by (tool, normalizedArgs, sourceVersion).
 */
export class ReadOnlyToolExecutor {
  private readonly executedKeys = new Set<string>();

  constructor(private readonly knowledgeService: KnowledgeService) {}

  async executeSearchProducts(
    rawInput: unknown,
    ctx: TurnContext,
    opts?: { preReserved?: boolean; allowDuplicate?: boolean }
  ): Promise<ToolResult<SearchProductsOutput>> {
    const started = performance.now();
    const parsed = searchProductsToolInputSchema.safeParse(rawInput);
    if (!parsed.success) {
      return this.recordError("search_products", rawInput, "INVALID_INPUT", "Tham số tìm sản phẩm không hợp lệ.", false, started, ctx);
    }

    const args = normalizeSearchArgs(parsed.data);

    // Semantic validation
    if (args.budget_operator && args.budget_amount_vnd === null) {
      return this.recordError("search_products", args, "SEMANTIC_ERROR", "Thiếu mức ngân sách cho toán tử giá.", false, started, ctx);
    }
    if (args.budget_operator === "range") {
      if (
        args.budget_min_vnd == null ||
        args.budget_amount_vnd == null ||
        args.budget_min_vnd > args.budget_amount_vnd
      ) {
        return this.recordError("search_products", args, "SEMANTIC_ERROR", "Khoảng ngân sách không hợp lệ.", false, started, ctx);
      }
    }
    const reqSet = new Set(args.required_features ?? []);
    for (const ex of args.excluded_features ?? []) {
      if (reqSet.has(ex)) {
        return this.recordError("search_products", args, "SEMANTIC_ERROR", `Mâu thuẫn thuộc tính bắt buộc và loại trừ: ${ex}.`, false, started, ctx);
      }
    }

    if (!opts?.preReserved) {
      if (!ctx.reserveToolCalls(1)) {
        return this.recordError("search_products", args, "BUDGET_EXCEEDED", "Đã vượt giới hạn số lần gọi công cụ trong lượt.", false, started, ctx);
      }
    }

    if (!ctx.hasTimeFor(100)) {
      return this.recordError("search_products", args, "TIMEOUT", "Không còn đủ thời gian xử lý công cụ.", true, started, ctx);
    }

    const hadCachedSnap = ctx.getCachedSnapshot() !== null;
    ctx.enterParallelTool();
    try {
      const snapRes = await ctx.loadCatalogSnapshot();
      if (!snapRes.ok) {
        return this.recordError(
          "search_products",
          args,
          snapRes.code === "TURN_TIMEOUT" ? "TIMEOUT" : "CATALOG_UNAVAILABLE",
          "Nguồn catalog tạm thời không khả dụng.",
          true,
          started,
          ctx
        );
      }

      const sourceVersion = snapRes.snapshot.catalog_version;
      const dedupKey = `search_products|${canonicalJson(args)}|${sourceVersion}`;
      if (!opts?.allowDuplicate && this.executedKeys.has(dedupKey)) {
        ctx.dedupBlocked += 1;
        return this.recordError(
          "search_products",
          args,
          "DUPLICATE_BLOCKED",
          "Đã bỏ qua lệnh tra cứu trùng tham số trên cùng phiên bản dữ liệu.",
          false,
          started,
          ctx,
          "dedup_blocked",
          sourceVersion
        );
      }
      this.executedKeys.add(dedupKey);

      const data = searchProducts(snapRes.snapshot, {
        category: args.category,
        budget_amount_vnd: args.budget_amount_vnd,
        budget_min_vnd: args.budget_min_vnd,
        budget_operator: args.budget_operator,
        preferred_budget_vnd: args.preferred_budget_vnd,
        required_features: args.required_features,
        preferred_features: args.preferred_features,
        excluded_features: args.excluded_features,
        require_in_stock: args.require_in_stock,
        mount_type: args.mount_type,
        query: args.query,
        limit: args.limit,
        allowSameProductVariants: args.allow_same_product_variants
      });

      const latencyMs = Math.round(performance.now() - started);
      ctx.toolLogs.push({
        tool: "search_products",
        normalized_args_hash: hashArgs("search_products", args),
        status: "ok",
        source_version: sourceVersion,
        latency_ms: latencyMs,
        cached_snapshot: hadCachedSnap
      });

      return {
        ok: true,
        tool: "search_products",
        data,
        sourceVersion,
        latencyMs,
        cachedSnapshot: hadCachedSnap
      };
    } finally {
      ctx.leaveParallelTool();
    }
  }

  async executeGetProductDetails(
    rawInput: unknown,
    ctx: TurnContext,
    opts?: { preReserved?: boolean; allowDuplicate?: boolean }
  ): Promise<ToolResult<ProductDetailsResult>> {
    const started = performance.now();
    const parsed = getProductDetailsToolInputSchema.safeParse(rawInput);
    if (!parsed.success) {
      return this.recordError("get_product_details", rawInput, "INVALID_INPUT", "Tham số đọc chi tiết sản phẩm không hợp lệ.", false, started, ctx);
    }

    const args = normalizeDetailsArgs(parsed.data);
    if ((args.product_ids?.length ?? 0) === 0 && (args.variant_ids?.length ?? 0) === 0) {
      return this.recordError("get_product_details", args, "SEMANTIC_ERROR", "Cần ít nhất một product_id hoặc variant_id.", false, started, ctx);
    }

    if (!opts?.preReserved) {
      if (!ctx.reserveToolCalls(1)) {
        return this.recordError("get_product_details", args, "BUDGET_EXCEEDED", "Đã vượt giới hạn số lần gọi công cụ trong lượt.", false, started, ctx);
      }
    }

    if (!ctx.hasTimeFor(100)) {
      return this.recordError("get_product_details", args, "TIMEOUT", "Không còn đủ thời gian xử lý công cụ.", true, started, ctx);
    }

    const hadCachedSnap = ctx.getCachedSnapshot() !== null;
    ctx.enterParallelTool();
    try {
      const snapRes = await ctx.loadCatalogSnapshot();
      if (!snapRes.ok) {
        return this.recordError(
          "get_product_details",
          args,
          snapRes.code === "TURN_TIMEOUT" ? "TIMEOUT" : "CATALOG_UNAVAILABLE",
          "Nguồn catalog tạm thời không khả dụng.",
          true,
          started,
          ctx
        );
      }

      const sourceVersion = snapRes.snapshot.catalog_version;
      const dedupKey = `get_product_details|${canonicalJson(args)}|${sourceVersion}`;
      if (!opts?.allowDuplicate && this.executedKeys.has(dedupKey)) {
        ctx.dedupBlocked += 1;
        return this.recordError(
          "get_product_details",
          args,
          "DUPLICATE_BLOCKED",
          "Đã bỏ qua lệnh đọc chi tiết trùng tham số trên cùng phiên bản dữ liệu.",
          false,
          started,
          ctx,
          "dedup_blocked",
          sourceVersion
        );
      }
      this.executedKeys.add(dedupKey);

      const data = getProductDetails(snapRes.snapshot, {
        product_ids: args.product_ids,
        variant_ids: args.variant_ids
      });

      const latencyMs = Math.round(performance.now() - started);
      ctx.toolLogs.push({
        tool: "get_product_details",
        normalized_args_hash: hashArgs("get_product_details", args),
        status: "ok",
        source_version: sourceVersion,
        latency_ms: latencyMs,
        cached_snapshot: hadCachedSnap
      });

      return {
        ok: true,
        tool: "get_product_details",
        data,
        sourceVersion,
        latencyMs,
        cachedSnapshot: hadCachedSnap
      };
    } finally {
      ctx.leaveParallelTool();
    }
  }

  async executeSearchKnowledge(
    rawInput: unknown,
    ctx: TurnContext,
    opts?: { preReserved?: boolean; allowDuplicate?: boolean }
  ): Promise<ToolResult<SearchKnowledgeResult>> {
    const started = performance.now();
    const parsed = searchKnowledgeToolInputSchema.safeParse(rawInput);
    if (!parsed.success) {
      return this.recordError("search_knowledge", rawInput, "INVALID_INPUT", "Tham số tra cứu tài liệu không hợp lệ.", false, started, ctx);
    }

    const args = normalizeKnowledgeArgs(parsed.data);

    if (!opts?.preReserved) {
      if (!ctx.reserveToolCalls(1)) {
        return this.recordError("search_knowledge", args, "BUDGET_EXCEEDED", "Đã vượt giới hạn số lần gọi công cụ trong lượt.", false, started, ctx);
      }
    }

    if (!ctx.hasTimeFor(50)) {
      return this.recordError("search_knowledge", args, "TIMEOUT", "Không còn đủ thời gian tra cứu tài liệu.", true, started, ctx);
    }

    ctx.enterParallelTool();
    try {
      if (ctx.knowledgeStateOverride === "timeout_no_valid_cache") {
        return this.recordError(
          "search_knowledge",
          args,
          "KNOWLEDGE_UNAVAILABLE",
          "Tài liệu chính sách tạm thời không truy cập được.",
          true,
          started,
          ctx
        );
      }

      // Server-side policy channel enforcement: web chatbot NEVER applies marketplace/Shopee policies
      if (args.kind === "policy" && (args.channel === "shopee" || args.channel === "marketplace")) {
        const latencyMs = Math.round(performance.now() - started);
        ctx.toolLogs.push({
          tool: "search_knowledge",
          normalized_args_hash: hashArgs("search_knowledge", args),
          status: "ok",
          source_version: "channel_guard",
          latency_ms: latencyMs
        });
        return {
          ok: true,
          tool: "search_knowledge",
          data: { status: "wrong_channel", documents: [] },
          sourceVersion: null,
          latencyMs,
          cachedSnapshot: false
        };
      }

      const effectiveChannel = args.channel === "unspecified" ? "web" : (args.channel ?? "web");
      const dedupKey = `search_knowledge|${canonicalJson({ ...args, channel: effectiveChannel })}|${ctx.now.toISOString().slice(0, 13)}`;
      if (!opts?.allowDuplicate && this.executedKeys.has(dedupKey)) {
        ctx.dedupBlocked += 1;
        return this.recordError(
          "search_knowledge",
          args,
          "DUPLICATE_BLOCKED",
          "Đã bỏ qua lệnh tra cứu tài liệu trùng lặp trong lượt.",
          false,
          started,
          ctx,
          "dedup_blocked",
          null
        );
      }
      this.executedKeys.add(dedupKey);

      ctx.sourceReads += 1;
      const data = this.knowledgeService.search({
        kind: args.kind,
        topic: args.topic,
        channel: effectiveChannel,
        product_id: args.product_id,
        variant_id: args.variant_id,
        now: ctx.now
      });

      const sourceVersion = data.documents[0]?.version ?? null;
      const latencyMs = Math.round(performance.now() - started);
      ctx.toolLogs.push({
        tool: "search_knowledge",
        normalized_args_hash: hashArgs("search_knowledge", args),
        status: "ok",
        source_version: sourceVersion,
        latency_ms: latencyMs
      });

      return {
        ok: true,
        tool: "search_knowledge",
        data,
        sourceVersion,
        latencyMs,
        cachedSnapshot: false
      };
    } finally {
      ctx.leaveParallelTool();
    }
  }

  /**
   * Executes a batch of read-only tool calls:
   * - Reserves exact slot count BEFORE running (each call in a batch of 2 counts as 2 tool calls!).
   * - Enforces maxParallelTools (<= 2) concurrency cap.
   * - Shares the single TurnContext catalog snapshot promise across concurrent calls.
   */
  async executeBatch(
    calls: ToolCallRequest[],
    ctx: TurnContext,
    opts?: { allowDuplicate?: boolean }
  ): Promise<ToolResult[]> {
    const results: ToolResult[] = [];
    if (calls.length === 0) return results;

    const maxParallel = Math.min(2, ctx.config.maxParallelTools);

    // Reserve slots upfront ONLY for calls that fit the remaining budget
    const allowedCount = Math.min(calls.length, ctx.remainingToolBudget());
    const rejectedCount = calls.length - allowedCount;

    if (allowedCount > 0) {
      ctx.reserveToolCalls(allowedCount);
    }

    const runnable = calls.slice(0, allowedCount);
    for (let i = 0; i < runnable.length; i += maxParallel) {
      const chunk = runnable.slice(i, i + maxParallel);
      const chunkResults = await Promise.all(
        chunk.map((call) => {
          if (call.name === "search_products") {
            return this.executeSearchProducts(call.args, ctx, {
              preReserved: true,
              allowDuplicate: opts?.allowDuplicate
            });
          }
          if (call.name === "get_product_details") {
            return this.executeGetProductDetails(call.args, ctx, {
              preReserved: true,
              allowDuplicate: opts?.allowDuplicate
            });
          }
          return this.executeSearchKnowledge(call.args, ctx, {
            preReserved: true,
            allowDuplicate: opts?.allowDuplicate
          });
        })
      );
      results.push(...chunkResults);
    }

    for (let j = 0; j < rejectedCount; j++) {
      const skipped = calls[allowedCount + j]!;
      results.push(
        this.recordError(
          skipped.name,
          skipped.args,
          "BUDGET_EXCEEDED",
          "Đã vượt giới hạn tối đa 4 lần gọi công cụ trong lượt.",
          false,
          performance.now(),
          ctx,
          "budget_blocked"
        )
      );
    }

    return results;
  }

  private recordError(
    tool: ReadOnlyToolName,
    args: unknown,
    errorCode: ToolErrorCode,
    message: string,
    retryable: boolean,
    started: number,
    ctx: TurnContext,
    logStatus: "error" | "dedup_blocked" | "budget_blocked" | "timeout" =
      errorCode === "TIMEOUT" ? "timeout" : "error",
    sourceVersion: string | null = null
  ): ToolFailure {
    const latencyMs = Math.round(performance.now() - started);
    ctx.toolLogs.push({
      tool,
      normalized_args_hash: hashArgs(tool, args),
      status: logStatus,
      source_version: sourceVersion,
      latency_ms: latencyMs,
      error_code: errorCode
    });
    return {
      ok: false,
      tool,
      errorCode,
      message,
      retryable,
      latencyMs
    };
  }
}
