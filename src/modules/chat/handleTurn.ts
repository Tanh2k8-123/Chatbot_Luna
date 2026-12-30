import { metrics } from "../../platform/observability/index.js";
import crypto from "node:crypto";
import type {
  ApiErrorBody,
  CatalogSnapshot,
  ChatRequestBody,
  ChatResponseBody,
  ConversationState,
  FollowUp,
  ProductCard,
  TurnAction,
  TurnOutcome
} from "../../contracts/index.js";
import type { AppConfig } from "../../platform/config/index.js";
import type { ModelClient, LlmAttemptRecord, LlmUsageSummary } from "../../platform/llm/index.js";
import { computePayloadFingerprint, redactPii } from "../../platform/privacy/index.js";
import type { CatalogService } from "../catalog/index.js";
import type { ContactService } from "../contact/index.js";
import type { TurnLifecycle } from "../conversation/index.js";
import type { KnowledgeService } from "../knowledge/index.js";
import { runBoundedSingleAgent } from "./agent/singleAgent.js";
import { TurnContext, type TurnMetrics } from "./context/turnContext.js";
import { prepareDirect } from "./direct/analysis.js";
import { answerDirect } from "./direct/dispatch.js";
import { applyPolicyOutcome, isAllowedKnowledgeTopic } from "./direct/policy.js";
import { matchPriorityIntent } from "./direct/priority.js";
import { createDraft, issuedContactVersion, type KnowledgeGapItem } from "./response/draft.js";
import { EvidenceRegistry } from "./response/grounding.js";
import { aggregateStatus, renderPolicyText, toProductCard } from "./response/render.js";
import { ReadOnlyToolExecutor } from "./tools/readOnly.js";
import { detectIntents, parseConstraints, type DetectedIntent } from "./understanding/nlu.js";
import { resolveTurn } from "./understanding/resolveTurn.js";
import { decideTurnRoute } from "./understanding/router.js";

export const PROMPT_VERSION = "luna-v3-m1-2.0";

export interface EngineRuntimeOverrides {
  now?: Date;
  catalogState?: "fresh" | "timeout_no_valid_cache";
  knowledgeState?: "fresh" | "timeout_no_valid_cache";
  modelState?: "available" | "unavailable";
  forceLlmAnalyze?: boolean;
  forceSingleAgent?: boolean;
  clockMs?: () => number;
}

export interface ChatEngineResult {
  httpStatus: number;
  body: ChatResponseBody | ApiErrorBody;
  route: string;
  modelCalls: number;
  attempts: LlmAttemptRecord[];
  usage: LlmUsageSummary;
  replayed?: boolean;
  metrics?: TurnMetrics;
}

function verifiedPageContext(
  page: { product_id?: string | null; variant_id?: string | null },
  snapshot: CatalogSnapshot
) {
  const product = snapshot.products.find((p) => p.active && p.product_id === page.product_id);
  if (!product) return null;
  const variant = snapshot.variants.find(
    (v) => v.product_id === product.product_id && v.variant_id === page.variant_id
  );
  return { product_id: product.product_id, variant_id: variant?.variant_id ?? null };
}

function buildError(
  requestId: string,
  code: string,
  message: string,
  retryable: boolean,
  retryAfterSeconds?: number
): ApiErrorBody {
  return {
    request_id: requestId,
    code,
    message,
    retryable,
    ...(retryAfterSeconds !== undefined ? { retry_after_seconds: retryAfterSeconds } : {})
  };
}

export class LunaChatEngine {
  constructor(
    private readonly config: AppConfig,
    private readonly conversations: TurnLifecycle,
    private readonly catalogService: CatalogService,
    private readonly knowledgeService: KnowledgeService,
    private readonly contactService: ContactService,
    private readonly llmClient: ModelClient
  ) {}

  async handleTurn(params: {
    tokenHash: string;
    requestId: string;
    body: ChatRequestBody;
    overrides?: EngineRuntimeOverrides;
    requestStartedMs?: number;
  }): Promise<ChatEngineResult> {
    const startedAtMs = params.overrides?.clockMs?.() ?? params.requestStartedMs ?? performance.now();
    const now = params.overrides?.now ?? new Date();
    const emptyUsage = (): LlmUsageSummary => ({
      model_calls: 0,
      input_tokens: 0,
      output_tokens: 0,
      cost_usd: 0,
      unreconciled: false
    });

    if (!this.config.chatEnabled) {
      return {
        httpStatus: 503,
        body: buildError(
          params.requestId,
          "CHAT_DISABLED",
          "Trợ lý tư vấn tạm thời đang tắt. Bạn vẫn có thể xem sản phẩm trực tiếp trên website.",
          true
        ),
        route: "disabled",
        modelCalls: 0,
        attempts: [],
        usage: emptyUsage()
      };
    }

    const initialPreservedIds = this.catalogService.getKnownProductIds();
    const redaction = redactPii(params.body.message, initialPreservedIds);
    const fingerprint = computePayloadFingerprint(params.body, this.config.payloadHmacKey);

    // TX 1: Validate session, lock conversation, enforce idempotency & single-in-flight
    let claim;
    try {
      claim = await this.conversations.claimTurn({
        tokenHash: params.tokenHash,
        clientMessageId: params.body.client_message_id,
        payloadFingerprint: fingerprint,
        redactedInput: redaction.redacted,
        leaseSeconds: this.config.turnDeadlineSeconds + 3,
        now
      });
    } catch {
      return {
        httpStatus: 503,
        body: buildError(
          params.requestId,
          "SESSION_STORE_UNAVAILABLE",
          "Hệ thống lưu phiên tạm thời bận. Bạn vui lòng thử lại bằng cùng yêu cầu này.",
          true
        ),
        route: "db_error",
        modelCalls: 0,
        attempts: [],
        usage: emptyUsage()
      };
    }

    if (claim.kind === "session_expired") {
      return {
        httpStatus: 401,
        body: buildError(
          params.requestId,
          "SESSION_EXPIRED",
          "Phiên trò chuyện đã hết hạn hoặc đã được làm mới. Vui lòng bắt đầu phiên mới.",
          false
        ),
        route: "auth_error",
        modelCalls: 0,
        attempts: [],
        usage: emptyUsage()
      };
    }

    if (claim.kind === "conflict") {
      return {
        httpStatus: 409,
        body: buildError(
          params.requestId,
          "MESSAGE_ID_CONFLICT",
          "Mã tin nhắn này đã được dùng cho nội dung khác. Vui lòng tạo tin nhắn mới.",
          false
        ),
        route: "idempotency_conflict",
        modelCalls: 0,
        attempts: [],
        usage: emptyUsage()
      };
    }

    if (claim.kind === "in_progress") {
      return {
        httpStatus: 409,
        body: buildError(
          params.requestId,
          "TURN_IN_PROGRESS",
          "Tin nhắn trước đang được xử lý. Vui lòng chờ trong giây lát.",
          true,
          claim.retryAfterSeconds
        ),
        route: "in_progress",
        modelCalls: 0,
        attempts: [],
        usage: emptyUsage()
      };
    }

    if (claim.kind === "stale_turn") {
      return {
        httpStatus: 409,
        body: buildError(
          params.requestId,
          "STALE_TURN",
          "Cuộc trò chuyện đã có lượt mới hơn. Vui lòng gửi lại câu hỏi nếu bạn vẫn cần hỗ trợ.",
          false
        ),
        route: "stale_turn",
        modelCalls: 0,
        attempts: [],
        usage: emptyUsage()
      };
    }

    if (claim.kind === "replay") {
      if (!claim.turn.response_json) {
        return {
          httpStatus: 503,
          body: buildError(
            params.requestId,
            "SESSION_STORE_UNAVAILABLE",
            "Không đọc được kết quả lượt trước. Vui lòng gửi lại câu hỏi mới.",
            true
          ),
          route: "replay_corrupt",
          modelCalls: 0,
          attempts: [],
          usage: emptyUsage()
        };
      }
      return {
        httpStatus: claim.turn.http_status ?? 200,
        body: {
          ...claim.turn.response_json,
          request_id: params.requestId
        },
        route: "replay",
        modelCalls: 0,
        attempts: [],
        usage: emptyUsage(),
        replayed: true
      };
    }

    // Outside DB transaction: create single TurnContext + shared read-only ToolExecutor + EvidenceRegistry
    const { turnId, attemptId, conversation } = claim;
    const ctx = new TurnContext({
      requestId: params.requestId,
      conversationId: conversation.id,
      turnId,
      attemptId,
      config: this.config,
      catalogService: this.catalogService,
      now,
      catalogStateOverride: params.overrides?.catalogState,
      knowledgeStateOverride: params.overrides?.knowledgeState,
      modelStateOverride: params.overrides?.modelState,
      startedAtMs,
      clockMs: params.overrides?.clockMs
    });
    const toolExecutor = new ReadOnlyToolExecutor(this.knowledgeService);

    const rawMsg = params.body.message.trim();
    const draft = createDraft(
      ctx,
      structuredClone(conversation.state),
      this.contactService,
      toolExecutor,
      rawMsg
    );
    const {
      state,
      registry,
      outcomes,
      answerParts,
      knowledgeVersions,
      knowledgeGaps,
      addContactActionsOnce,
      activeContact
    } = draft;
    const finish = (catalogVersion: string | null, contactVersion = issuedContactVersion(draft)) =>
      this.finalizeSuccess({
        ctx,
        expectedStateVersion: conversation.state_version,
        state,
        answerParts,
        registry,
        productCards: draft.productCards,
        followUp: draft.followUp,
        catalogVersion,
        contactVersion,
        outcomes,
        actions: draft.actions,
        generalGuidanceLabel: draft.generalGuidanceLabel,
        knowledgeVersions: Array.from(knowledgeVersions),
        knowledgeGaps,
        redactedUserMessage: redaction.redacted
      });

    const failAndReturn = async (
      httpStatus: number,
      code: string,
      message: string,
      retryable: boolean,
      retryAfterSeconds?: number
    ): Promise<ChatEngineResult> => {
      ctx.stopReason = `error:${code}`;
      await this.conversations
        .failTurn({
          turnId,
          attemptId,
          httpStatus,
          attempts: ctx.attempts,
          usage: ctx.usage as unknown as Record<string, unknown>,
          route: ctx.route,
          now
        })
        .catch(() => undefined);
      return {
        httpStatus,
        body: buildError(params.requestId, code, message, retryable, retryAfterSeconds),
        route: ctx.route,
        modelCalls: ctx.usage.model_calls,
        attempts: ctx.attempts,
        usage: ctx.usage,
        metrics: ctx.getMetrics()
      };
    };

    // Handle explicit retry_of (retrying a single failed/unavailable intent in a prior partial turn)
    if (params.body.retry_of) {
      ctx.route = "retry_intent";
      const prevTurn = await this.conversations.getTurnForConversation(
        conversation.id,
        params.body.retry_of.turn_id
      );
      if (!prevTurn) {
        return failAndReturn(
          404,
          "RESOURCE_UNAVAILABLE",
          "Không tìm thấy lượt cần thử lại trong phiên hiện tại.",
          false
        );
      }
      const retryAction = (prevTurn.granted_actions_json ?? []).find(
        (a) => a.id === params.body.retry_of!.action_id && a.type === "retry"
      );
      if (!retryAction) {
        return failAndReturn(
          404,
          "RESOURCE_UNAVAILABLE",
          "Hành động thử lại không tồn tại trong lượt này.",
          false
        );
      }
      if (retryAction.retry_intent === "policy") {
        const rawTopic = String(retryAction.retry_payload?.topic ?? "returns");
        const topic = isAllowedKnowledgeTopic(rawTopic) ? rawTopic : "returns";
        const channel = String(retryAction.retry_payload?.channel ?? "web") as
          "web" | "shopee" | "marketplace" | "unspecified";
        const toolRes = await toolExecutor.executeSearchKnowledge(
          {
            kind: "policy",
            topic,
            channel: channel === "unspecified" ? "web" : channel
          },
          ctx
        );
        if (!toolRes.ok) {
          return failAndReturn(
            503,
            "KNOWLEDGE_UNAVAILABLE",
            "Mình tạm thời chưa kiểm tra được tài liệu chính sách. Bạn thử lại sau nhé.",
            true
          );
        }
        applyPolicyOutcome({
          kRes: toolRes.data,
          topic,
          outcomes,
          answerParts,
          registry,
          knowledgeVersions,
          knowledgeGaps,
          addContactActionsOnce,
          rawIssue: params.body.message
        });
      }
      return finish(null);
    }

    const initialIntents = detectIntents(rawMsg, false);
    const priority = await matchPriorityIntent(draft, initialIntents);
    if (priority) return finish(null, priority.contactVersion);

    const resolved = await resolveTurn(draft, initialIntents, params.body, this.conversations);
    if (resolved.kind === "answered") return finish(resolved.catalogVersion, resolved.contactVersion);
    const { catalogFailedCode, resolvedOrderedItems, intents, suppressedDontKnowField } = resolved;
    const { targetProducts, targetVariants } = resolved;
    let { snapshot } = resolved;

    const parsedForRouting = parseConstraints(rawMsg);
    const routeDecision = decideTurnRoute({
      rawMessage: rawMsg,
      intents,
      constraints: parsedForRouting,
      hasTargets: targetProducts.length > 0 || targetVariants.length > 0,
      hasOrderedListRef: resolvedOrderedItems !== null,
      state,
      config: this.config,
      canInvokeModel: ctx.canInvokeModel(400),
      forceSingleAgent: params.overrides?.forceSingleAgent
    });
    ctx.routeReason = routeDecision.reason;

    if (routeDecision.route === "single_agent" && suppressedDontKnowField === null) {
      metrics()?.startAgent();
      const agentRegistry = new EvidenceRegistry();
      const agentRes = await runBoundedSingleAgent({
        rawMsg,
        redactedMsg: redaction.redacted,
        state,
        parsedConstraints: parsedForRouting,
        deterministicIntents: intents,
        resolvedOrderedItems,
        targetProducts,
        targetVariants,
        pageContext:
          params.body.page_context && snapshot
            ? verifiedPageContext(params.body.page_context, snapshot)
            : null,
        activeContact,
        ctx,
        toolExecutor,
        registry: agentRegistry,
        llmClient: this.llmClient,
        contactService: this.contactService,
        renderPolicyText,
        toProductCard
      });

      if (agentRes.kind === "handled") {
        return this.finalizeSuccess({
          ctx,
          expectedStateVersion: conversation.state_version,
          state: agentRes.state,
          answerParts: agentRes.answerParts,
          productCards: agentRes.productCards,
          registry: agentRegistry,
          followUp: agentRes.followUp,
          catalogVersion: agentRes.catalogVersion,
          contactVersion: agentRes.contactVersion,
          outcomes: agentRes.outcomes,
          actions: agentRes.actions,
          generalGuidanceLabel: agentRes.generalGuidanceLabel,
          knowledgeVersions: agentRes.knowledgeVersions,
          knowledgeGaps: agentRes.knowledgeGaps,
          redactedUserMessage: redaction.redacted
        });
      }

      // Single Agent fell back cleanly to M1 in the SAME TurnContext (NO budget reset, NO recursive handleTurn!)
      metrics()?.fallbackToDirect(agentRes.reason);
      ctx.agentFallbackReason = agentRes.reason;
      ctx.route = "single_agent_fallback_m1";
      if (!snapshot && agentRes.snapshot) {
        snapshot = agentRes.snapshot;
      }

      // If the query had ZERO deterministic intents and AI completely failed, return exact contract error!
      if (intents.length === 0 && agentRes.modelErrorCode) {
        const errStatus = agentRes.modelErrorCode === "TURN_TIMEOUT" ? 504 : 503;
        const errCode =
          agentRes.modelErrorCode === "TURN_TIMEOUT" ? "TURN_TIMEOUT" : "MODEL_UNAVAILABLE";
        return failAndReturn(
          errStatus,
          errCode,
          errCode === "TURN_TIMEOUT"
            ? "Yêu cầu mất quá thời gian xử lý. Bạn vui lòng thử lại nhé."
            : "Trợ lý AI tạm thời bận. Bạn có thể chọn nhanh nhu cầu hoặc liên hệ shop trực tiếp.",
          agentRes.modelErrorCode !== "SCHEMA_INVALID" &&
            agentRes.modelErrorCode !== "AUTH_OR_CONFIG_ERROR",
          agentRes.retryAfterSeconds
        );
      }
    }

    const direct = await prepareDirect({
      draft,
      llmClient: this.llmClient,
      forceLlmAnalyze: params.overrides?.forceLlmAnalyze,
      snapshot,
      intents,
      targetProducts,
      targetVariants,
      redactedMessage: redaction.redacted
    });
    if (!direct.ok) {
      const callRes = direct.error;
      const errStatus = callRes.code === "TURN_TIMEOUT" ? 504 : 503;
      const errCode = callRes.code === "TURN_TIMEOUT" ? "TURN_TIMEOUT" : "MODEL_UNAVAILABLE";
      return failAndReturn(
        errStatus,
        errCode,
        errCode === "TURN_TIMEOUT"
          ? "Yêu cầu mất quá thời gian xử lý. Bạn vui lòng thử lại nhé."
          : "Trợ lý AI tạm thời bận. Bạn có thể chọn nhanh nhu cầu hoặc liên hệ shop trực tiếp.",
        callRes.code !== "SCHEMA_INVALID" && callRes.code !== "AUTH_OR_CONFIG_ERROR",
        callRes.retryAfterSeconds
      );
    }

    // Fail closed with 503 CATALOG_UNAVAILABLE / 504 TURN_TIMEOUT when ALL intents need catalog
    const catalogDependentKinds = new Set<DetectedIntent["kind"]>([
      "recommend",
      "price",
      "price_diff",
      "compare",
      "accessories",
      "spec_check",
      "stock_check",
      "feature_check"
    ]);
    if (catalogFailedCode && direct.intents.every((i) => catalogDependentKinds.has(i.kind))) {
      const httpStatus = catalogFailedCode === "TURN_TIMEOUT" ? 504 : 503;
      return failAndReturn(
        httpStatus,
        catalogFailedCode,
        catalogFailedCode === "TURN_TIMEOUT"
          ? "Yêu cầu tra cứu vượt quá thời gian cho phép. Bạn vui lòng thử lại nhé."
          : "Mình tạm thời chưa kiểm tra được dữ liệu sản phẩm và giá hiện hành. Bạn vui lòng thử lại sau ít phút hoặc mở trực tiếp danh mục trên web.",
        true
      );
    }

    await answerDirect(
      {
        draft,
        config: this.config,
        llmClient: this.llmClient,
        llmPlan: direct.llmPlan,
        targetProducts: direct.targetProducts,
        targetVariants: direct.targetVariants,
        resolvedOrderedItems,
        redactedMessage: redaction.redacted
      },
      direct.intents,
      snapshot
    );
    return finish(snapshot?.catalog_version ?? null);
  }

  private async finalizeSuccess(params: {
    ctx: TurnContext;
    expectedStateVersion: number;
    state: ConversationState;
    answerParts: string[];
    productCards: ProductCard[];
    registry: EvidenceRegistry;
    followUp: FollowUp | null;
    catalogVersion: string | null;
    contactVersion: string | null;
    outcomes: TurnOutcome[];
    actions: TurnAction[];
    generalGuidanceLabel: string | null;
    knowledgeVersions: string[];
    knowledgeGaps: KnowledgeGapItem[];
    redactedUserMessage: string;
  }): Promise<ChatEngineResult> {
    const { ctx } = params;
    const status = aggregateStatus(params.outcomes);
    const answer = params.answerParts.filter(Boolean).join(" ").trim();

    params.state.recent_turns =
      this.config.maxContextTurns === 0
        ? []
        : [
            ...params.state.recent_turns,
            { role: "user" as const, text: params.redactedUserMessage.slice(0, 300) },
            { role: "assistant" as const, text: answer.slice(0, 300) }
          ].slice(-Math.max(2, this.config.maxContextTurns * 2));

    const displayed = params.productCards.slice(0, 3);
    const displayedIds = displayed.map((card) => card.variant_id);
    if (displayedIds.length) {
      params.state.last_recommended_variant_ids = displayedIds;
      params.state.last_list_turn_id = ctx.turnId;
      params.state.last_catalog_version = params.catalogVersion;
    }
    const response: ChatResponseBody = {
      request_id: ctx.requestId,
      turn_id: ctx.turnId,
      conversation_id: ctx.conversationId,
      status,
      answer,
      products: displayed,
      citations: params.registry.citations,
      follow_up: params.followUp,
      catalog_version: params.catalogVersion,
      contact_version: params.contactVersion,
      outcomes: params.outcomes,
      actions: params.actions.filter(
        (action) =>
          action.type !== "open_product" || displayed.some((card) => card.action_id === action.id)
      ),
      ...(params.generalGuidanceLabel ? { general_guidance_label: params.generalGuidanceLabel } : {})
    };

    const commit = await this.conversations.completeTurn({
      conversationId: ctx.conversationId,
      turnId: ctx.turnId,
      attemptId: ctx.attemptId,
      expectedStateVersion: params.expectedStateVersion,
      newState: params.state,
      response,
      httpStatus: 200,
      catalogVersion: params.catalogVersion,
      knowledgeVersions: params.knowledgeVersions,
      promptVersion: ctx.route.startsWith("single_agent") ? "luna-v3-m2-1.0" : PROMPT_VERSION,
      attempts: ctx.attempts,
      usage: ctx.usage as unknown as Record<string, unknown>,
      route: ctx.route,
      recommendedVariantIds: displayedIds,
      knowledgeGaps: params.knowledgeGaps,
      now: ctx.now
    });

    if (!commit.committed) {
      ctx.stopReason = "stale_write_rejected";
      return {
        httpStatus: 409,
        body: buildError(
          ctx.requestId,
          "STALE_TURN",
          "Cuộc trò chuyện đã có cập nhật mới hơn. Vui lòng gửi lại nếu bạn vẫn cần hỗ trợ.",
          false
        ),
        route: "stale_write_rejected",
        modelCalls: ctx.usage.model_calls,
        attempts: ctx.attempts,
        usage: ctx.usage,
        metrics: ctx.getMetrics()
      };
    }

    return {
      httpStatus: 200,
      body: response,
      route: ctx.route,
      modelCalls: ctx.usage.model_calls,
      attempts: ctx.attempts,
      usage: ctx.usage,
      metrics: ctx.getMetrics()
    };
  }
}

export function createRequestId(): string {
  return "req_" + crypto.randomUUID().replace(/-/g, "").slice(0, 16);
}
