import crypto from "node:crypto";
import type { AppConfig } from "../config/env.js";
import type { LunaRepository } from "../db/repository.js";
import {
  FptDeepSeekClient,
  type LlmAnalysisPlan,
  type LlmAttemptRecord,
  type LlmUsageSummary
} from "../ai/fptClient.js";
import { computePayloadFingerprint, redactPii } from "../ai/privacy.js";
import { CatalogService, describeStockStatus, formatVnd } from "./catalog.js";
import { ContactService, type ActiveContact } from "./contact.js";
import {
  auditSynthesisOutput,
  EvidenceRegistry,
  renderApprovedGeneralGuidance,
  renderGroundedComparison,
  renderGroundedRecommendation
} from "./grounding.js";
import { KnowledgeService, type SearchKnowledgeResult } from "./knowledge.js";
import {
  detectIntents,
  foldVi,
  parseConstraints,
  resolveCatalogTargets,
  type DetectedIntent
} from "./nlu.js";
import { resolveOrderedListReferences } from "./referenceResolver.js";
import { decideTurnRoute } from "./router.js";
import { runBoundedSingleAgent } from "./singleAgent.js";
import { mergeConstraintsIntoState } from "./stateMerger.js";
import { ALLOWED_KNOWLEDGE_TOPICS, ReadOnlyToolExecutor } from "./tools.js";
import { TurnContext, type TurnMetrics } from "./turnContext.js";
import type {
  ApiErrorBody,
  CatalogSnapshot,
  ChatRequestBody,
  ChatResponseBody,
  ChatStatus,
  ConversationState,
  FollowUp,
  KnowledgeDocument,
  Product,
  ProductCard,
  TurnAction,
  TurnOutcome,
  Variant
} from "./types.js";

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

export function aggregateStatus(outcomes: TurnOutcome[]): ChatStatus {
  const hasAnswered = outcomes.some((o) => o.result === "answered");
  const hasNonAnswered = outcomes.some((o) => o.result !== "answered");
  if (hasAnswered && hasNonAnswered) return "partial";
  if (outcomes.length > 0 && outcomes.every((o) => o.result === "answered")) return "answered";
  if (outcomes.some((o) => o.result === "contact_offered")) return "contact_offered";
  if (outcomes.some((o) => o.result === "clarify")) return "needs_clarification";
  if (outcomes.length > 0 && outcomes.every((o) => o.result === "no_match")) return "no_match";
  if (outcomes.length > 0 && outcomes.every((o) => o.result === "out_of_scope")) {
    return "out_of_scope";
  }
  return "unknown";
}

function isDontKnowReply(rawText: string): boolean {
  const t = foldVi(rawText);
  return /(?:khong biet|ko biet|k biet|chua ro|khong ro|ban nao cung duoc|khong nho)/.test(t);
}

function isClarificationCategoryReply(
  rawText: string
): "study_lamp" | "night_lamp" | "accessory" | null {
  const t = foldVi(rawText);
  if (/^(?:den hoc|hoc tap|lam viec|hoc tap, lam viec)$/.test(t)) return "study_lamp";
  if (/^(?:den ngu|ngu)$/.test(t)) return "night_lamp";
  if (/^(?:phu kien)$/.test(t)) return "accessory";
  return null;
}

export function renderPolicyText(doc: KnowledgeDocument): string {
  const parts: string[] = [];
  for (const clause of doc.clauses) {
    if (clause.text) {
      parts.push(clause.text);
    } else if (clause.value) {
      const v = clause.value;
      if (clause.clause_id === "shipping" && typeof v.fee_vnd === "number") {
        const freeFrom =
          typeof v.free_from_subtotal_vnd === "number"
            ? ` miễn phí từ ${formatVnd(v.free_from_subtotal_vnd)}`
            : "";
        parts.push(
          `Phí giao hàng ${formatVnd(v.fee_vnd)}${freeFrom ? `,${freeFrom}` : ""}.`
        );
      } else if (clause.clause_id === "payment" && Array.isArray(v.methods)) {
        const methods = v.methods.map((method) =>
          method === "bank_transfer" ? "chuyển khoản ngân hàng" : String(method)
        );
        if (methods.length) parts.push("Hỗ trợ thanh toán qua " + methods.join(" hoặc ") + ".");
      } else if (clause.clause_id === "inspection" && v.cod_check_before_payment === true) {
        parts.push("Với đơn COD, bạn được kiểm tra đèn trước khi thanh toán.");
      } else if (
        clause.clause_id === "confirmation" &&
        v.phone_confirmation_before_delivery === true
      ) {
        parts.push("Shop sẽ gọi xác nhận đơn trước khi giao hàng.");
      }
    }
  }
  return parts.join(" ").trim() || doc.content || doc.title;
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

function isAllowedKnowledgeTopic(
  topic: string
): topic is (typeof ALLOWED_KNOWLEDGE_TOPICS)[number] {
  return (ALLOWED_KNOWLEDGE_TOPICS as readonly string[]).includes(topic);
}

interface KnowledgeGapItem {
  intent: string;
  variant_id: string;
  field: string;
  reason: string;
  source_version: string;
}

export class LunaChatEngine {
  constructor(
    private readonly config: AppConfig,
    private readonly repo: LunaRepository,
    private readonly catalogService: CatalogService,
    private readonly knowledgeService: KnowledgeService,
    private readonly contactService: ContactService,
    private readonly llmClient: FptDeepSeekClient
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
      claim = await this.repo.claimTurn({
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
    const registry = new EvidenceRegistry();

    const state: ConversationState = structuredClone(conversation.state);
    const activeContact: ActiveContact | null = this.contactService.getActiveContact(now);
    const outcomes: TurnOutcome[] = [];
    const actions: TurnAction[] = [];
    const productCards: ProductCard[] = [];
    const knowledgeVersions = new Set<string>();
    const knowledgeGaps: KnowledgeGapItem[] = [];
    const answerParts: string[] = [];
    let followUp: FollowUp | null = null;
    let generalGuidanceLabel: string | null = null;
    let nextActionIdx = 1;

    const addContactActionsOnce = (issueSummary: string, product?: Product, variant?: Variant) => {
      const summaryText = this.contactService.buildNeutralQuestionSummary({
        productName: product?.name ?? null,
        variantLabel: variant?.label ?? null,
        issueText: issueSummary,
        preservedCatalogIds: ctx.preservedCatalogIds
      });
      const built = this.contactService.buildContactActions({
        activeContact,
        copyQuestionText: summaryText,
        startActionIndex: nextActionIdx
      });
      for (const act of built) {
        const alreadyHasType =
          act.type !== "copy_question" && actions.some((existing) => existing.type === act.type);
        if (!alreadyHasType) {
          actions.push(act);
          nextActionIdx++;
        }
      }
    };

    const failAndReturn = async (
      httpStatus: number,
      code: string,
      message: string,
      retryable: boolean,
      retryAfterSeconds?: number
    ): Promise<ChatEngineResult> => {
      ctx.stopReason = `error:${code}`;
      await this.repo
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
      const prevTurn = await this.repo.getTurnForConversation(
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
          | "web"
          | "shopee"
          | "marketplace"
          | "unspecified";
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
        this.applyPolicyOutcome({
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
      return this.finalizeSuccess({
        ctx,
        expectedStateVersion: conversation.state_version,
        state,
        answerParts,
        productCards,
        registry,
        followUp,
        catalogVersion: null,
        contactVersion:
          activeContact &&
          actions.some((a) => a.type === "open_zalo" || a.type === "copy_number")
            ? activeContact.version
            : null,
        outcomes,
        actions,
        generalGuidanceLabel,
        knowledgeVersions: Array.from(knowledgeVersions),
        knowledgeGaps,
        redactedUserMessage: redaction.redacted
      });
    }

    // Step A: Fast zero-LLM checks BEFORE loading catalog or calling FPT!
    const rawMsg = params.body.message.trim();
    const initialIntents = detectIntents(rawMsg, false);

    // Priority 1: Safety hazard -> ALWAYS stop sales pitch immediately, 0 LLM calls!
    if (initialIntents.some((i) => i.kind === "safety_hazard")) {
      ctx.route = "direct_safety";
      const safetyTool = await toolExecutor.executeSearchKnowledge(
        { kind: "safety_notice", topic: "safety_notice", channel: "web" },
        ctx
      );
      const safetyDocs: SearchKnowledgeResult = safetyTool.ok
        ? safetyTool.data
        : { status: "not_found", documents: [] };

      if (safetyDocs.status === "matched" && safetyDocs.documents[0]) {
        const doc = safetyDocs.documents[0];
        knowledgeVersions.add(doc.version);
        const clauseIds = registry.addKnowledgeClauses(doc);
        answerParts.push(renderPolicyText(doc));
        outcomes.push({
          intent: "safety_hazard",
          result: "answered",
          reason: "approved_safety_notice",
          evidence_ids: clauseIds
        });
      } else {
        answerParts.push(
          "An toàn điện là ưu tiên hàng đầu: bạn vui lòng ngừng sử dụng đèn ngay, ngắt/rút nguồn điện an toàn và không tự tháo sửa thiết bị. Không chờ phản hồi Zalo để xử lý nguy cơ cấp bách."
        );
        outcomes.push({
          intent: "safety_hazard",
          result: activeContact ? "contact_offered" : "unknown",
          reason: activeContact ? "safety_escalated" : "no_contact",
          evidence_ids: []
        });
      }
      addContactActionsOnce(
        "Sản phẩm có dấu hiệu mất an toàn điện/nóng bất thường, cần hỗ trợ kiểm tra sự cố."
      );
      return this.finalizeSuccess({
        ctx,
        expectedStateVersion: conversation.state_version,
        state,
        answerParts,
        productCards: [],
        registry,
        followUp: null,
        catalogVersion: null,
        contactVersion: activeContact ? activeContact.version : null,
        outcomes,
        actions,
        generalGuidanceLabel: null,
        knowledgeVersions: Array.from(knowledgeVersions),
        knowledgeGaps: [],
        redactedUserMessage: redaction.redacted
      });
    }

    // Priority 2: Pure explicit human contact request -> 0 LLM calls, works even if FPT/catalog down!
    if (initialIntents.length === 1 && initialIntents[0]?.kind === "human_contact") {
      ctx.route = "direct_contact";
      if (activeContact) {
        answerParts.push(
          `Bạn có thể trao đổi trực tiếp với shop qua Zalo theo số ${activeContact.phone}. Nhớ bấm Gửi trong Zalo để shop nhận được tin nhắn nhé.`
        );
        outcomes.push({
          intent: "human_contact",
          result: "contact_offered",
          reason: "user_requested_human",
          evidence_ids: []
        });
        addContactActionsOnce("Mình cần trao đổi trực tiếp với shop về sản phẩm đèn Luna.");
      } else {
        answerParts.push(
          "Hiện tại mình chưa có số Zalo đã được shop xác nhận để hiển thị. Bạn có thể sao chép câu hỏi dưới đây để gửi khi liên hệ trực tiếp với shop."
        );
        outcomes.push({
          intent: "human_contact",
          result: "unknown",
          reason: "no_contact",
          evidence_ids: []
        });
        addContactActionsOnce("Mình cần trao đổi trực tiếp với shop về sản phẩm đèn Luna.");
      }
      return this.finalizeSuccess({
        ctx,
        expectedStateVersion: conversation.state_version,
        state,
        answerParts,
        productCards: [],
        registry,
        followUp: null,
        catalogVersion: null,
        contactVersion: activeContact ? activeContact.version : null,
        outcomes,
        actions,
        generalGuidanceLabel: null,
        knowledgeVersions: [],
        knowledgeGaps: [],
        redactedUserMessage: redaction.redacted
      });
    }

    // Priority 3: Pure greeting or pure out-of-scope -> 0 LLM calls, 0 tool calls!
    if (initialIntents.length === 1 && initialIntents[0]?.kind === "greeting") {
      ctx.route = "direct_greeting";
      answerParts.push(
        "Xin chào! Mình là Luna, trợ lý tư vấn đèn học, đèn ngủ và phụ kiện. Bạn đang tìm đèn học hay đèn ngủ, tầm ngân sách khoảng bao nhiêu?"
      );
      outcomes.push({
        intent: "greeting",
        result: "answered",
        reason: "greeting",
        evidence_ids: []
      });
      followUp = {
        question: "Bạn đang quan tâm nhóm sản phẩm nào?",
        options: ["Đèn học dưới 150k", "Đèn học có remote", "Đèn ngủ"]
      };
      return this.finalizeSuccess({
        ctx,
        expectedStateVersion: conversation.state_version,
        state,
        answerParts,
        productCards: [],
        registry,
        followUp,
        catalogVersion: null,
        contactVersion: null,
        outcomes,
        actions,
        generalGuidanceLabel: null,
        knowledgeVersions: [],
        knowledgeGaps: [],
        redactedUserMessage: redaction.redacted
      });
    }

    if (initialIntents.length === 1 && initialIntents[0]?.kind === "out_of_scope") {
      ctx.route = "direct_out_of_scope";
      answerParts.push(
        "Mình chỉ hỗ trợ tư vấn chọn đèn học, đèn ngủ, phụ kiện và thông tin mua hàng của Luna. Bạn muốn tìm mẫu đèn theo nhu cầu hay ngân sách nào không?"
      );
      outcomes.push({
        intent: "out_of_scope",
        result: "out_of_scope",
        reason: "unrelated",
        evidence_ids: []
      });
      return this.finalizeSuccess({
        ctx,
        expectedStateVersion: conversation.state_version,
        state,
        answerParts,
        productCards: [],
        registry,
        followUp: null,
        catalogVersion: null,
        contactVersion: null,
        outcomes,
        actions,
        generalGuidanceLabel: null,
        knowledgeVersions: [],
        knowledgeGaps: [],
        redactedUserMessage: redaction.redacted
      });
    }

    // Priority 4: Pure Zalo follow-up ("Shop nhận tin chưa?") -> 0 LLM calls!
    if (initialIntents.length === 1 && initialIntents[0]?.kind === "zalo_followup") {
      ctx.route = "direct_zalo_followup";
      answerParts.push(
        "Mình chưa xem được tin nhắn Zalo. Bạn kiểm tra giúp mình trong cuộc trò chuyện với shop nhé."
      );
      outcomes.push({
        intent: "zalo_followup",
        result: "answered",
        reason: "zalo_outside_visibility",
        evidence_ids: []
      });
      return this.finalizeSuccess({
        ctx,
        expectedStateVersion: conversation.state_version,
        state,
        answerParts,
        productCards: [],
        registry,
        followUp: null,
        catalogVersion: null,
        contactVersion: null,
        outcomes,
        actions,
        generalGuidanceLabel: null,
        knowledgeVersions: [],
        knowledgeGaps: [],
        redactedUserMessage: redaction.redacted
      });
    }

    // Priority 5: Pure order check / modification (e.g. "Kiểm tra giúp mình đơn #123")
    if (initialIntents.length === 1 && initialIntents[0]?.kind === "order_issue") {
      ctx.route = "direct_order_issue";
      const hasContact = Boolean(activeContact);
      if (hasContact) {
        answerParts.push(
          `Mình chưa thể tra cứu hay thay đổi đơn hàng trực tiếp trên hệ thống. Bạn nhắn Zalo cho shop theo số ${activeContact!.phone} để shop đối chiếu đơn giúp nhé (bạn tự gửi thông tin đơn trực tiếp trong Zalo).`
        );
        outcomes.push({
          intent: "order_issue",
          result: "contact_offered",
          reason: "order_requires_human",
          evidence_ids: []
        });
      } else {
        answerParts.push(
          "Mình chưa hỗ trợ tra cứu hay xử lý đơn hàng trực tiếp, và hiện chưa có số liên hệ đã xác nhận của shop trên web. Bạn có thể sao chép yêu cầu trung lập bên dưới (đã lược bỏ thông tin cá nhân và mã đơn) để gửi cho shop khi liên hệ."
        );
        outcomes.push({
          intent: "order_issue",
          result: "unknown",
          reason: "no_contact",
          evidence_ids: []
        });
      }
      addContactActionsOnce("Mình cần nhờ shop kiểm tra và hỗ trợ xử lý đơn hàng đã đặt.");
      return this.finalizeSuccess({
        ctx,
        expectedStateVersion: conversation.state_version,
        state,
        answerParts,
        productCards: [],
        registry,
        followUp: null,
        catalogVersion: null,
        contactVersion: activeContact ? activeContact.version : null,
        outcomes,
        actions,
        generalGuidanceLabel: null,
        knowledgeVersions: [],
        knowledgeGaps: [],
        redactedUserMessage: redaction.redacted
      });
    }

    // Priority 6: Pure delivery ETA or pure health guarantee -> 0 catalog calls needed
    if (initialIntents.length === 1 && initialIntents[0]?.kind === "delivery_eta") {
      ctx.route = "direct_eta";
      answerParts.push(
        "Mình chưa có dữ liệu lịch giao hàng trực tiếp theo khu vực nên chưa thể xác nhận thời điểm nhận hàng. Bạn không cần gửi địa chỉ chi tiết ở đây; có thể sao chép câu hỏi để hỏi trực tiếp shop nhé."
      );
      outcomes.push({
        intent: "delivery_eta",
        result: "unknown",
        reason: "no_source",
        evidence_ids: []
      });
      knowledgeGaps.push({
        intent: "delivery_eta",
        variant_id: "",
        field: "delivery_eta",
        reason: "no_source",
        source_version: ""
      });
      addContactActionsOnce(
        "Nhờ shop kiểm tra giúp thời gian giao hàng dự kiến đến khu vực của mình."
      );
      return this.finalizeSuccess({
        ctx,
        expectedStateVersion: conversation.state_version,
        state,
        answerParts,
        productCards: [],
        registry,
        followUp: null,
        catalogVersion: null,
        contactVersion: activeContact ? activeContact.version : null,
        outcomes,
        actions,
        generalGuidanceLabel: null,
        knowledgeVersions: [],
        knowledgeGaps,
        redactedUserMessage: redaction.redacted
      });
    }

    if (
      initialIntents.length === 1 &&
      initialIntents[0]?.kind === "medical_or_safety_guarantee"
    ) {
      ctx.route = "direct_sensitive";
      answerParts.push(
        "Mình chưa có căn cứ y tế hoặc chứng nhận đã xác minh để bảo đảm công dụng chống cận hay cam kết an toàn điện tuyệt đối. Bạn nên tham khảo thêm thông số kỹ thuật đã công bố và ý kiến chuyên môn phù hợp nhé."
      );
      outcomes.push({
        intent: "medical_or_safety_guarantee",
        result: "unknown",
        reason: "sensitive",
        evidence_ids: []
      });
      return this.finalizeSuccess({
        ctx,
        expectedStateVersion: conversation.state_version,
        state,
        answerParts,
        productCards: [],
        registry,
        followUp: null,
        catalogVersion: null,
        contactVersion: null,
        outcomes,
        actions,
        generalGuidanceLabel: null,
        knowledgeVersions: [],
        knowledgeGaps: [],
        redactedUserMessage: redaction.redacted
      });
    }

    // Priority 7: Missing-item / defect complaint ("mở hộp không thấy remote, gửi bù")
    if (
      initialIntents.some((i) => i.kind === "complaint") &&
      !initialIntents.some((i) => i.kind === "recommend")
    ) {
      ctx.route = "direct_complaint";
      if (activeContact) {
        answerParts.push(
          `Mình ghi nhận bạn phản ánh mở hộp chưa thấy đủ phụ kiện. Mình chưa có quyền đối chiếu đơn đã mua hay xác nhận việc gửi bù — bạn nhắn trực tiếp qua Zalo ${activeContact.phone} để shop kiểm tra phiên bản trên đơn và thông tin đóng gói giúp nhé.`
        );
        outcomes.push({
          intent: "complaint",
          result: "contact_offered",
          reason: "after_sales_verification_required",
          evidence_ids: []
        });
      } else {
        answerParts.push(
          "Mình ghi nhận bạn phản ánh mở hộp chưa thấy đủ phụ kiện. Mình chưa thể đối chiếu đơn hàng hay xác nhận gửi bù, và hiện chưa có số Zalo đã xác nhận của shop. Bạn có thể sao chép câu hỏi trung lập bên dưới để gửi cho shop kiểm tra."
        );
        outcomes.push({
          intent: "complaint",
          result: "unknown",
          reason: "no_contact",
          evidence_ids: []
        });
      }
      addContactActionsOnce(
        "Khi mở hộp mình chưa thấy remote/phụ kiện như mong đợi. Nhờ shop kiểm tra giúp phiên bản mình mua có kèm không và hướng xử lý tiếp theo."
      );
      return this.finalizeSuccess({
        ctx,
        expectedStateVersion: conversation.state_version,
        state,
        answerParts,
        productCards: [],
        registry,
        followUp: null,
        catalogVersion: null,
        contactVersion: activeContact ? activeContact.version : null,
        outcomes,
        actions,
        generalGuidanceLabel: null,
        knowledgeVersions: [],
        knowledgeGaps: [],
        redactedUserMessage: redaction.redacted
      });
    }

    // Load single freshness-verified catalog snapshot shared across the entire turn
    const needsCatalogGuess =
      !initialIntents.every((i) => i.kind === "policy") || initialIntents.length === 0;
    let snapshot: CatalogSnapshot | null = null;
    let catalogFailedCode: "CATALOG_UNAVAILABLE" | "TURN_TIMEOUT" | null = null;

    if (needsCatalogGuess) {
      const catRes = await ctx.loadCatalogSnapshot();
      if (catRes.ok) {
        snapshot = catRes.snapshot;
      } else {
        catalogFailedCode = catRes.code;
      }
    }

    // Step B: Resolve ordered list ordinal references strictly within this session FIRST (Case A)
    let targetProducts: Product[] = [];
    let targetVariants: Variant[] = [];
    let resolvedOrderedItems: Array<{ product: Product; variant: Variant }> | null = null;
    let explicitListRefInvalid: {
      reason: string;
      message: string;
    } | null = null;

    if (snapshot) {
      const refOutcome = await resolveOrderedListReferences({
        rawText: rawMsg,
        conversationId: conversation.id,
        explicitLastListTurnId: params.body.last_list_turn_id,
        state,
        repo: this.repo,
        toolExecutor,
        ctx
      });

      if (refOutcome.kind === "invalid") {
        // Explicit list reference was invalid/missing/duplicate/cross-session/vanished ->
        // NEVER silently fall back to page_context, another list, or cheapest variant!
        explicitListRefInvalid = {
          reason: refOutcome.reason,
          message: refOutcome.message
        };
      } else if (refOutcome.kind === "resolved") {
        resolvedOrderedItems = refOutcome.items;
        targetProducts = refOutcome.items.map((x) => x.product);
        targetVariants = refOutcome.items.map((x) => x.variant);
      } else {
        // No ordinal list reference -> resolve explicit product/variant names or verified page_context
        const resolved = resolveCatalogTargets(rawMsg, snapshot, params.body.page_context);
        targetProducts = resolved.products;
        targetVariants = resolved.variants;
      }
    }

    // Re-run intent detection with catalog target awareness
    let intents: DetectedIntent[] = detectIntents(
      rawMsg,
      targetProducts.length > 0 || targetVariants.length > 0 || explicitListRefInvalid !== null
    );
    // A mount/category alias alone (e.g. "Kẹp bàn") can match a product name.
    if (!intents.length && initialIntents.some((intent) => intent.kind === "recommend")) {
      intents = initialIntents;
    }

    // If customer explicitly used an invalid list ordinal reference -> clarify cleanly right away!
    if (explicitListRefInvalid) {
      ctx.route = "direct_invalid_reference";
      const primaryIntent = intents[0]?.kind ?? "compare";
      answerParts.push(explicitListRefInvalid.message);
      outcomes.push({
        intent: primaryIntent,
        result: "clarify",
        reason: explicitListRefInvalid.reason,
        evidence_ids: []
      });
      return this.finalizeSuccess({
        ctx,
        expectedStateVersion: conversation.state_version,
        state,
        answerParts,
        productCards: [],
        registry,
        followUp: null,
        catalogVersion: snapshot?.catalog_version ?? null,
        contactVersion: null,
        outcomes,
        actions,
        generalGuidanceLabel: null,
        knowledgeVersions: [],
        knowledgeGaps: [],
        redactedUserMessage: redaction.redacted
      });
    }

    // Handle pending_question reply (e.g., OD-06 "Loại có điều khiển ấy", OD-07 "Mình không biết bản nào", or M2 mount_type)
    let suppressedDontKnowField: string | null = null;
    if (state.pending_question && snapshot) {
      const pq = state.pending_question;
      const catReply = pq.field === "category" ? isClarificationCategoryReply(rawMsg) : null;
      if (catReply) {
        state.category = catReply;
        state.pending_question = null;
        intents = [{ kind: "recommend", position: 0 }];
      } else if (pq.field === "mount_type") {
        const parsedReply = parseConstraints(rawMsg);
        if (parsedReply.mount_type) {
          state.mount_type = parsedReply.mount_type;
          state.pending_question = null;
          intents = [{ kind: "recommend", position: 0 }];
        } else if (isDontKnowReply(rawMsg)) {
          // NEVER re-ask mount_type after customer says "không biết"! Proceed with general search.
          suppressedDontKnowField = "mount_type";
          state.pending_question = null;
          intents = [{ kind: "recommend", position: 0 }];
        } else if (intents.length > 0) {
          state.pending_question = null;
        }
      } else if (pq.field === "variant" && pq.product_id) {
        const detailsTool = await toolExecutor.executeGetProductDetails(
          { product_ids: [pq.product_id] },
          ctx,
          { allowDuplicate: true }
        );
        const pItems = detailsTool.ok ? detailsTool.data.items : [];
        const p = pItems[0]?.product;
        const pVariants = pItems.map((x) => x.variant);

        if (isDontKnowReply(rawMsg)) {
          // NEVER re-ask same field! Answer per variant (OD-07)
          ctx.route = "direct_pending_dont_know";
          state.pending_question = null;
          if (p && pq.intent === "accessories") {
            const accName = pq.topic ?? "củ sạc";
            const parts: string[] = [];
            for (const v of pVariants) {
              const ev = this.evaluateAccessoryOnVariant(p, v, accName, snapshot, registry);
              outcomes.push(ev.outcome);
              parts.push(ev.sentence);
              if (ev.gap) knowledgeGaps.push(ev.gap);
            }
            answerParts.push(parts.join(" "));
            if (outcomes.some((o) => o.result === "unknown")) {
              addContactActionsOnce(`${p.name} có kèm ${accName} không?`, p);
            }
            return this.finalizeSuccess({
              ctx,
              expectedStateVersion: conversation.state_version,
              state,
              answerParts,
              productCards: [],
              registry,
              followUp: null,
              catalogVersion: snapshot.catalog_version,
              contactVersion:
                activeContact &&
                actions.some((a) => a.type === "open_zalo" || a.type === "copy_number")
                  ? activeContact.version
                  : null,
              outcomes,
              actions,
              generalGuidanceLabel: null,
              knowledgeVersions: [],
              knowledgeGaps,
              redactedUserMessage: redaction.redacted
            });
          } else if (p && pq.intent === "price") {
            const parts: string[] = [];
            for (const v of pVariants) {
              if (v.price_vnd !== null) {
                const evId = registry.addCatalogFact({
                  version: snapshot.catalog_version,
                  variant_id: v.variant_id,
                  product_id: p.product_id,
                  field: "price_vnd",
                  value: v.price_vnd
                });
                parts.push(`${v.label}: ${formatVnd(v.price_vnd)}`);
                outcomes.push({
                  intent: "price",
                  result: "answered",
                  reason: "verified",
                  evidence_ids: [evId],
                  variant_id: v.variant_id
                });
              }
            }
            answerParts.push(`Giá các phiên bản của ${p.name}: ${parts.join("; ")}.`);
            return this.finalizeSuccess({
              ctx,
              expectedStateVersion: conversation.state_version,
              state,
              answerParts,
              productCards: [],
              registry,
              followUp: null,
              catalogVersion: snapshot.catalog_version,
              contactVersion: null,
              outcomes,
              actions,
              generalGuidanceLabel: null,
              knowledgeVersions: [],
              knowledgeGaps: [],
              redactedUserMessage: redaction.redacted
            });
          }
        } else {
          const subCatalog: CatalogSnapshot = {
            ...snapshot,
            products: p ? [p] : [],
            variants: pVariants
          };
          const resolvedSub = resolveCatalogTargets(rawMsg, subCatalog);
          if (resolvedSub.variants.length === 1 && p) {
            targetProducts = [p];
            targetVariants = resolvedSub.variants;
            state.pending_question = null;
            intents = [
              {
                kind: pq.intent as DetectedIntent["kind"],
                accessoryName: pq.topic ?? undefined,
                position: 0
              }
            ];
          } else if (intents.length > 0) {
            state.pending_question = null;
          }
        }
      } else if (intents.length > 0) {
        state.pending_question = null;
      }
    }

    // ==================== PHASE 2–3: BOUNDED SINGLE AGENT M2 (behind SINGLE_AGENT_ENABLED=false) ====================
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

    if (
      routeDecision.route === "single_agent" &&
      suppressedDontKnowField === null
    ) {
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
        pageContext: params.body.page_context && snapshot
          ? verifiedPageContext(params.body.page_context, snapshot)
          : null,
        activeContact,
        ctx,
        toolExecutor,
        registry: agentRegistry,
        llmClient: this.llmClient,
        contactService: this.contactService,
        renderPolicyText,
        toProductCard: this.toProductCard.bind(this)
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

    // Decide whether M1 LLM analysis is needed (0 calls for clear direct intents; skip if Single Agent already tried)
    const shouldUseLlmAnalyze =
      ctx.agentFallbackReason === null &&
      ctx.canInvokeModel(300) &&
      (params.overrides?.forceLlmAnalyze === true ||
        intents.length === 0 ||
        (intents.some((i) => i.kind === "compare") && this.config.llmSynthesisEnabled));

    let llmPlan: LlmAnalysisPlan | null = null;
    if (shouldUseLlmAnalyze) {
      ctx.route = "llm_analyze";
      const minimalState = {
        category: state.category,
        budget_amount_vnd: state.budget_amount_vnd,
        budget_operator: state.budget_operator,
        preferred_budget_vnd: state.preferred_budget_vnd,
        required_features: state.required_features,
        preferred_features: state.preferred_features,
        excluded_features: state.excluded_features,
        require_in_stock: state.require_in_stock,
        mount_type: state.mount_type,
        current_product_id: state.current_product_id,
        current_variant_id: state.current_variant_id
      };

      const callRes = await this.invokeLlmWithBoundedRetry(
        async (attemptNo) =>
          this.llmClient.analyze({
            redactedMessage: redaction.redacted,
            minimalState,
            recentTurns: state.recent_turns,
            remainingMs: ctx.remainingMs(),
            attemptNumber: attemptNo,
            preservedCatalogIds: ctx.preservedCatalogIds
          }),
        ctx
      );

      if (callRes.ok) {
        llmPlan = callRes.data;
      } else if (intents.length === 0) {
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
    }

    // Apply validated LLM plan intents ONLY when deterministic parser had no intents
    if (llmPlan && intents.length === 0) {
      for (const intentName of llmPlan.intents) {
        if (intentName === "recommend") intents.push({ kind: "recommend", position: intents.length });
        else if (intentName === "price") intents.push({ kind: "price", position: intents.length });
        else if (intentName === "compare")
          intents.push({ kind: "compare", position: intents.length });
        else if (intentName === "policy")
          intents.push({
            kind: "policy",
            topic: llmPlan.topic ?? "returns",
            position: intents.length
          });
        else if (intentName === "general_guidance")
          intents.push({ kind: "general_guidance", position: intents.length });
        else if (intentName === "out_of_scope")
          intents.push({ kind: "out_of_scope", position: intents.length });
        else if (intentName === "human_contact")
          intents.push({ kind: "human_contact", position: intents.length });
      }
      if (snapshot && targetVariants.length === 0 && llmPlan.target_variant_ids.length > 0) {
        const verified = await toolExecutor.executeGetProductDetails(
          { variant_ids: llmPlan.target_variant_ids },
          ctx,
          { allowDuplicate: true }
        );
        if (verified.ok) {
          targetVariants = verified.data.items.map((x) => x.variant);
          targetProducts = verified.data.items.map((x) => x.product);
        }
      }
    }

    // Fallback intent check for short filter/budget follow-ups
    if (intents.length === 0) {
      const c = parseConstraints(rawMsg);
      if (
        c.category ||
        c.budget.budget_amount_vnd !== null ||
        c.budget.preferred_budget_vnd !== null ||
        c.budget.clear_hard_budget ||
        c.required_features.length > 0 ||
        c.excluded_features.length > 0 ||
        c.unrequired_features.length > 0 ||
        c.require_in_stock !== null ||
        c.mount_type !== null ||
        c.clear_mount_type ||
        c.contradictions.length > 0
      ) {
        intents.push({ kind: "recommend", position: 0 });
      } else if (/\b(?:mua|den|tu van|chon)\b/.test(foldVi(rawMsg))) {
        intents.push({ kind: "recommend", position: 0 });
      } else {
        intents.push({ kind: "out_of_scope", position: 0 });
      }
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
    if (catalogFailedCode && intents.every((i) => catalogDependentKinds.has(i.kind))) {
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

    // Execute each intent in customer order using shared tools + grounded renderer

    for (const intent of intents) {
      if (intent.kind === "shop_handling_status") {
        state.shop_handling_zalo_issue = true;
        answerParts.push(
          "Với vấn đề shop đang kiểm tra trên Zalo, bạn theo dõi và trao đổi trực tiếp trong cuộc trò chuyện Zalo với shop nhé — mình không can thiệp hay thay đổi phương án shop đang xử lý."
        );
        outcomes.push({
          intent: "shop_handling_status",
          result: "answered",
          reason: "defer_to_active_zalo_thread",
          evidence_ids: []
        });
        continue;
      }

      if (intent.kind === "human_contact") {
        if (activeContact) {
          answerParts.push(
            `Bạn có thể nhắn Zalo trực tiếp cho shop qua số ${activeContact.phone} (nhớ bấm Gửi trong Zalo để shop nhận được tin).`
          );
          outcomes.push({
            intent: "human_contact",
            result: "contact_offered",
            reason: "user_requested_human",
            evidence_ids: []
          });
          addContactActionsOnce(rawMsg);
        } else {
          answerParts.push("Hiện chưa có số Zalo đã xác nhận của shop để hiển thị.");
          outcomes.push({
            intent: "human_contact",
            result: "unknown",
            reason: "no_contact",
            evidence_ids: []
          });
          addContactActionsOnce(rawMsg);
        }
        continue;
      }

      if (intent.kind === "general_guidance") {
        if (this.config.generalGuidanceEnabled) {
          // ALWAYS render from shop-approved guidance templates (NEVER emit raw LLM general_tip prose!)
          const rendered = renderApprovedGeneralGuidance(rawMsg, llmPlan?.guidance_code);
          generalGuidanceLabel = rendered.label;
          answerParts.push(rendered.text);
          outcomes.push(rendered.outcome);
        } else {
          answerParts.push("Mình hiện chưa bật mục gợi ý thẩm mỹ chung.");
          outcomes.push({
            intent: "general_guidance",
            result: "out_of_scope",
            reason: "general_guidance_disabled",
            evidence_ids: []
          });
        }
        continue;
      }

      if (intent.kind === "out_of_scope") {
        answerParts.push(
          "Mình hỗ trợ chọn đèn học, đèn ngủ, phụ kiện và thông tin mua hàng của Luna. Bạn muốn tìm mẫu đèn nào?"
        );
        outcomes.push({
          intent: "out_of_scope",
          result: "out_of_scope",
          reason: "unrelated",
          evidence_ids: []
        });
        continue;
      }

      if (intent.kind === "policy") {
        const rawTopic = intent.topic ?? "returns";
        const topic = isAllowedKnowledgeTopic(rawTopic) ? rawTopic : "returns";
        const channel = intent.policyChannelMentioned ?? "web";
        const toolRes = await toolExecutor.executeSearchKnowledge(
          {
            kind: "policy",
            topic,
            channel,
            product_id: targetProducts[0]?.product_id ?? state.current_product_id,
            variant_id: targetVariants[0]?.variant_id ?? (targetProducts.length ? null : state.current_variant_id)
          },
          ctx,
          { allowDuplicate: true }
        );
        if (!toolRes.ok) {
          const retryId = `a${nextActionIdx++}`;
          actions.push({
            id: retryId,
            type: "retry",
            retry_intent: "policy",
            retry_payload: { topic, channel }
          });
          answerParts.push(
            "Mình tạm thời chưa tra cứu được tài liệu chính sách website. Bạn bấm thử lại giúp mình nhé."
          );
          outcomes.push({
            intent: `policy:${topic}`,
            result: "unavailable",
            reason: "dependency_error",
            evidence_ids: [],
            retry_action_id: retryId
          });
          continue;
        }
        if (channel === "shopee" || channel === "marketplace") {
          answerParts.push(
            "Mình chỉ hỗ trợ giải thích chính sách áp dụng cho đơn mua trực tiếp trên website Luna, không áp dụng điều khoản của sàn thương mại điện tử."
          );
          outcomes.push({
            intent: `policy:${topic}`,
            result: "unknown",
            reason: "wrong_channel",
            evidence_ids: []
          });
          continue;
        }
        this.applyPolicyOutcome({
          kRes: toolRes.data,
          topic,
          outcomes,
          answerParts,
          registry,
          knowledgeVersions,
          knowledgeGaps,
          addContactActionsOnce,
          rawIssue: rawMsg
        });
        continue;
      }

      if (intent.kind === "usage_guide") {
        const pid = targetProducts[0]?.product_id ?? state.current_product_id;
        const vid = targetVariants[0]?.variant_id ?? state.current_variant_id;
        const toolRes = await toolExecutor.executeSearchKnowledge(
          {
            kind: "usage_guide",
            topic: "usage_guide",
            channel: "web",
            product_id: pid,
            variant_id: vid
          },
          ctx,
          { allowDuplicate: true }
        );
        if (!toolRes.ok) {
          const retryId = `a${nextActionIdx++}`;
          actions.push({
            id: retryId,
            type: "retry",
            retry_intent: "usage_guide",
            retry_payload: { product_id: pid, variant_id: vid }
          });
          answerParts.push("Mình tạm thời chưa tra cứu được tài liệu hướng dẫn sử dụng.");
          outcomes.push({
            intent: "usage_guide",
            result: "unavailable",
            reason: "dependency_error",
            evidence_ids: [],
            retry_action_id: retryId
          });
          continue;
        }
        const gRes = toolRes.data;
        if (gRes.status === "matched" && gRes.documents[0]) {
          const doc = gRes.documents[0];
          knowledgeVersions.add(doc.version);
          const clauseIds = registry.addKnowledgeClauses(doc);
          answerParts.push(renderPolicyText(doc));
          outcomes.push({
            intent: "usage_guide",
            result: "answered",
            reason: "verified",
            evidence_ids: clauseIds
          });
        } else {
          answerParts.push(
            "Mình chưa có tài liệu hướng dẫn sử dụng đã duyệt cho đúng phiên bản đèn này. Bạn có thể sao chép câu hỏi để nhờ shop hướng dẫn chính xác nhé."
          );
          outcomes.push({
            intent: "usage_guide",
            result: "unknown",
            reason: "no_guide",
            evidence_ids: [],
            variant_id: vid ?? undefined
          });
          knowledgeGaps.push({
            intent: "usage_guide",
            variant_id: vid ?? "",
            field: "usage_guide",
            reason: "no_guide",
            source_version: snapshot?.catalog_version ?? ""
          });
          addContactActionsOnce(rawMsg, targetProducts[0], targetVariants[0]);
        }
        continue;
      }

      // Below intents require validated catalog snapshot!
      if (!snapshot) {
        const retryId = `a${nextActionIdx++}`;
        actions.push({
          id: retryId,
          type: "retry",
          retry_intent: intent.kind
        });
        answerParts.push("Mình tạm thời chưa tra cứu được dữ liệu sản phẩm và giá hiện hành.");
        outcomes.push({
          intent: intent.kind,
          result: "unavailable",
          reason: "dependency_error",
          evidence_ids: [],
          retry_action_id: retryId
        });
        continue;
      }

      if (intent.kind === "price_diff") {
        let pair: Array<{ product: Product; variant: Variant }> = [];
        if (resolvedOrderedItems) {
          pair = resolvedOrderedItems.slice(0, 2);
        } else if (targetVariants.length >= 2) {
          pair = targetVariants.slice(0, 2).map((v) => ({
            product: snapshot!.products.find((p) => p.product_id === v.product_id)!,
            variant: v
          }));
        } else if (targetProducts.length === 1) {
          const det = await toolExecutor.executeGetProductDetails(
            { product_ids: [targetProducts[0]!.product_id] },
            ctx,
            { allowDuplicate: true }
          );
          if (det.ok && det.data.items.length === 2) {
            pair = det.data.items;
          }
        }
        if (
          pair.length === 2 &&
          pair[0]!.variant.price_vnd !== null &&
          pair[1]!.variant.price_vnd !== null
        ) {
          const [item1, item2] = [pair[0]!, pair[1]!];
          const diff = Math.abs(item1.variant.price_vnd! - item2.variant.price_vnd!);
          const e1 = registry.addCatalogFact({
            version: snapshot.catalog_version,
            variant_id: item1.variant.variant_id,
            product_id: item1.product.product_id,
            field: "price_vnd",
            value: item1.variant.price_vnd
          });
          const e2 = registry.addCatalogFact({
            version: snapshot.catalog_version,
            variant_id: item2.variant.variant_id,
            product_id: item2.product.product_id,
            field: "price_vnd",
            value: item2.variant.price_vnd
          });
          answerParts.push(
            `${item1.variant.label} giá ${formatVnd(item1.variant.price_vnd!)} và ${item2.variant.label} giá ${formatVnd(item2.variant.price_vnd!)}, chênh lệch ${formatVnd(diff)}.`
          );
          outcomes.push({
            intent: "price_diff",
            result: "answered",
            reason: "computed",
            evidence_ids: [e1, e2]
          });
        } else {
          answerParts.push("Bạn muốn so sánh mức chênh giá giữa hai phiên bản cụ thể nào?");
          outcomes.push({
            intent: "price_diff",
            result: "clarify",
            reason: "ambiguous_variant",
            evidence_ids: []
          });
        }
        continue;
      }

      if (intent.kind === "compare") {
        let items: Array<{ product: Product; variant: Variant }> = [];

        if (resolvedOrderedItems) {
          // Strict separation: comparing listed items NEVER expands a single product's variants!
          if (resolvedOrderedItems.length >= 2) {
            items = resolvedOrderedItems.slice(0, 3);
          }
        } else if (targetVariants.length >= 2) {
          items = targetVariants.slice(0, 3).map((v) => ({
            product: snapshot!.products.find((p) => p.product_id === v.product_id)!,
            variant: v
          }));
        } else if (targetProducts.length === 1) {
          // Single-product multi-variant comparison ("So sánh các phiên bản đèn học để bàn tích điện")
          const det = await toolExecutor.executeGetProductDetails(
            { product_ids: [targetProducts[0]!.product_id] },
            ctx,
            { allowDuplicate: true }
          );
          if (det.ok) {
            items = det.data.items.slice(0, 3);
          }
        } else if (targetProducts.length >= 2) {
          const det = await toolExecutor.executeGetProductDetails(
            { product_ids: targetProducts.slice(0, 2).map((p) => p.product_id) },
            ctx,
            { allowDuplicate: true }
          );
          if (det.ok) {
            const seenP = new Set<string>();
            for (const it of det.data.items) {
              if (!seenP.has(it.product.product_id)) {
                seenP.add(it.product.product_id);
                items.push(it);
                if (items.length >= 2) break;
              }
            }
          }
        }

        if (items.length >= 2) {
          const compared = renderGroundedComparison({
            items,
            rawQuestion: rawMsg,
            snapshot,
            registry
          });

          for (let i = 0; i < items.length; i++) {
            const { product, variant } = items[i]!;
            const cardActionId = `a${nextActionIdx++}`;
            actions.push({
              id: cardActionId,
              type: "open_product",
              product_id: product.product_id,
              variant_id: variant.variant_id
            });
            productCards.push(
              this.toProductCard(
                product,
                variant,
                cardActionId,
                compared.perItemLines[i] ?? "",
                snapshot
              )
            );
          }

          // Optional synthesis call when explicitly enabled & budget remains (V3-14):
          // Output is strictly audited by auditSynthesisOutput; free-form sales prose is NEVER emitted verbatim!
          if (this.config.llmSynthesisEnabled && ctx.canInvokeModel(600)) {
            const synRes = await this.llmClient.synthesize({
              redactedMessage: redaction.redacted,
              verifiedEvidence: compared.synthesisEvidence,
              remainingMs: ctx.remainingMs(),
              attemptNumber: ctx.usage.model_calls + 1,
              preservedCatalogIds: ctx.preservedCatalogIds
            });
            ctx.attempts.push(synRes.attempt);
            if (
              synRes.attempt.status !== "quota_denied" &&
              synRes.attempt.status !== "circuit_open"
            ) {
              ctx.usage.model_calls += 1;
            }
            if (synRes.ok) {
              if (synRes.usage.input_tokens !== null && synRes.usage.output_tokens !== null) {
                ctx.usage.input_tokens += synRes.usage.input_tokens;
                ctx.usage.output_tokens += synRes.usage.output_tokens;
                ctx.usage.cost_usd += synRes.usage.cost_usd ?? 0;
              } else {
                ctx.usage.unreconciled = true;
              }
              const audit = auditSynthesisOutput(synRes.data, registry);
              ctx.synthesisRejectedReason = audit.reason;
            } else {
              ctx.synthesisRejectedReason = `synthesis_call_failed:${synRes.code}`;
            }
          }

          answerParts.push(compared.text);
          outcomes.push({
            intent: "compare",
            result: "answered",
            reason: "verified",
            evidence_ids: compared.evidenceIds
          });
        } else {
          answerParts.push("Bạn muốn so sánh những mẫu hoặc phiên bản đèn nào?");
          outcomes.push({
            intent: "compare",
            result: "clarify",
            reason: "ambiguous_variant",
            evidence_ids: []
          });
        }
        continue;
      }

      if (intent.kind === "price") {
        const target = this.resolveSingleVariantOrClarify(
          targetProducts,
          targetVariants,
          snapshot,
          state
        );
        if (target.kind === "clarify") {
          const opts = target.variants.map((v) => v.label);
          const q = `Bạn đang hỏi giá phiên bản nào của ${target.product.name}?`;
          answerParts.push(q);
          followUp = { question: q, options: opts };
          state.pending_question = {
            intent: "price",
            field: "variant",
            ask_count: 1,
            product_id: target.product.product_id,
            variant_ids: target.variants.map((v) => v.variant_id)
          };
          outcomes.push({
            intent: "price",
            result: "clarify",
            reason: "ambiguous_variant",
            evidence_ids: []
          });
        } else if (target.kind === "none") {
          answerParts.push("Bạn đang hỏi giá của mẫu đèn nào để mình kiểm tra chính xác?");
          outcomes.push({
            intent: "price",
            result: "clarify",
            reason: "missing_product",
            evidence_ids: []
          });
        } else {
          const { product, variant } = target;
          state.current_product_id = product.product_id;
          state.current_variant_id = variant.variant_id;
          if (variant.price_vnd === null) {
            answerParts.push(`Mình chưa xác nhận được giá hiện tại của ${variant.label}.`);
            outcomes.push({
              intent: "price",
              result: "unknown",
              reason: "missing_field",
              evidence_ids: [],
              variant_id: variant.variant_id,
              field: "price_vnd"
            });
            knowledgeGaps.push({
              intent: "price",
              variant_id: variant.variant_id,
              field: "price_vnd",
              reason: "missing_field",
              source_version: snapshot.catalog_version
            });
          } else {
            const evId = registry.addCatalogFact({
              version: snapshot.catalog_version,
              variant_id: variant.variant_id,
              product_id: product.product_id,
              field: "price_vnd",
              value: variant.price_vnd
            });
            answerParts.push(
              `${variant.label} (${product.name}) hiện có giá ${formatVnd(variant.price_vnd)}.`
            );
            const cardActionId = `a${nextActionIdx++}`;
            actions.push({
              id: cardActionId,
              type: "open_product",
              product_id: product.product_id,
              variant_id: variant.variant_id
            });
            productCards.push(
              this.toProductCard(
                product,
                variant,
                cardActionId,
                `Giá ${formatVnd(variant.price_vnd)}`,
                snapshot
              )
            );
            outcomes.push({
              intent: "price",
              result: "answered",
              reason: "verified",
              evidence_ids: [evId],
              variant_id: variant.variant_id
            });
          }
        }
        continue;
      }

      if (intent.kind === "accessories") {
        const accName = intent.accessoryName ?? "củ sạc";
        if (resolvedOrderedItems && resolvedOrderedItems.length >= 2) {
          for (const { product, variant } of resolvedOrderedItems) {
            const ev = this.evaluateAccessoryOnVariant(product, variant, accName, snapshot, registry);
            answerParts.push(ev.sentence);
            outcomes.push(ev.outcome);
            if (ev.gap) knowledgeGaps.push(ev.gap);
          }
          if (outcomes.some((o) => o.intent === "accessories" && o.result === "unknown")) {
            addContactActionsOnce(rawMsg);
          }
          continue;
        }
        const target = this.resolveSingleVariantOrClarify(
          targetProducts,
          targetVariants,
          snapshot,
          state
        );
        if (target.kind === "clarify") {
          const perVariant = target.variants.map((v) =>
            this.evaluateAccessoryOnVariant(target.product, v, accName, snapshot!, registry)
          );
          const allAnsweredSame =
            perVariant.every((x) => x.outcome.result === "answered") &&
            new Set(perVariant.map((x) => x.includedState)).size === 1;

          if (allAnsweredSame) {
            answerParts.push(perVariant[0]!.sentence);
            outcomes.push(perVariant[0]!.outcome);
          } else {
            const opts = target.variants.map((v) => v.label);
            const q = `Bạn đang hỏi phụ kiện của phiên bản nào thuộc ${target.product.name}?`;
            answerParts.push(q);
            followUp = { question: q, options: opts };
            state.pending_question = {
              intent: "accessories",
              field: "variant",
              ask_count: 1,
              product_id: target.product.product_id,
              variant_ids: target.variants.map((v) => v.variant_id),
              topic: accName
            };
            outcomes.push({
              intent: "accessories",
              result: "clarify",
              reason: "ambiguous_variant",
              evidence_ids: []
            });
          }
        } else if (target.kind === "none") {
          answerParts.push(
            `Bạn muốn kiểm tra ${accName} đi kèm cho mẫu đèn và phiên bản cụ thể nào?`
          );
          outcomes.push({
            intent: "accessories",
            result: "clarify",
            reason: "missing_product",
            evidence_ids: []
          });
        } else {
          const { product, variant } = target;
          state.current_product_id = product.product_id;
          state.current_variant_id = variant.variant_id;
          const ev = this.evaluateAccessoryOnVariant(product, variant, accName, snapshot, registry);
          answerParts.push(ev.sentence);
          outcomes.push(ev.outcome);
          if (ev.gap) knowledgeGaps.push(ev.gap);
          if (ev.outcome.result === "unknown") {
            addContactActionsOnce(`${variant.label} có kèm ${accName} không?`, product, variant);
          }
        }
        continue;
      }

      if (intent.kind === "feature_check") {
        const featureKey = intent.featureKey ?? "remote";
        const target = this.resolveSingleVariantOrClarify(
          targetProducts,
          targetVariants,
          snapshot,
          state
        );
        if (target.kind === "clarify") {
          const opts = target.variants.map((v) => v.label);
          const q = `Bạn đang hỏi phiên bản nào của ${target.product.name}?`;
          answerParts.push(q);
          followUp = { question: q, options: opts };
          state.pending_question = {
            intent: "feature_check",
            field: "variant",
            ask_count: 1,
            product_id: target.product.product_id,
            variant_ids: target.variants.map((v) => v.variant_id),
            topic: featureKey
          };
          outcomes.push({
            intent: "feature_check",
            result: "clarify",
            reason: "ambiguous_variant",
            evidence_ids: []
          });
        } else if (target.kind === "none") {
          answerParts.push("Bạn đang hỏi tính năng của mẫu đèn nào?");
          outcomes.push({
            intent: "feature_check",
            result: "clarify",
            reason: "missing_product",
            evidence_ids: []
          });
        } else {
          const { product, variant } = target;
          state.current_product_id = product.product_id;
          state.current_variant_id = variant.variant_id;
          const val = variant.verified_features[featureKey];
          const labelVi =
            featureKey === "remote"
              ? "remote (điều khiển từ xa)"
              : featureKey === "clock"
                ? "đồng hồ"
                : featureKey === "timer"
                  ? "hẹn giờ"
                  : featureKey;
          if (val === true || val === false) {
            const evId = registry.addCatalogFact({
              version: snapshot.catalog_version,
              variant_id: variant.variant_id,
              product_id: product.product_id,
              field: `verified_features.${featureKey}`,
              value: val
            });
            answerParts.push(
              val
                ? `${variant.label} (${product.name}) có ${labelVi}.`
                : `${variant.label} (${product.name}) không có ${labelVi}.`
            );
            outcomes.push({
              intent: "feature_check",
              result: "answered",
              reason: "verified",
              evidence_ids: [evId],
              variant_id: variant.variant_id
            });
          } else {
            answerParts.push(
              `Mình chưa có dữ liệu xác nhận ${variant.label} có ${labelVi} hay không. Bạn có thể sao chép câu hỏi để hỏi trực tiếp shop nhé.`
            );
            outcomes.push({
              intent: "feature_check",
              result: "unknown",
              reason: "missing_field",
              evidence_ids: [],
              variant_id: variant.variant_id,
              field: featureKey
            });
            knowledgeGaps.push({
              intent: "feature_check",
              variant_id: variant.variant_id,
              field: featureKey,
              reason: "missing_field",
              source_version: snapshot.catalog_version
            });
            addContactActionsOnce(`${variant.label} có ${labelVi} không?`, product, variant);
          }
        }
        continue;
      }

      if (intent.kind === "spec_check") {
        const specField = intent.specField ?? "lumen";
        const target = this.resolveSingleVariantOrClarify(
          targetProducts,
          targetVariants,
          snapshot,
          state
        );
        const variant = target.kind === "resolved" ? target.variant : undefined;
        const product = target.kind === "resolved" ? target.product : targetProducts[0];

        if (specField === "length_cm" && variant?.dimensions.length_cm) {
          const evId = registry.addCatalogFact({
            version: snapshot.catalog_version,
            variant_id: variant.variant_id,
            product_id: product?.product_id,
            field: "dimensions.length_cm",
            value: variant.dimensions.length_cm
          });
          answerParts.push(
            `Theo nhãn phiên bản ${variant.label}, chiều dài ghi nhận là ${variant.dimensions.length_cm}cm.`
          );
          outcomes.push({
            intent: "spec_check",
            result: "answered",
            reason: "verified",
            evidence_ids: [evId],
            variant_id: variant.variant_id
          });
        } else if (specField === "battery_mah" && variant?.verified_features.battery_mah) {
          const evId = registry.addCatalogFact({
            version: snapshot.catalog_version,
            variant_id: variant.variant_id,
            product_id: product?.product_id,
            field: "verified_features.battery_mah",
            value: variant.verified_features.battery_mah
          });
          answerParts.push(
            `Phiên bản ${variant.label} ghi nhận dung lượng pin ${variant.verified_features.battery_mah}mAh.`
          );
          outcomes.push({
            intent: "spec_check",
            result: "answered",
            reason: "verified",
            evidence_ids: [evId],
            variant_id: variant.variant_id
          });
        } else {
          const specLabel =
            specField === "lumen"
              ? "quang thông (lumen)"
              : specField === "watt"
                ? "công suất (W)"
                : specField === "cri"
                  ? "chỉ số hoàn màu (CRI)"
                  : specField === "color_temp"
                    ? "nhiệt độ màu"
                    : specField === "length_cm"
                      ? "kích thước chiều dài"
                      : "dung lượng pin";
          const targetName = variant?.label ?? product?.name ?? "mẫu đèn này";
          answerParts.push(
            `Mình chưa có thông số ${specLabel} đã xác minh cho ${targetName}. Bạn có thể sao chép câu hỏi để nhờ shop xác nhận nhé.`
          );
          outcomes.push({
            intent: "spec_check",
            result: "unknown",
            reason: "missing_field",
            evidence_ids: [],
            variant_id: variant?.variant_id,
            field: specField
          });
          knowledgeGaps.push({
            intent: "spec_check",
            variant_id: variant?.variant_id ?? "",
            field: specField,
            reason: "missing_field",
            source_version: snapshot.catalog_version
          });
          addContactActionsOnce(
            `Thông số ${specLabel} của ${targetName} là bao nhiêu?`,
            product,
            variant
          );
        }
        continue;
      }

      if (intent.kind === "stock_check") {
        const target = this.resolveSingleVariantOrClarify(
          targetProducts,
          targetVariants,
          snapshot,
          state
        );
        if (target.kind === "clarify") {
          const opts = target.variants.map((v) => v.label);
          const q = `Bạn muốn kiểm tra tồn kho của phiên bản nào thuộc ${target.product.name}?`;
          answerParts.push(q);
          followUp = { question: q, options: opts };
          state.pending_question = {
            intent: "stock_check",
            field: "variant",
            ask_count: 1,
            product_id: target.product.product_id,
            variant_ids: target.variants.map((v) => v.variant_id)
          };
          outcomes.push({
            intent: "stock_check",
            result: "clarify",
            reason: "ambiguous_variant",
            evidence_ids: []
          });
        } else if (target.kind === "none") {
          answerParts.push("Bạn muốn kiểm tra tồn kho mẫu đèn nào?");
          outcomes.push({
            intent: "stock_check",
            result: "clarify",
            reason: "missing_product",
            evidence_ids: []
          });
        } else {
          const { product, variant } = target;
          state.current_product_id = product.product_id;
          state.current_variant_id = variant.variant_id;
          if (variant.stock_status === "unknown") {
            answerParts.push(
              `Hiện tại mình chưa có dữ liệu tồn kho trực tiếp cho ${variant.label} (trạng thái cần kiểm tra tồn kho với shop). Bạn có thể sao chép câu hỏi để hỏi shop nhé.`
            );
            outcomes.push({
              intent: "stock_check",
              result: "unknown",
              reason: "missing_field",
              evidence_ids: [],
              variant_id: variant.variant_id,
              field: "stock_status"
            });
            knowledgeGaps.push({
              intent: "stock_check",
              variant_id: variant.variant_id,
              field: "stock_status",
              reason: "missing_field",
              source_version: snapshot.catalog_version
            });
            addContactActionsOnce(`${variant.label} hiện còn hàng không?`, product, variant);
          } else {
            const evId = registry.addCatalogFact({
              version: snapshot.catalog_version,
              variant_id: variant.variant_id,
              product_id: product.product_id,
              field: "stock_status",
              value: variant.stock_status
            });
            answerParts.push(
              `${variant.label} hiện đang ${describeStockStatus(variant.stock_status)}.`
            );
            outcomes.push({
              intent: "stock_check",
              result: "answered",
              reason: "verified",
              evidence_ids: [evId],
              variant_id: variant.variant_id
            });
          }
        }
        continue;
      }

      if (intent.kind === "recommend") {
        const parsed = parseConstraints(rawMsg);
        const candidateState = structuredClone(state);
        const mergeRes = mergeConstraintsIntoState(candidateState, parsed, llmPlan);

        if (mergeRes.contradictions.length > 0) {
          const first = mergeRes.contradictions[0]!;
          answerParts.push(first.message);
          followUp = {
            question: first.message,
            options: first.options
          };
          outcomes.push({
            intent: "recommend",
            result: "clarify",
            reason: first.kind,
            evidence_ids: []
          });
          continue;
        }

        // Apply merged non-contradictory state
        Object.assign(state, candidateState);

        const hasAnyFilter =
          state.category !== null ||
          state.budget_amount_vnd !== null ||
          state.preferred_budget_vnd !== null ||
          state.required_features.length > 0 ||
          state.preferred_features.length > 0 ||
          state.excluded_features.length > 0 ||
          state.mount_type !== null ||
          state.require_in_stock;

        if (!hasAnyFilter) {
          const q = "Bạn đang tìm đèn học hay đèn ngủ?";
          answerParts.push(q);
          followUp = {
            question: q,
            options: ["Học tập, làm việc", "Đèn ngủ"]
          };
          state.pending_question = {
            intent: "recommend",
            field: "category",
            ask_count: 1,
            product_id: null,
            variant_ids: []
          };
          outcomes.push({
            intent: "recommend",
            result: "clarify",
            reason: "missing_category",
            evidence_ids: []
          });
          continue;
        }

        const searchCategory = state.category ?? (parsed.category ?? null);
        const searchToolRes = await toolExecutor.executeSearchProducts(
          {
            category: searchCategory,
            budget_amount_vnd: state.budget_amount_vnd,
            budget_min_vnd: state.budget_min_vnd,
            budget_operator: state.budget_operator,
            preferred_budget_vnd: state.preferred_budget_vnd,
            required_features: state.required_features,
            preferred_features: state.preferred_features,
            excluded_features: state.excluded_features,
            require_in_stock: state.require_in_stock,
            mount_type: state.mount_type,
            limit: 3
          },
          ctx,
          { allowDuplicate: true }
        );

        if (!searchToolRes.ok) {
          const retryId = `a${nextActionIdx++}`;
          actions.push({
            id: retryId,
            type: "retry",
            retry_intent: "recommend"
          });
          answerParts.push("Mình tạm thời chưa tra cứu được danh sách sản phẩm.");
          outcomes.push({
            intent: "recommend",
            result: "unavailable",
            reason: "dependency_error",
            evidence_ids: [],
            retry_action_id: retryId
          });
          continue;
        }

        const searchRes = searchToolRes.data;

        if (searchRes.status === "matched") {
          const renderedRec = renderGroundedRecommendation({
            matches: searchRes.matches,
            snapshot,
            registry,
            preferredBudgetVnd: state.preferred_budget_vnd,
            hasHardBudget: state.budget_amount_vnd !== null && state.budget_operator !== null,
            requiredFeatures: state.required_features,
            rawQuestion: rawMsg
          });

          for (const cand of searchRes.matches) {
            const cardActionId = `a${nextActionIdx++}`;
            actions.push({
              id: cardActionId,
              type: "open_product",
              product_id: cand.product.product_id,
              variant_id: cand.variant.variant_id
            });
            productCards.push(
              this.toProductCard(
                cand.product,
                cand.variant,
                cardActionId,
                cand.reason,
                snapshot,
                cand.matchedFeatures
              )
            );
          }

          answerParts.push(renderedRec.text);
          outcomes.push({
            intent: "recommend",
            result: "answered",
            reason: "verified",
            evidence_ids: renderedRec.evidenceIds
          });
        } else if (searchRes.status === "unknown_only") {
          const missingFields = Array.from(
            new Set(searchRes.unknown_candidates.flatMap((c) => c.missing_fields))
          );
          const fieldLabels = missingFields.map((f) =>
            f === "timer"
              ? "tính năng hẹn giờ"
              : f === "stock_status"
                ? "tình trạng tồn kho có sẵn"
                : f === "remote"
                  ? "tính năng remote"
                  : f === "clock"
                    ? "tính năng đồng hồ"
                    : f
          );
          answerParts.push(
            `Mình chưa thể xác nhận đủ điều kiện vì hiện thiếu dữ liệu đã xác minh về ${fieldLabels.join(", ")} cho các mẫu trong tầm giá này. Mình không kết luận là không có mẫu phù hợp — bạn có thể sao chép câu hỏi để shop kiểm tra giúp nhé.`
          );
          outcomes.push({
            intent: "recommend",
            result: "unknown",
            reason: "missing_field",
            evidence_ids: [],
            field: missingFields[0]
          });
          for (const mf of missingFields) {
            knowledgeGaps.push({
              intent: "recommend",
              variant_id: searchRes.unknown_candidates[0]?.variant.variant_id ?? "",
              field: mf,
              reason: "missing_field",
              source_version: snapshot.catalog_version
            });
          }
          addContactActionsOnce(rawMsg);
        } else {
          const relaxSuggestion =
            state.budget_amount_vnd !== null
              ? "Bạn có muốn mình nới ngân sách cao hơn một chút hoặc xem các mẫu không bắt buộc đầy đủ tính năng này không?"
              : "Bạn có muốn bỏ bớt một điều kiện để mình tìm lại giúp không?";
          answerParts.push(
            `Hiện mình chưa tìm thấy mẫu nào đáp ứng đồng thời toàn bộ điều kiện bạn yêu cầu. ${relaxSuggestion}`
          );
          outcomes.push({
            intent: "recommend",
            result: "no_match",
            reason: "constraints",
            evidence_ids: []
          });
          actions.push({
            id: `a${nextActionIdx++}`,
            type: "browse_catalog"
          });
        }
      }
    }

    return this.finalizeSuccess({
      ctx,
      expectedStateVersion: conversation.state_version,
      state,
      answerParts,
      productCards,
      registry,
      followUp,
      catalogVersion: snapshot?.catalog_version ?? null,
      contactVersion:
        activeContact && actions.some((a) => a.type === "open_zalo" || a.type === "copy_number")
          ? activeContact.version
          : null,
      outcomes,
      actions,
      generalGuidanceLabel,
      knowledgeVersions: Array.from(knowledgeVersions),
      knowledgeGaps,
      redactedUserMessage: redaction.redacted
    });
  }

  private async invokeLlmWithBoundedRetry(
    fn: (attemptNo: number) => ReturnType<FptDeepSeekClient["analyze"]>,
    ctx: TurnContext
  ): Promise<Awaited<ReturnType<FptDeepSeekClient["analyze"]>>> {
    let lastRes!: Awaited<ReturnType<FptDeepSeekClient["analyze"]>>;
    const maxAttempts = Math.min(2, this.config.maxModelCallsPerTurn);

    for (let i = 1; i <= maxAttempts; i++) {
      if (ctx.usage.model_calls >= this.config.maxModelCallsPerTurn) break;
      if (i > 1) ctx.modelRetriesUsed += 1;
      lastRes = await fn(i);
      ctx.attempts.push(lastRes.attempt);

      if (lastRes.attempt.status !== "quota_denied" && lastRes.attempt.status !== "circuit_open") {
        ctx.usage.model_calls += 1;
      }

      if (lastRes.ok) {
        if (lastRes.usage.input_tokens !== null && lastRes.usage.output_tokens !== null) {
          ctx.usage.input_tokens += lastRes.usage.input_tokens;
          ctx.usage.output_tokens += lastRes.usage.output_tokens;
          ctx.usage.cost_usd += lastRes.usage.cost_usd ?? 0;
        } else {
          ctx.usage.unreconciled = true;
        }
        return lastRes;
      }

      if (!lastRes.retryable || i >= maxAttempts || ctx.remainingMs() < 600) {
        return lastRes;
      }
    }

    return lastRes;
  }

  private resolveSingleVariantOrClarify(
    targetProducts: Product[],
    targetVariants: Variant[],
    snapshot: CatalogSnapshot,
    state: ConversationState
  ):
    | { kind: "resolved"; product: Product; variant: Variant }
    | { kind: "clarify"; product: Product; variants: Variant[] }
    | { kind: "none" } {
    if (targetVariants.length === 1) {
      const v = targetVariants[0]!;
      const p = snapshot.products.find((x) => x.product_id === v.product_id);
      if (p) return { kind: "resolved", product: p, variant: v };
    }
    if (targetProducts.length === 1) {
      const p = targetProducts[0]!;
      const pVars = snapshot.variants.filter((v) => v.product_id === p.product_id);
      if (pVars.length === 1) {
        return { kind: "resolved", product: p, variant: pVars[0]! };
      }
      if (pVars.length > 1) {
        return { kind: "clarify", product: p, variants: pVars };
      }
    }
    if (targetProducts.length || targetVariants.length) return { kind: "none" };
    if (state.current_variant_id) {
      const v = snapshot.variants.find((x) => x.variant_id === state.current_variant_id);
      const p = v ? snapshot.products.find((x) => x.product_id === v.product_id) : undefined;
      if (p && v) return { kind: "resolved", product: p, variant: v };
    }
    return { kind: "none" };
  }

  private evaluateAccessoryOnVariant(
    product: Product,
    variant: Variant,
    accessoryName: string,
    snapshot: CatalogSnapshot,
    registry: EvidenceRegistry
  ): {
    outcome: TurnOutcome;
    sentence: string;
    includedState: "yes" | "no" | "unknown";
    gap?: KnowledgeGapItem;
  } {
    const accFold = foldVi(accessoryName);
    const list = variant.included_accessories;
    const hasMatch =
      Array.isArray(list) &&
      list.some((item) => {
        const f = foldVi(item);
        return f.includes(accFold) || accFold.includes(f);
      });

    if (hasMatch) {
      const evId = registry.addCatalogFact({
        version: snapshot.catalog_version,
        variant_id: variant.variant_id,
        product_id: product.product_id,
        field: "included_accessories",
        value: list
      });
      return {
        includedState: "yes",
        sentence: `${variant.label} (${product.name}) có kèm ${accessoryName} trong bộ sản phẩm.`,
        outcome: {
          intent: "accessories",
          result: "answered",
          reason: "verified",
          evidence_ids: [evId],
          variant_id: variant.variant_id
        }
      };
    }

    if (variant.accessories_complete) {
      const evId = registry.addCatalogFact({
        version: snapshot.catalog_version,
        variant_id: variant.variant_id,
        product_id: product.product_id,
        field: "included_accessories",
        value: list
      });
      const includedNote =
        list && list.length > 0 ? ` (bộ đầy đủ chỉ gồm: ${list.join(", ")})` : "";
      return {
        includedState: "no",
        sentence: `${variant.label} không kèm ${accessoryName}${includedNote}.`,
        outcome: {
          intent: "accessories",
          result: "answered",
          reason: "verified",
          evidence_ids: [evId],
          variant_id: variant.variant_id
        }
      };
    }

    const partialNote =
      list && list.length > 0 ? ` Danh sách hiện ghi nhận có ${list.join(", ")}, nhưng` : "";
    const evIds =
      list && list.length > 0
        ? [
            registry.addCatalogFact({
              version: snapshot.catalog_version,
              variant_id: variant.variant_id,
              product_id: product.product_id,
              field: "included_accessories",
              value: list
            })
          ]
        : [];

    return {
      includedState: "unknown",
      sentence: `${partialNote ? `${variant.label}:${partialNote}` : `Với ${variant.label},`} mình chưa xác nhận được bộ này có kèm ${accessoryName} hay không.`,
      outcome: {
        intent: "accessories",
        result: "unknown",
        reason: "missing_field",
        evidence_ids: evIds,
        variant_id: variant.variant_id,
        field: "included_accessories"
      },
      gap: {
        intent: "accessories",
        variant_id: variant.variant_id,
        field: "included_accessories",
        reason: "missing_field",
        source_version: snapshot.catalog_version
      }
    };
  }

  private applyPolicyOutcome(params: {
    kRes: SearchKnowledgeResult;
    topic: string;
    outcomes: TurnOutcome[];
    answerParts: string[];
    registry: EvidenceRegistry;
    knowledgeVersions: Set<string>;
    knowledgeGaps: KnowledgeGapItem[];
    addContactActionsOnce: (issueSummary: string) => void;
    rawIssue: string;
  }): void {
    const { kRes, topic } = params;
    if (kRes.status === "matched" && kRes.documents[0]) {
      const doc = kRes.documents[0];
      params.knowledgeVersions.add(doc.version);
      const clauseIds = params.registry.addKnowledgeClauses(doc);
      params.answerParts.push(renderPolicyText(doc));
      params.outcomes.push({
        intent: `policy:${topic}`,
        result: "answered",
        reason: "verified",
        evidence_ids: clauseIds
      });
      return;
    }

    if (kRes.status === "conflict") {
      params.answerParts.push(
        "Hiện có thông tin chính sách website chưa thống nhất giữa hai tài liệu. Mình chưa thể kết luận và đề nghị bạn xác nhận trực tiếp với shop."
      );
      params.outcomes.push({
        intent: `policy:${topic}`,
        result: "unknown",
        reason: "conflict",
        evidence_ids: []
      });
      params.knowledgeGaps.push({
        intent: `policy:${topic}`,
        variant_id: "",
        field: topic,
        reason: "conflict",
        source_version: ""
      });
      params.addContactActionsOnce(params.rawIssue);
      return;
    }

    if (kRes.status === "wrong_channel") {
      params.answerParts.push(
        "Mình chưa xác minh được chính sách áp dụng riêng cho đơn mua trên website (không dùng điều khoản của sàn Shopee/TMĐT). Bạn có thể sao chép câu hỏi để xác nhận với shop."
      );
      params.outcomes.push({
        intent: `policy:${topic}`,
        result: "unknown",
        reason: "wrong_channel",
        evidence_ids: []
      });
      params.knowledgeGaps.push({
        intent: `policy:${topic}`,
        variant_id: "",
        field: topic,
        reason: "wrong_channel",
        source_version: ""
      });
      params.addContactActionsOnce(params.rawIssue);
      return;
    }

    if (kRes.status === "expired") {
      params.answerParts.push(
        "Tài liệu chính sách website trước đây đã hết hiệu lực nên mình chưa thể dùng để xác nhận. Bạn có thể hỏi trực tiếp shop để cập nhật quy định hiện hành nhé."
      );
      params.outcomes.push({
        intent: `policy:${topic}`,
        result: "unknown",
        reason: "expired",
        evidence_ids: []
      });
      params.knowledgeGaps.push({
        intent: `policy:${topic}`,
        variant_id: "",
        field: topic,
        reason: "expired",
        source_version: ""
      });
      params.addContactActionsOnce(params.rawIssue);
      return;
    }

    params.answerParts.push(
      "Mình chưa có tài liệu chính sách website đã được shop phê duyệt cho chủ đề này. Bạn có thể sao chép câu hỏi để shop xác nhận trực tiếp nhé."
    );
    params.outcomes.push({
      intent: `policy:${topic}`,
      result: "unknown",
      reason: "missing_policy",
      evidence_ids: []
    });
    params.knowledgeGaps.push({
      intent: `policy:${topic}`,
      variant_id: "",
      field: topic,
      reason: "missing_policy",
      source_version: ""
    });
    params.addContactActionsOnce(params.rawIssue);
  }

  private toProductCard(
    product: Product,
    variant: Variant,
    actionId: string,
    reason: string,
    snapshot: CatalogSnapshot,
    matchedFeatures: string[] = []
  ): ProductCard {
    const features = [...matchedFeatures];
    if (variant.verified_features.remote === true && !features.includes("remote")) {
      features.push("remote");
    }
    if (variant.verified_features.clock === true && !features.includes("clock")) {
      features.push("clock");
    }
    return {
      product_id: product.product_id,
      variant_id: variant.variant_id,
      action_id: actionId,
      name: product.name,
      variant_label: variant.label,
      price_vnd: variant.price_vnd,
      stock_status: variant.stock_status,
      image_url: product.image_url,
      product_url: product.product_url,
      matched_features: features,
      reason,
      source_updated_at: snapshot.source_updated_at
    };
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

    params.state.recent_turns = this.config.maxContextTurns === 0 ? [] : [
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
      actions: params.actions.filter((action) =>
        action.type !== "open_product" || displayed.some((card) => card.action_id === action.id)
      ),
      ...(params.generalGuidanceLabel ? { general_guidance_label: params.generalGuidanceLabel } : {})
    };

    const commit = await this.repo.completeTurn({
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
