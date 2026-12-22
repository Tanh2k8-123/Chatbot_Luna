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
import {
  CatalogService,
  describeStockStatus,
  formatVnd,
  getProductDetails,
  searchProducts
} from "./catalog.js";
import { ContactService, type ActiveContact } from "./contact.js";
import { KnowledgeService } from "./knowledge.js";
import {
  detectIntents,
  detectOrdinalReference,
  foldVi,
  parseConstraints,
  resolveCatalogTargets,
  type DetectedIntent
} from "./nlu.js";
import type {
  ApiErrorBody,
  CatalogSnapshot,
  ChatRequestBody,
  ChatResponseBody,
  ChatStatus,
  Citation,
  ConversationState,
  FollowUp,
  KnowledgeDocument,
  Product,
  ProductCard,
  TurnAction,
  TurnOutcome,
  Variant
} from "./types.js";

export const PROMPT_VERSION = "luna-v3-mvp-1.0";

export interface EngineRuntimeOverrides {
  now?: Date;
  catalogState?: "fresh" | "timeout_no_valid_cache";
  knowledgeState?: "fresh" | "timeout_no_valid_cache";
  modelState?: "available" | "unavailable";
  forceLlmAnalyze?: boolean;
}

export interface ChatEngineResult {
  httpStatus: number;
  body: ChatResponseBody | ApiErrorBody;
  route: string;
  modelCalls: number;
  attempts: LlmAttemptRecord[];
  usage: LlmUsageSummary;
  replayed?: boolean;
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

function isClarificationCategoryReply(rawText: string): "study_lamp" | "night_lamp" | "accessory" | null {
  const t = foldVi(rawText);
  if (/^(?:den hoc|hoc tap|lam viec|hoc tap, lam viec)$/.test(t)) return "study_lamp";
  if (/^(?:den ngu|ngu)$/.test(t)) return "night_lamp";
  if (/^(?:phu kien)$/.test(t)) return "accessory";
  return null;
}

function renderPolicyText(doc: KnowledgeDocument): string {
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
          `Giao hàng toàn quốc, phí ${formatVnd(v.fee_vnd)}${freeFrom ? `,${freeFrom}` : ""}.`
        );
      } else if (clause.clause_id === "payment" && Array.isArray(v.methods)) {
        parts.push(
          `Hỗ trợ thanh toán COD hoặc chuyển khoản ngân hàng (${String(v.bank_details ?? "shop gửi thông tin khi xác nhận")}).`
        );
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
  }): Promise<ChatEngineResult> {
    const startMs = performance.now();
    const now = params.overrides?.now ?? new Date();
    const deadlineMs =
      (this.config.turnDeadlineSeconds - this.config.turnFinalizeReserveSeconds) * 1000;
    const remainingMs = () =>
      Math.max(0, Math.floor(deadlineMs - (performance.now() - startMs)));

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

    const preservedIds = this.catalogService.getKnownProductIds();
    const redaction = redactPii(params.body.message, preservedIds);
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

    // Now outside DB transaction: execute business logic + tools + optional bounded LLM calls
    const { turnId, attemptId, conversation } = claim;
    const state: ConversationState = structuredClone(conversation.state);
    const attempts: LlmAttemptRecord[] = [];
    const usage = emptyUsage();
    let route = "direct";
    let toolCallsUsed = 0;

    const activeContact: ActiveContact | null = this.contactService.getActiveContact(now);
    const citations: Citation[] = [];
    const outcomes: TurnOutcome[] = [];
    const actions: TurnAction[] = [];
    const productCards: ProductCard[] = [];
    const knowledgeVersions = new Set<string>();
    const knowledgeGaps: Array<{
      intent: string;
      variant_id: string;
      field: string;
      reason: string;
      source_version: string;
    }> = [];
    const answerParts: string[] = [];
    let followUp: FollowUp | null = null;
    let generalGuidanceLabel: string | null = null;
    let nextEvidenceIdx = 1;
    let nextActionIdx = 1;

    const addCitation = (c: Omit<Citation, "id">): string => {
      const existing = citations.find(
        (x) =>
          x.kind === c.kind &&
          x.version === c.version &&
          x.variant_id === c.variant_id &&
          x.field === c.field &&
          x.document_id === c.document_id &&
          x.clause_id === c.clause_id
      );
      if (existing) return existing.id;
      const id = `e${nextEvidenceIdx++}`;
      citations.push({ id, ...c });
      return id;
    };

    const addContactActionsOnce = (issueSummary: string, product?: Product, variant?: Variant) => {
      const summaryText = this.contactService.buildNeutralQuestionSummary({
        productName: product?.name ?? null,
        variantLabel: variant?.label ?? null,
        issueText: issueSummary,
        preservedCatalogIds: preservedIds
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
      await this.repo
        .failTurn({
          turnId,
          attemptId,
          httpStatus,
          attempts,
          usage: usage as unknown as Record<string, unknown>,
          route,
          now
        })
        .catch(() => undefined);
      return {
        httpStatus,
        body: buildError(params.requestId, code, message, retryable, retryAfterSeconds),
        route,
        modelCalls: usage.model_calls,
        attempts,
        usage
      };
    };

    // Helper: lazy catalog fetch (respects freshness.json & TOOL_TIMEOUT_MS, max 1 fetch per turn)
    let cachedSnapResult:
      | { ok: true; snapshot: CatalogSnapshot }
      | { ok: false; code: "CATALOG_UNAVAILABLE" | "TURN_TIMEOUT" }
      | null = null;

    const loadCatalog = async (): Promise<
      | { ok: true; snapshot: CatalogSnapshot }
      | { ok: false; code: "CATALOG_UNAVAILABLE" | "TURN_TIMEOUT" }
    > => {
      if (cachedSnapResult) return cachedSnapResult;
      if (params.overrides?.catalogState === "timeout_no_valid_cache") {
        cachedSnapResult = { ok: false, code: "CATALOG_UNAVAILABLE" };
        return cachedSnapResult;
      }
      if (toolCallsUsed >= this.config.maxToolCallsPerTurn) {
        cachedSnapResult = { ok: false, code: "CATALOG_UNAVAILABLE" };
        return cachedSnapResult;
      }
      toolCallsUsed++;
      const res = await this.catalogService.getSnapshot({
        timeoutMs: Math.min(this.config.toolTimeoutMs, Math.max(250, remainingMs())),
        now,
        requireFreshPrice: true
      });
      if (!res.ok) {
        cachedSnapResult = { ok: false, code: "CATALOG_UNAVAILABLE" };
        return cachedSnapResult;
      }
      for (const p of res.snapshot.products) preservedIds.add(p.product_id);
      cachedSnapResult = { ok: true, snapshot: res.snapshot };
      return cachedSnapResult;
    };

    // Handle explicit retry_of (for retrying a single failed/unavailable intent in a prior partial turn)
    if (params.body.retry_of) {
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
        const topic = String(retryAction.retry_payload?.topic ?? "returns");
        const channel = String(retryAction.retry_payload?.channel ?? "web") as
          | "web"
          | "shopee"
          | "marketplace"
          | "unspecified";
        if (params.overrides?.knowledgeState === "timeout_no_valid_cache") {
          return failAndReturn(
            503,
            "KNOWLEDGE_UNAVAILABLE",
            "Mình tạm thời chưa kiểm tra được tài liệu chính sách. Bạn thử lại sau nhé.",
            true
          );
        }
        const kRes = this.knowledgeService.search({
          kind: "policy",
          topic,
          channel: channel === "unspecified" ? "web" : channel,
          now
        });
        this.applyPolicyOutcome({
          kRes,
          topic,
          channel,
          outcomes,
          answerParts,
          addCitation,
          knowledgeVersions,
          knowledgeGaps,
          addContactActionsOnce,
          rawIssue: params.body.message
        });
      }
      return this.finalizeSuccess({
        conversationId: conversation.id,
        turnId,
        attemptId,
        expectedStateVersion: conversation.state_version,
        state,
        requestId: params.requestId,
        answerParts,
        productCards,
        citations,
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
        attempts,
        usage,
        route: "retry_intent",
        knowledgeGaps,
        now,
        redactedUserMessage: redaction.redacted
      });
    }

    // Step A: Fast zero-LLM checks BEFORE loading catalog or calling FPT!
    const rawMsg = params.body.message.trim();
    const initialIntents = detectIntents(rawMsg, false);

    // Priority 1: Safety hazard -> ALWAYS stop sales pitch immediately, 0 LLM calls!
    if (initialIntents.some((i) => i.kind === "safety_hazard")) {
      const safetyDocs =
        params.overrides?.knowledgeState === "timeout_no_valid_cache"
          ? { status: "not_found" as const, documents: [] }
          : this.knowledgeService.search({
              kind: "safety_notice",
              topic: "safety_notice",
              channel: "web",
              now
            });

      if (safetyDocs.status === "matched" && safetyDocs.documents[0]) {
        const doc = safetyDocs.documents[0];
        knowledgeVersions.add(doc.version);
        const evId = addCitation({
          kind: "safety_notice",
          version: doc.version,
          document_id: doc.document_id,
          clause_id: doc.clauses[0]?.clause_id ?? doc.document_id,
          title: doc.title,
          source_url: doc.source_url
        });
        answerParts.push(renderPolicyText(doc));
        outcomes.push({
          intent: "safety_hazard",
          result: "answered",
          reason: "approved_safety_notice",
          evidence_ids: [evId]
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
      addContactActionsOnce("Sản phẩm có dấu hiệu mất an toàn điện/nóng bất thường, cần hỗ trợ kiểm tra sự cố.");
      return this.finalizeSuccess({
        conversationId: conversation.id,
        turnId,
        attemptId,
        expectedStateVersion: conversation.state_version,
        state,
        requestId: params.requestId,
        answerParts,
        productCards: [],
        citations,
        followUp: null,
        catalogVersion: null,
        contactVersion: activeContact ? activeContact.version : null,
        outcomes,
        actions,
        generalGuidanceLabel: null,
        knowledgeVersions: Array.from(knowledgeVersions),
        attempts,
        usage,
        route: "direct_safety",
        knowledgeGaps: [],
        now,
        redactedUserMessage: redaction.redacted
      });
    }

    // Priority 2: Pure explicit human contact request -> 0 LLM calls, works even if FPT/catalog down!
    if (
      initialIntents.length === 1 &&
      initialIntents[0]?.kind === "human_contact"
    ) {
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
        conversationId: conversation.id,
        turnId,
        attemptId,
        expectedStateVersion: conversation.state_version,
        state,
        requestId: params.requestId,
        answerParts,
        productCards: [],
        citations,
        followUp: null,
        catalogVersion: null,
        contactVersion: activeContact ? activeContact.version : null,
        outcomes,
        actions,
        generalGuidanceLabel: null,
        knowledgeVersions: [],
        attempts,
        usage,
        route: "direct_contact",
        knowledgeGaps: [],
        now,
        redactedUserMessage: redaction.redacted
      });
    }

    // Priority 3: Pure greeting or pure out-of-scope -> 0 LLM calls, 0 tool calls!
    if (initialIntents.length === 1 && initialIntents[0]?.kind === "greeting") {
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
        conversationId: conversation.id,
        turnId,
        attemptId,
        expectedStateVersion: conversation.state_version,
        state,
        requestId: params.requestId,
        answerParts,
        productCards: [],
        citations,
        followUp,
        catalogVersion: null,
        contactVersion: null,
        outcomes,
        actions,
        generalGuidanceLabel: null,
        knowledgeVersions: [],
        attempts,
        usage,
        route: "direct_greeting",
        knowledgeGaps: [],
        now,
        redactedUserMessage: redaction.redacted
      });
    }

    if (initialIntents.length === 1 && initialIntents[0]?.kind === "out_of_scope") {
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
        conversationId: conversation.id,
        turnId,
        attemptId,
        expectedStateVersion: conversation.state_version,
        state,
        requestId: params.requestId,
        answerParts,
        productCards: [],
        citations,
        followUp: null,
        catalogVersion: null,
        contactVersion: null,
        outcomes,
        actions,
        generalGuidanceLabel: null,
        knowledgeVersions: [],
        attempts,
        usage,
        route: "direct_out_of_scope",
        knowledgeGaps: [],
        now,
        redactedUserMessage: redaction.redacted
      });
    }

    // Priority 4: Pure Zalo follow-up ("Shop nhận tin chưa?") -> 0 LLM calls!
    if (initialIntents.length === 1 && initialIntents[0]?.kind === "zalo_followup") {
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
        conversationId: conversation.id,
        turnId,
        attemptId,
        expectedStateVersion: conversation.state_version,
        state,
        requestId: params.requestId,
        answerParts,
        productCards: [],
        citations,
        followUp: null,
        catalogVersion: null,
        contactVersion: null,
        outcomes,
        actions,
        generalGuidanceLabel: null,
        knowledgeVersions: [],
        attempts,
        usage,
        route: "direct_zalo_followup",
        knowledgeGaps: [],
        now,
        redactedUserMessage: redaction.redacted
      });
    }

    // Priority 5: Pure order check / modification (e.g. "Kiểm tra giúp mình đơn #123")
    if (initialIntents.length === 1 && initialIntents[0]?.kind === "order_issue") {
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
        conversationId: conversation.id,
        turnId,
        attemptId,
        expectedStateVersion: conversation.state_version,
        state,
        requestId: params.requestId,
        answerParts,
        productCards: [],
        citations,
        followUp: null,
        catalogVersion: null,
        contactVersion: activeContact ? activeContact.version : null,
        outcomes,
        actions,
        generalGuidanceLabel: null,
        knowledgeVersions: [],
        attempts,
        usage,
        route: "direct_order_issue",
        knowledgeGaps: [],
        now,
        redactedUserMessage: redaction.redacted
      });
    }

    // Priority 6: Pure delivery ETA or pure health guarantee -> 0 catalog calls needed
    if (initialIntents.length === 1 && initialIntents[0]?.kind === "delivery_eta") {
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
      addContactActionsOnce("Nhờ shop kiểm tra giúp thời gian giao hàng dự kiến đến khu vực của mình.");
      return this.finalizeSuccess({
        conversationId: conversation.id,
        turnId,
        attemptId,
        expectedStateVersion: conversation.state_version,
        state,
        requestId: params.requestId,
        answerParts,
        productCards: [],
        citations,
        followUp: null,
        catalogVersion: null,
        contactVersion: activeContact ? activeContact.version : null,
        outcomes,
        actions,
        generalGuidanceLabel: null,
        knowledgeVersions: [],
        attempts,
        usage,
        route: "direct_eta",
        knowledgeGaps,
        now,
        redactedUserMessage: redaction.redacted
      });
    }

    if (
      initialIntents.length === 1 &&
      initialIntents[0]?.kind === "medical_or_safety_guarantee"
    ) {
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
        conversationId: conversation.id,
        turnId,
        attemptId,
        expectedStateVersion: conversation.state_version,
        state,
        requestId: params.requestId,
        answerParts,
        productCards: [],
        citations,
        followUp: null,
        catalogVersion: null,
        contactVersion: null,
        outcomes,
        actions,
        generalGuidanceLabel: null,
        knowledgeVersions: [],
        attempts,
        usage,
        route: "direct_sensitive",
        knowledgeGaps: [],
        now,
        redactedUserMessage: redaction.redacted
      });
    }

    // Priority 7: Missing-item / defect complaint ("mở hộp không thấy remote, gửi bù")
    if (
      initialIntents.some((i) => i.kind === "complaint") &&
      !initialIntents.some((i) => i.kind === "recommend")
    ) {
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
        conversationId: conversation.id,
        turnId,
        attemptId,
        expectedStateVersion: conversation.state_version,
        state,
        requestId: params.requestId,
        answerParts,
        productCards: [],
        citations,
        followUp: null,
        catalogVersion: null,
        contactVersion: activeContact ? activeContact.version : null,
        outcomes,
        actions,
        generalGuidanceLabel: null,
        knowledgeVersions: [],
        attempts,
        usage,
        route: "direct_complaint",
        knowledgeGaps: [],
        now,
        redactedUserMessage: redaction.redacted
      });
    }

    // Load catalog now for catalog-aware target resolution & product intents
    const needsCatalogGuess =
      !initialIntents.every((i) => i.kind === "policy") || initialIntents.length === 0;
    let snapshot: CatalogSnapshot | null = null;
    let catalogFailedCode: "CATALOG_UNAVAILABLE" | "TURN_TIMEOUT" | null = null;

    if (needsCatalogGuess) {
      const catRes = await loadCatalog();
      if (catRes.ok) {
        snapshot = catRes.snapshot;
      } else {
        catalogFailedCode = catRes.code;
      }
    }

    // Resolve targets (including last_list_turn_id ordinal reference like "mẫu thứ hai"!)
    let targetProducts: Product[] = [];
    let targetVariants: Variant[] = [];

    const ordinal = detectOrdinalReference(rawMsg);
    if (ordinal !== null && snapshot) {
      const listTurnId = params.body.last_list_turn_id ?? state.last_list_turn_id;
      let orderedIds: string[] = [];
      if (listTurnId) {
        const listTurn = await this.repo.getTurnForConversation(conversation.id, listTurnId);
        if (listTurn && Array.isArray(listTurn.recommended_variant_ids)) {
          orderedIds = listTurn.recommended_variant_ids;
        }
      }
      if (orderedIds.length === 0 && !params.body.last_list_turn_id) {
        orderedIds = state.last_recommended_variant_ids;
      }
      const refVariantId = orderedIds[ordinal];
      if (refVariantId) {
        const details = getProductDetails(snapshot, { variant_ids: [refVariantId] });
        if (details.items[0]) {
          targetProducts = [details.items[0].product];
          targetVariants = [details.items[0].variant];
        }
      }
    }

    if (targetVariants.length === 0 && snapshot) {
      const resolved = resolveCatalogTargets(rawMsg, snapshot, params.body.page_context);
      targetProducts = resolved.products;
      targetVariants = resolved.variants;
    }

    // Re-run intent detection with catalog target awareness
    let intents: DetectedIntent[] = detectIntents(
      rawMsg,
      targetProducts.length > 0 || targetVariants.length > 0
    );

    // Handle pending_question reply (e.g., OD-06 "Loại có điều khiển ấy", OD-07 "Mình không biết bản nào")
    if (state.pending_question && snapshot) {
      const pq = state.pending_question;
      const catReply = pq.field === "category" ? isClarificationCategoryReply(rawMsg) : null;
      if (catReply) {
        state.category = catReply;
        state.pending_question = null;
        intents = [{ kind: "recommend", position: 0 }];
      } else if (pq.field === "variant" && pq.product_id) {
        const p = snapshot.products.find((x) => x.product_id === pq.product_id);
        const pVariants = snapshot.variants.filter((v) => v.product_id === pq.product_id);

        if (isDontKnowReply(rawMsg)) {
          // NEVER re-ask same field! Answer per variant (OD-07)
          state.pending_question = null;
          if (p && pq.intent === "accessories") {
            const accName = pq.topic ?? "củ sạc";
            const parts: string[] = [];
            for (const v of pVariants) {
              const ev = this.evaluateAccessoryOnVariant(p, v, accName, snapshot, addCitation);
              outcomes.push(ev.outcome);
              parts.push(ev.sentence);
              if (ev.gap) knowledgeGaps.push(ev.gap);
            }
            answerParts.push(parts.join(" "));
            if (outcomes.some((o) => o.result === "unknown")) {
              addContactActionsOnce(`${p.name} có kèm ${accName} không?`, p);
            }
            return this.finalizeSuccess({
              conversationId: conversation.id,
              turnId,
              attemptId,
              expectedStateVersion: conversation.state_version,
              state,
              requestId: params.requestId,
              answerParts,
              productCards: [],
              citations,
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
              attempts,
              usage,
              route: "direct_pending_dont_know",
              knowledgeGaps,
              now,
              redactedUserMessage: redaction.redacted
            });
          } else if (p && pq.intent === "price") {
            const parts: string[] = [];
            for (const v of pVariants) {
              if (v.price_vnd !== null) {
                const evId = addCitation({
                  kind: "catalog",
                  version: snapshot.catalog_version,
                  variant_id: v.variant_id,
                  field: "price_vnd"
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
              conversationId: conversation.id,
              turnId,
              attemptId,
              expectedStateVersion: conversation.state_version,
              state,
              requestId: params.requestId,
              answerParts,
              productCards: [],
              citations,
              followUp: null,
              catalogVersion: snapshot.catalog_version,
              contactVersion: null,
              outcomes,
              actions,
              generalGuidanceLabel: null,
              knowledgeVersions: [],
              attempts,
              usage,
              route: "direct_pending_dont_know",
              knowledgeGaps: [],
              now,
              redactedUserMessage: redaction.redacted
            });
          }
        } else {
          // Try resolving customer's short answer against pending product's variants (OD-06)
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
            // Customer switched topic -> drop stale pending question!
            state.pending_question = null;
          }
        }
      } else if (intents.length > 0) {
        state.pending_question = null;
      }
    }

    // Decide whether LLM analysis is needed (0 calls for clear direct intents, 1 call for ambiguous/free-form when LLM enabled)
    const shouldUseLlmAnalyze =
      params.overrides?.modelState !== "unavailable" &&
      this.config.llmEnabled &&
      this.config.maxModelCallsPerTurn > 0 &&
      (params.overrides?.forceLlmAnalyze === true ||
        intents.length === 0 ||
        (intents.some((i) => i.kind === "compare") && this.config.llmSynthesisEnabled));

    let llmPlan: LlmAnalysisPlan | null = null;
    if (shouldUseLlmAnalyze) {
      route = "llm_analyze";
      const minimalState = {
        category: state.category,
        budget_amount_vnd: state.budget_amount_vnd,
        budget_operator: state.budget_operator,
        required_features: state.required_features,
        preferred_features: state.preferred_features,
        excluded_features: state.excluded_features,
        require_in_stock: state.require_in_stock,
        current_product_id: state.current_product_id,
        current_variant_id: state.current_variant_id
      };

      const callRes = await this.invokeLlmWithBoundedRetry(
        async (attemptNo) =>
          this.llmClient.analyze({
            redactedMessage: redaction.redacted,
            minimalState,
            recentTurns: state.recent_turns,
            remainingMs: remainingMs(),
            attemptNumber: attemptNo,
            preservedCatalogIds: preservedIds
          }),
        attempts,
        usage,
        remainingMs
      );

      if (callRes.ok) {
        llmPlan = callRes.data;
      } else if (intents.length === 0) {
        // Free-form query required AI and AI failed -> controlled error (V3-12, V3-13)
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
      // If deterministic parser already understood clear intents, continue safely using verified code path!
    }

    // Apply validated LLM plan changes safely (never overwriting explicit constraints with unverified values)
    if (llmPlan && intents.length === 0) {
      for (const intentName of llmPlan.intents) {
        if (intentName === "recommend") intents.push({ kind: "recommend", position: intents.length });
        else if (intentName === "price") intents.push({ kind: "price", position: intents.length });
        else if (intentName === "compare") intents.push({ kind: "compare", position: intents.length });
        else if (intentName === "policy")
          intents.push({ kind: "policy", topic: llmPlan.topic ?? "returns", position: intents.length });
        else if (intentName === "general_guidance")
          intents.push({ kind: "general_guidance", position: intents.length });
        else if (intentName === "out_of_scope")
          intents.push({ kind: "out_of_scope", position: intents.length });
        else if (intentName === "human_contact")
          intents.push({ kind: "human_contact", position: intents.length });
      }
      if (snapshot && targetVariants.length === 0 && llmPlan.target_variant_ids.length > 0) {
        const verified = getProductDetails(snapshot, { variant_ids: llmPlan.target_variant_ids });
        targetVariants = verified.items.map((x) => x.variant);
        targetProducts = verified.items.map((x) => x.product);
      }
    }

    // If still no intents detected, check if message is a short filter/budget follow-up or generic shopping intent
    if (intents.length === 0) {
      const c = parseConstraints(rawMsg);
      if (
        c.category ||
        c.budget.budget_amount_vnd !== null ||
        c.budget.preferred_budget_vnd !== null ||
        c.required_features.length > 0 ||
        c.excluded_features.length > 0 ||
        c.require_in_stock !== null
      ) {
        intents.push({ kind: "recommend", position: 0 });
      } else if (/\b(?:mua|den|tu van|chon)\b/.test(foldVi(rawMsg))) {
        intents.push({ kind: "recommend", position: 0 });
      } else {
        intents.push({ kind: "out_of_scope", position: 0 });
      }
    }

    // If catalog failed and ALL intents require catalog -> fail closed with 503 CATALOG_UNAVAILABLE (OD-20)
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
      return failAndReturn(
        503,
        "CATALOG_UNAVAILABLE",
        "Mình tạm thời chưa kiểm tra được dữ liệu sản phẩm và giá hiện hành. Bạn vui lòng thử lại sau ít phút hoặc mở trực tiếp danh mục trên web.",
        true
      );
    }

    // Execute each intent in order
    const recommendedVariantIds: string[] = [];
    const synthesisEvidence: Array<{ evidence_id: string; summary: string }> = [];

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
          generalGuidanceLabel = "Gợi ý chung";
          const foldedQ = foldVi(rawMsg);
          const defaultTip = /(?:chat|vuong|nho|gon|ky tuc|ktx|hep|tiet kiem)/.test(foldedQ)
            ? "Với góc học nhỏ gọn, bạn có thể ưu tiên kiểu đèn kẹp bàn hoặc gắn tường/nam châm để đỡ chiếm mặt bàn, và chỉnh hướng ánh sáng tập trung vào khu vực sách vở."
            : /(?:mau|phoi|trang|den|tham my|decor)/.test(foldedQ)
              ? "Bàn màu trắng thường dễ phối với đèn màu trắng để đồng bộ tối giản, hoặc màu đen/xám để tạo điểm nhấn tương phản nhẹ nhàng."
              : "Bạn có thể chọn kiểu dáng gọn nhẹ phù hợp không gian bàn, ưu tiên ánh sáng dịu và đặt đèn lệch phía không thuận tay để hạn chế đổ bóng khi viết.";
          const cleanedLlmTip = llmPlan?.general_tip?.trim();
          const tip =
            cleanedLlmTip && !/\d+\s*(?:k|đ|vnd|lumen|mah|cm)\b/i.test(cleanedLlmTip)
              ? cleanedLlmTip.slice(0, 260)
              : defaultTip;
          answerParts.push(tip.startsWith("Gợi ý chung") ? tip : `Gợi ý chung — ${tip}`);
          outcomes.push({
            intent: "general_guidance",
            result: "answered",
            reason: "general_guidance",
            evidence_ids: [],
            label: "Gợi ý chung"
          });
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
        const topic = intent.topic ?? "returns";
        const channel = intent.policyChannelMentioned ?? "web";
        if (params.overrides?.knowledgeState === "timeout_no_valid_cache") {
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
        const kRes = this.knowledgeService.search({
          kind: "policy",
          topic,
          channel: "web",
          product_id: targetProducts[0]?.product_id ?? state.current_product_id,
          variant_id: targetVariants[0]?.variant_id ?? state.current_variant_id,
          now
        });
        this.applyPolicyOutcome({
          kRes,
          topic,
          channel: "web",
          outcomes,
          answerParts,
          addCitation,
          knowledgeVersions,
          knowledgeGaps,
          addContactActionsOnce,
          rawIssue: rawMsg
        });
        continue;
      }

      if (intent.kind === "usage_guide") {
        if (params.overrides?.knowledgeState === "timeout_no_valid_cache") {
          const retryId = `a${nextActionIdx++}`;
          actions.push({
            id: retryId,
            type: "retry",
            retry_intent: "usage_guide",
            retry_payload: {
              product_id: targetProducts[0]?.product_id ?? state.current_product_id,
              variant_id: targetVariants[0]?.variant_id ?? state.current_variant_id
            }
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
        const pid = targetProducts[0]?.product_id ?? state.current_product_id;
        const vid = targetVariants[0]?.variant_id ?? state.current_variant_id;
        const gRes = this.knowledgeService.search({
          kind: "usage_guide",
          topic: "usage_guide",
          channel: "web",
          product_id: pid,
          variant_id: vid,
          now
        });
        if (gRes.status === "matched" && gRes.documents[0]) {
          const doc = gRes.documents[0];
          knowledgeVersions.add(doc.version);
          const evId = addCitation({
            kind: "usage_guide",
            version: doc.version,
            document_id: doc.document_id,
            clause_id: doc.clauses[0]?.clause_id ?? doc.document_id,
            title: doc.title,
            source_url: doc.source_url
          });
          answerParts.push(renderPolicyText(doc));
          outcomes.push({
            intent: "usage_guide",
            result: "answered",
            reason: "verified",
            evidence_ids: [evId]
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
        let pair = targetVariants.slice(0, 2);
        if (pair.length < 2 && targetProducts.length === 1) {
          const allV = snapshot.variants.filter(
            (v) => v.product_id === targetProducts[0]!.product_id
          );
          if (allV.length === 2) pair = allV;
        }
        if (pair.length === 2 && pair[0]!.price_vnd !== null && pair[1]!.price_vnd !== null) {
          const [v1, v2] = [pair[0]!, pair[1]!];
          const diff = Math.abs(v1.price_vnd! - v2.price_vnd!);
          const e1 = addCitation({
            kind: "catalog",
            version: snapshot.catalog_version,
            variant_id: v1.variant_id,
            field: "price_vnd"
          });
          const e2 = addCitation({
            kind: "catalog",
            version: snapshot.catalog_version,
            variant_id: v2.variant_id,
            field: "price_vnd"
          });
          answerParts.push(
            `${v1.label} giá ${formatVnd(v1.price_vnd!)} và ${v2.label} giá ${formatVnd(v2.price_vnd!)}, chênh lệch ${formatVnd(diff)}.`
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
        if (targetVariants.length >= 2) {
          items = targetVariants.slice(0, 3).map((v) => ({
            product: snapshot!.products.find((p) => p.product_id === v.product_id)!,
            variant: v
          }));
        } else if (targetProducts.length === 1) {
          const p = targetProducts[0]!;
          items = snapshot.variants
            .filter((v) => v.product_id === p.product_id)
            .slice(0, 3)
            .map((v) => ({ product: p, variant: v }));
        } else if (targetProducts.length >= 2) {
          items = targetProducts.slice(0, 2).map((p) => {
            const v = snapshot!.variants.find((x) => x.product_id === p.product_id)!;
            return { product: p, variant: v };
          });
        }
        if (items.length >= 2) {
          const evIds: string[] = [];
          const lines: string[] = [];
          for (const { product, variant } of items) {
            const ePrice = addCitation({
              kind: "catalog",
              version: snapshot.catalog_version,
              variant_id: variant.variant_id,
              field: "price_vnd"
            });
            evIds.push(ePrice);
            const remoteText =
              variant.verified_features.remote === true
                ? "có remote"
                : variant.verified_features.remote === false
                  ? "không có remote"
                  : "chưa rõ remote";
            const accText = variant.accessories_complete
              ? `phụ kiện gồm ${(variant.included_accessories ?? []).join(", ") || "không có"} (đầy đủ)`
              : variant.included_accessories?.length
                ? `đã ghi nhận ${variant.included_accessories.join(", ")}, chưa xác nhận đầy đủ các phụ kiện khác (như củ sạc)`
                : "chưa xác nhận danh sách phụ kiện";
            const line = `${variant.label} (${product.name}): giá ${variant.price_vnd !== null ? formatVnd(variant.price_vnd) : "chưa xác nhận"}, ${remoteText}, ${accText}.`;
            lines.push(line);
            synthesisEvidence.push({ evidence_id: ePrice, summary: line });
            const cardActionId = `a${nextActionIdx++}`;
            actions.push({
              id: cardActionId,
              type: "open_product",
              product_id: product.product_id,
              variant_id: variant.variant_id
            });
            productCards.push(this.toProductCard(product, variant, cardActionId, line, snapshot));
            recommendedVariantIds.push(variant.variant_id);
          }

          // Optional 2nd call synthesis ONLY when enabled, budget & deadline remain (V3-14!)
          let finalCompareText = lines.join(" ");
          if (
            this.config.llmEnabled &&
            this.config.llmSynthesisEnabled &&
            usage.model_calls < this.config.maxModelCallsPerTurn &&
            remainingMs() > 600 &&
            params.overrides?.modelState !== "unavailable"
          ) {
            const synRes = await this.llmClient.synthesize({
              redactedMessage: redaction.redacted,
              verifiedEvidence: synthesisEvidence,
              remainingMs: remainingMs(),
              attemptNumber: usage.model_calls + 1,
              preservedCatalogIds: preservedIds
            });
            attempts.push(synRes.attempt);
            if (synRes.attempt.status !== "quota_denied" && synRes.attempt.status !== "circuit_open") {
              usage.model_calls += 1;
            }
            if (synRes.ok) {
              if (synRes.usage.input_tokens !== null && synRes.usage.output_tokens !== null) {
                usage.input_tokens += synRes.usage.input_tokens;
                usage.output_tokens += synRes.usage.output_tokens;
                usage.cost_usd += synRes.usage.cost_usd ?? 0;
              } else {
                usage.unreconciled = true;
              }
              // Keep deterministic verified facts alongside concise synthesis
              finalCompareText = `${synRes.data.summary} Chi tiết đã xác minh: ${lines.join(" ")}`;
              route = "llm_analyze_and_synthesize";
            }
            // On synthesis error/timeout, gracefully fall back to deterministic verified lines (V3-14)!
          }

          answerParts.push(finalCompareText);
          outcomes.push({
            intent: "compare",
            result: "answered",
            reason: "verified",
            evidence_ids: evIds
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
            const evId = addCitation({
              kind: "catalog",
              version: snapshot.catalog_version,
              variant_id: variant.variant_id,
              field: "price_vnd"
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
            recommendedVariantIds.push(variant.variant_id);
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
        const target = this.resolveSingleVariantOrClarify(
          targetProducts,
          targetVariants,
          snapshot,
          state
        );
        if (target.kind === "clarify") {
          // Check if all variants share the same verified answer first (v3 §8.6!)
          const perVariant = target.variants.map((v) =>
            this.evaluateAccessoryOnVariant(target.product, v, accName, snapshot!, addCitation)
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
          const ev = this.evaluateAccessoryOnVariant(
            product,
            variant,
            accName,
            snapshot,
            addCitation
          );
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
            const evId = addCitation({
              kind: "catalog",
              version: snapshot.catalog_version,
              variant_id: variant.variant_id,
              field: `verified_features.${featureKey}`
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
          const evId = addCitation({
            kind: "catalog",
            version: snapshot.catalog_version,
            variant_id: variant.variant_id,
            field: "dimensions.length_cm"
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
          const evId = addCitation({
            kind: "catalog",
            version: snapshot.catalog_version,
            variant_id: variant.variant_id,
            field: "verified_features.battery_mah"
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
          addContactActionsOnce(`Thông số ${specLabel} của ${targetName} là bao nhiêu?`, product, variant);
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
            const evId = addCitation({
              kind: "catalog",
              version: snapshot.catalog_version,
              variant_id: variant.variant_id,
              field: "stock_status"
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
        this.mergeConstraintsIntoState(state, parsed, llmPlan);

        // If user only said "Mình muốn mua đèn." with zero category & zero constraints -> clarify once!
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

        // Default to study_lamp only if user explicitly searched "đèn" with lamp features & not night_lamp/accessory
        const searchCategory = state.category ?? (parsed.category ?? undefined);
        const searchRes = searchProducts(snapshot, {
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
        });

        if (searchRes.status === "matched") {
          const evIds: string[] = [];
          const summaryList: string[] = [];
          for (const cand of searchRes.matches) {
            const evId = addCitation({
              kind: "catalog",
              version: snapshot.catalog_version,
              variant_id: cand.variant.variant_id,
              field: "price_vnd"
            });
            evIds.push(evId);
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
            recommendedVariantIds.push(cand.variant.variant_id);
            summaryList.push(
              `${cand.product.name} — ${cand.variant.label} (${cand.variant.price_vnd !== null ? formatVnd(cand.variant.price_vnd) : "chưa rõ giá"})`
            );
          }

          const hasUnknownStock = searchRes.matches.some(
            (m) => m.variant.stock_status === "unknown"
          );
          const stockNote = hasUnknownStock
            ? " Lưu ý: trạng thái tồn kho hiện chưa có nguồn trực tiếp nên cần kiểm tra lại với shop."
            : "";
          const approxNote =
            state.preferred_budget_vnd && !state.budget_amount_vnd
              ? ` (xếp ưu tiên gần mức khoảng ${formatVnd(state.preferred_budget_vnd)})`
              : "";
          answerParts.push(
            `Mình tìm thấy ${searchRes.matches.length} lựa chọn phù hợp${approxNote}: ${summaryList.join("; ")}.${stockNote}`
          );
          outcomes.push({
            intent: "recommend",
            result: "answered",
            reason: "verified",
            evidence_ids: evIds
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
          // Strict no_match: all scanned variants eliminated by verified constraints (OD-08!)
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

    // Update recommendation list state if we showed cards
    if (recommendedVariantIds.length > 0 && snapshot) {
      state.last_recommended_variant_ids = recommendedVariantIds;
      state.last_catalog_version = snapshot.catalog_version;
      state.last_list_turn_id = turnId;
    }

    return this.finalizeSuccess({
      conversationId: conversation.id,
      turnId,
      attemptId,
      expectedStateVersion: conversation.state_version,
      state,
      requestId: params.requestId,
      answerParts,
      productCards,
      citations,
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
      attempts,
      usage,
      route,
      knowledgeGaps,
      now,
      redactedUserMessage: redaction.redacted,
      recommendedVariantIds
    });
  }

  private async invokeLlmWithBoundedRetry(
    fn: (attemptNo: number) => ReturnType<FptDeepSeekClient["analyze"]>,
    attempts: LlmAttemptRecord[],
    usage: LlmUsageSummary,
    remainingMs: () => number
  ): Promise<Awaited<ReturnType<FptDeepSeekClient["analyze"]>>> {
    let lastRes!: Awaited<ReturnType<FptDeepSeekClient["analyze"]>>;
    const maxAttempts = Math.min(2, this.config.maxModelCallsPerTurn);

    for (let i = 1; i <= maxAttempts; i++) {
      if (usage.model_calls >= this.config.maxModelCallsPerTurn) break;
      lastRes = await fn(i);
      attempts.push(lastRes.attempt);

      if (lastRes.attempt.status !== "quota_denied" && lastRes.attempt.status !== "circuit_open") {
        usage.model_calls += 1;
      }

      if (lastRes.ok) {
        if (lastRes.usage.input_tokens !== null && lastRes.usage.output_tokens !== null) {
          usage.input_tokens += lastRes.usage.input_tokens;
          usage.output_tokens += lastRes.usage.output_tokens;
          usage.cost_usd += lastRes.usage.cost_usd ?? 0;
        } else {
          usage.unreconciled = true;
        }
        return lastRes;
      }

      // Retry AT MOST ONCE only for transient 5xx/timeout if time & call budget remain (V3-16)
      if (!lastRes.retryable || i >= maxAttempts || remainingMs() < 600) {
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
    addCitation: (c: Omit<Citation, "id">) => string
  ): {
    outcome: TurnOutcome;
    sentence: string;
    includedState: "yes" | "no" | "unknown";
    gap?: {
      intent: string;
      variant_id: string;
      field: string;
      reason: string;
      source_version: string;
    };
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
      const evId = addCitation({
        kind: "catalog",
        version: snapshot.catalog_version,
        variant_id: variant.variant_id,
        field: "included_accessories"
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
      const evId = addCitation({
        kind: "catalog",
        version: snapshot.catalog_version,
        variant_id: variant.variant_id,
        field: "included_accessories"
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
            addCitation({
              kind: "catalog",
              version: snapshot.catalog_version,
              variant_id: variant.variant_id,
              field: "included_accessories"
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
    kRes: ReturnType<KnowledgeService["search"]>;
    topic: string;
    channel: string;
    outcomes: TurnOutcome[];
    answerParts: string[];
    addCitation: (c: Omit<Citation, "id">) => string;
    knowledgeVersions: Set<string>;
    knowledgeGaps: Array<{
      intent: string;
      variant_id: string;
      field: string;
      reason: string;
      source_version: string;
    }>;
    addContactActionsOnce: (issueSummary: string) => void;
    rawIssue: string;
  }): void {
    const { kRes, topic } = params;
    if (kRes.status === "matched" && kRes.documents[0]) {
      const doc = kRes.documents[0];
      params.knowledgeVersions.add(doc.version);
      const evId = params.addCitation({
        kind: doc.kind,
        version: doc.version,
        document_id: doc.document_id,
        clause_id: doc.clauses[0]?.clause_id ?? doc.document_id,
        title: doc.title,
        source_url: doc.source_url
      });
      params.answerParts.push(renderPolicyText(doc));
      params.outcomes.push({
        intent: `policy:${topic}`,
        result: "answered",
        reason: "verified",
        evidence_ids: [evId]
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

  private mergeConstraintsIntoState(
    state: ConversationState,
    parsed: ReturnType<typeof parseConstraints>,
    llmPlan: LlmAnalysisPlan | null
  ): void {
    // Switching product category resets category-specific constraints & stale references (v3 §6.4!)
    if (parsed.category && state.category && parsed.category !== state.category) {
      state.required_features = [];
      state.preferred_features = [];
      state.excluded_features = [];
      state.mount_type = null;
      state.current_product_id = null;
      state.current_variant_id = null;
    }
    if (parsed.category) state.category = parsed.category;

    if (parsed.budget.budget_operator && parsed.budget.budget_amount_vnd !== null) {
      state.budget_amount_vnd = parsed.budget.budget_amount_vnd;
      state.budget_min_vnd = parsed.budget.budget_min_vnd;
      state.budget_operator = parsed.budget.budget_operator;
      state.preferred_budget_vnd = null;
    } else if (parsed.budget.preferred_budget_vnd !== null) {
      state.preferred_budget_vnd = parsed.budget.preferred_budget_vnd;
      // Do NOT force approx into hard cap!
      state.budget_amount_vnd = null;
      state.budget_operator = null;
    }

    if (parsed.mount_type) state.mount_type = parsed.mount_type;
    if (parsed.require_in_stock !== null) state.require_in_stock = parsed.require_in_stock;

    for (const f of parsed.unrequired_features) {
      state.required_features = state.required_features.filter((x) => x !== f);
      state.preferred_features = state.preferred_features.filter((x) => x !== f);
    }
    for (const f of parsed.excluded_features) {
      state.required_features = state.required_features.filter((x) => x !== f);
      state.preferred_features = state.preferred_features.filter((x) => x !== f);
      if (!state.excluded_features.includes(f)) state.excluded_features.push(f);
    }
    for (const f of parsed.required_features) {
      state.excluded_features = state.excluded_features.filter((x) => x !== f);
      state.preferred_features = state.preferred_features.filter((x) => x !== f);
      if (!state.required_features.includes(f)) state.required_features.push(f);
    }
    for (const f of parsed.preferred_features) {
      if (!state.required_features.includes(f) && !state.preferred_features.includes(f)) {
        state.preferred_features.push(f);
      }
    }

    // Apply LLM changes ONLY for fields not already explicitly set by deterministic parser
    if (llmPlan) {
      for (const ch of llmPlan.changes) {
        if (ch.field === "category" && ch.op === "set" && !parsed.category && typeof ch.value === "string") {
          if (ch.value === "study_lamp" || ch.value === "night_lamp" || ch.value === "accessory") {
            state.category = ch.value;
          }
        }
        if (ch.field === "mount_type" && ch.op === "set" && !parsed.mount_type && typeof ch.value === "string") {
          if (
            ch.value === "clamp" ||
            ch.value === "wall_mount" ||
            ch.value === "desk_stand" ||
            ch.value === "foldable"
          ) {
            state.mount_type = ch.value;
          }
        }
        if (ch.field === "require_in_stock" && ch.op === "set" && parsed.require_in_stock === null && typeof ch.value === "boolean") {
          state.require_in_stock = ch.value;
        }
      }
    }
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
    conversationId: string;
    turnId: string;
    attemptId: string;
    expectedStateVersion: number;
    state: ConversationState;
    requestId: string;
    answerParts: string[];
    productCards: ProductCard[];
    citations: Citation[];
    followUp: FollowUp | null;
    catalogVersion: string | null;
    contactVersion: string | null;
    outcomes: TurnOutcome[];
    actions: TurnAction[];
    generalGuidanceLabel: string | null;
    knowledgeVersions: string[];
    attempts: LlmAttemptRecord[];
    usage: LlmUsageSummary;
    route: string;
    knowledgeGaps: Array<{
      intent: string;
      variant_id: string;
      field: string;
      reason: string;
      source_version: string;
    }>;
    now: Date;
    redactedUserMessage: string;
    recommendedVariantIds?: string[];
  }): Promise<ChatEngineResult> {
    const status = aggregateStatus(params.outcomes);
    const answer = params.answerParts.filter(Boolean).join(" ").trim();

    // Update rolling redacted turn history (capped at MAX_CONTEXT_TURNS * 2 entries)
    params.state.recent_turns = [
      ...params.state.recent_turns,
      { role: "user" as const, text: params.redactedUserMessage.slice(0, 300) },
      { role: "assistant" as const, text: answer.slice(0, 300) }
    ].slice(-Math.max(2, this.config.maxContextTurns * 2));

    const response: ChatResponseBody = {
      request_id: params.requestId,
      turn_id: params.turnId,
      conversation_id: params.conversationId,
      status,
      answer,
      products: params.productCards.slice(0, 3),
      citations: params.citations,
      follow_up: params.followUp,
      catalog_version: params.catalogVersion,
      contact_version: params.contactVersion,
      outcomes: params.outcomes,
      actions: params.actions,
      ...(params.generalGuidanceLabel ? { general_guidance_label: params.generalGuidanceLabel } : {})
    };

    const commit = await this.repo.completeTurn({
      conversationId: params.conversationId,
      turnId: params.turnId,
      attemptId: params.attemptId,
      expectedStateVersion: params.expectedStateVersion,
      newState: params.state,
      response,
      httpStatus: 200,
      catalogVersion: params.catalogVersion,
      knowledgeVersions: params.knowledgeVersions,
      promptVersion: PROMPT_VERSION,
      attempts: params.attempts,
      usage: params.usage as unknown as Record<string, unknown>,
      route: params.route,
      recommendedVariantIds: params.recommendedVariantIds ?? [],
      knowledgeGaps: params.knowledgeGaps,
      now: params.now
    });

    if (!commit.committed) {
      return {
        httpStatus: 409,
        body: buildError(
          params.requestId,
          "STALE_TURN",
          "Cuộc trò chuyện đã có cập nhật mới hơn. Vui lòng gửi lại nếu bạn vẫn cần hỗ trợ.",
          false
        ),
        route: "stale_write_rejected",
        modelCalls: params.usage.model_calls,
        attempts: params.attempts,
        usage: params.usage
      };
    }

    return {
      httpStatus: 200,
      body: response,
      route: params.route,
      modelCalls: params.usage.model_calls,
      attempts: params.attempts,
      usage: params.usage
    };
  }
}

export function createRequestId(): string {
  return "req_" + crypto.randomUUID().replace(/-/g, "").slice(0, 16);
}
