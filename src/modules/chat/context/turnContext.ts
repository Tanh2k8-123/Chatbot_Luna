import { metrics } from "../../../platform/observability/index.js";
import type { AppConfig } from "../../../platform/config/index.js";
import type { LlmAttemptRecord, LlmUsageSummary } from "../../../platform/llm/index.js";
import type { CatalogService } from "../../catalog/index.js";
import type { CatalogSnapshot } from "../../../contracts/index.js";

export type CatalogLoadOutcome =
  | { ok: true; snapshot: CatalogSnapshot }
  | { ok: false; code: "CATALOG_UNAVAILABLE" | "TURN_TIMEOUT" };

export interface ToolCallLogEntry {
  tool: string;
  normalized_args_hash: string;
  status: "ok" | "error" | "dedup_blocked" | "budget_blocked" | "timeout";
  source_version: string | null;
  latency_ms: number;
  cached_snapshot?: boolean;
  error_code?: string;
}

export interface TurnMetrics {
  route: string;
  route_reason: string;
  stop_reason: string;
  agent_fallback_reason: string | null;
  model_calls: number;
  model_retries: number;
  tool_calls: number;
  tool_retries: number;
  source_reads: number;
  peak_parallel_tools: number;
  dedup_blocked: number;
  synthesis_rejected_reason: string | null;
  latency_ms: number;
}

export interface TurnContextOptions {
  requestId: string;
  conversationId: string;
  turnId: string;
  attemptId: string;
  config: AppConfig;
  catalogService: CatalogService;
  now: Date;
  catalogStateOverride?: "fresh" | "timeout_no_valid_cache";
  knowledgeStateOverride?: "fresh" | "timeout_no_valid_cache";
  modelStateOverride?: "available" | "unavailable";
  clockMs?: () => number;
  startedAtMs?: number;
}

/**
 * Single execution context shared across an entire chat turn (M1 direct & M2 agent).
 * Owns the monotonic deadline, model/tool budgets, shared single-flight catalog snapshot,
 * parallel concurrency accounting, and telemetry without any recursive handleTurn calls.
 */
export class TurnContext {
  readonly requestId: string;
  readonly conversationId: string;
  readonly turnId: string;
  readonly attemptId: string;
  readonly config: AppConfig;
  readonly now: Date;
  readonly catalogStateOverride?: "fresh" | "timeout_no_valid_cache";
  readonly knowledgeStateOverride?: "fresh" | "timeout_no_valid_cache";
  readonly modelStateOverride?: "available" | "unavailable";

  readonly startedAtMs: number;
  readonly deadlineBudgetMs: number;
  readonly preservedCatalogIds: Set<string>;
  readonly attempts: LlmAttemptRecord[] = [];
  readonly toolLogs: ToolCallLogEntry[] = [];
  readonly usage: LlmUsageSummary = {
    model_calls: 0,
    input_tokens: 0,
    output_tokens: 0,
    cost_usd: 0,
    unreconciled: false
  };

  route = "direct";
  routeReason = "direct_default";
  stopReason = "completed";
  agentFallbackReason: string | null = null;
  synthesisRejectedReason: string | null = null;

  modelRetriesUsed = 0;
  toolCallsUsed = 0;
  toolRetriesUsed = 0;
  sourceReads = 0;
  activeParallelTools = 0;
  peakParallelTools = 0;
  dedupBlocked = 0;

  private readonly clockMs: () => number;
  private readonly catalogService: CatalogService;
  private cachedCatalogResult: CatalogLoadOutcome | null = null;
  private inflightCatalogPromise: Promise<CatalogLoadOutcome> | null = null;

  constructor(opts: TurnContextOptions) {
    this.requestId = opts.requestId;
    this.conversationId = opts.conversationId;
    this.turnId = opts.turnId;
    this.attemptId = opts.attemptId;
    this.config = opts.config;
    this.catalogService = opts.catalogService;
    this.now = opts.now;
    this.catalogStateOverride = opts.catalogStateOverride;
    this.knowledgeStateOverride = opts.knowledgeStateOverride;
    this.modelStateOverride = opts.modelStateOverride;
    this.clockMs = opts.clockMs ?? (() => performance.now());
    this.startedAtMs = opts.startedAtMs ?? this.clockMs();
    this.deadlineBudgetMs = Math.max(
      0,
      (opts.config.turnDeadlineSeconds - opts.config.turnFinalizeReserveSeconds) * 1000
    );
    this.preservedCatalogIds = new Set(opts.catalogService.getKnownProductIds());
  }

  elapsedMs(): number {
    return Math.max(0, Math.round(this.clockMs() - this.startedAtMs));
  }

  remainingMs(): number {
    return Math.max(0, Math.floor(this.deadlineBudgetMs - (this.clockMs() - this.startedAtMs)));
  }

  hasTimeFor(minRequiredMs: number): boolean {
    return this.remainingMs() >= minRequiredMs;
  }

  canInvokeModel(minRequiredMs = 250): boolean {
    return (
      this.modelStateOverride !== "unavailable" &&
      this.config.llmEnabled &&
      this.usage.model_calls < this.config.maxModelCallsPerTurn &&
      this.hasTimeFor(minRequiredMs)
    );
  }

  remainingToolBudget(): number {
    return Math.max(0, this.config.maxToolCallsPerTurn - this.toolCallsUsed);
  }

  /**
   * Atomically reserves N tool call slots BEFORE launching parallel tool calls.
   */
  reserveToolCalls(count: number): boolean {
    if (count <= 0) return true;
    if (this.toolCallsUsed + count > this.config.maxToolCallsPerTurn) {
      return false;
    }
    this.toolCallsUsed += count;
    return true;
  }

  enterParallelTool(): void {
    this.activeParallelTools += 1;
    if (this.activeParallelTools > this.peakParallelTools) {
      this.peakParallelTools = this.activeParallelTools;
    }
  }

  leaveParallelTool(): void {
    this.activeParallelTools = Math.max(0, this.activeParallelTools - 1);
  }

  getCachedSnapshot(): CatalogSnapshot | null {
    return this.cachedCatalogResult?.ok ? this.cachedCatalogResult.snapshot : null;
  }

  /**
   * Loads a single freshness-checked catalog snapshot shared across the entire turn,
   * coalescing concurrent in-flight promises across parallel tools.
   * Source reads are tracked separately from toolCallsUsed.
   */
  async loadCatalogSnapshot(): Promise<CatalogLoadOutcome> {
    if (this.cachedCatalogResult) {
      return this.cachedCatalogResult;
    }
    if (this.inflightCatalogPromise) {
      return this.inflightCatalogPromise;
    }

    metrics()?.catalogResult("source_error");
    if (this.catalogStateOverride === "timeout_no_valid_cache") {
      this.cachedCatalogResult = { ok: false, code: "CATALOG_UNAVAILABLE" };
      return this.cachedCatalogResult;
    }

    const rem = this.remainingMs();
    if (rem < 100) {
      metrics()?.catalogResult("deadline");
      this.cachedCatalogResult = { ok: false, code: "TURN_TIMEOUT" };
      return this.cachedCatalogResult;
    }

    const timeoutMs = Math.max(100, Math.min(this.config.toolTimeoutMs, rem));
    this.sourceReads += 1;

    this.inflightCatalogPromise = (async (): Promise<CatalogLoadOutcome> => {
      const res = await this.catalogService.getSnapshot({
        timeoutMs,
        now: this.now,
        requireFreshPrice: true
      });
      if (!res.ok) {
        metrics()?.catalogResult(res.reason);
        const out: CatalogLoadOutcome = {
          ok: false,
          code: res.reason === "timeout" && this.remainingMs() < 100 ? "TURN_TIMEOUT" : "CATALOG_UNAVAILABLE"
        };
        this.cachedCatalogResult = out;
        return out;
      }
      metrics()?.catalogResult("ok");
      for (const p of res.snapshot.products) {
        this.preservedCatalogIds.add(p.product_id);
      }
      const out: CatalogLoadOutcome = { ok: true, snapshot: res.snapshot };
      this.cachedCatalogResult = out;
      return out;
    })().finally(() => {
      this.inflightCatalogPromise = null;
    });

    return this.inflightCatalogPromise;
  }

  getMetrics(): TurnMetrics {
    return {
      route: this.route,
      route_reason: this.routeReason,
      stop_reason: this.stopReason,
      agent_fallback_reason: this.agentFallbackReason,
      model_calls: this.usage.model_calls,
      model_retries: this.modelRetriesUsed,
      tool_calls: this.toolCallsUsed,
      tool_retries: this.toolRetriesUsed,
      source_reads: this.sourceReads,
      peak_parallel_tools: this.peakParallelTools,
      dedup_blocked: this.dedupBlocked,
      synthesis_rejected_reason: this.synthesisRejectedReason,
      latency_ms: this.elapsedMs()
    };
  }
}
