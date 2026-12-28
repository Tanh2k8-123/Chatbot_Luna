import type {
  AgentStepDecision,
  AgentToolCallPlan,
  ModelClient,
  LlmCallOutcome
} from "../../../platform/llm/index.js";
import type { ProductDetailsResult, SearchProductsOutput } from "../../catalog/index.js";
import type { ActiveContact, ContactService } from "../../contact/index.js";
import {
  EvidenceRegistry,
  renderApprovedGeneralGuidance,
  renderGroundedComparison,
  renderGroundedRecommendation
} from "../response/grounding.js";
import type { SearchKnowledgeResult } from "../../knowledge/index.js";
import { foldVi, type DetectedIntent, type ParsedConstraints } from "../understanding/nlu.js";
import { mergeConstraintsIntoState } from "../understanding/stateMerger.js";
import type {
  ReadOnlyToolExecutor,
  SearchKnowledgeToolInput,
  SearchProductsToolInput,
  ToolCallRequest,
  ToolResult
} from "../tools/readOnly.js";
import type { TurnContext } from "../context/turnContext.js";
import type { CatalogSnapshot, ConversationState, FollowUp, Product, ProductCard, TurnAction, TurnOutcome, Variant } from "../../../contracts/index.js";
import type { KnowledgeDocument } from "../../knowledge/index.js";

export interface SingleAgentInput {
  rawMsg: string;
  redactedMsg: string;
  state: ConversationState;
  parsedConstraints: ParsedConstraints;
  deterministicIntents: DetectedIntent[];
  targetProducts: Product[];
  targetVariants: Variant[];
  resolvedOrderedItems: Array<{ product: Product; variant: Variant }> | null;
  pageContext: { product_id?: string | null; variant_id?: string | null } | null;
  activeContact: ActiveContact | null;
  ctx: TurnContext;
  toolExecutor: ReadOnlyToolExecutor;
  registry: EvidenceRegistry;
  llmClient: ModelClient;
  contactService: ContactService;
  renderPolicyText: (doc: KnowledgeDocument) => string;
  toProductCard: (
    product: Product,
    variant: Variant,
    actionId: string,
    reason: string,
    snapshot: CatalogSnapshot,
    matchedFeatures?: string[]
  ) => ProductCard;
}

export type SingleAgentExecutionResult =
  | {
      kind: "handled";
      state: ConversationState;
      answerParts: string[];
      productCards: ProductCard[];
      followUp: FollowUp | null;
      catalogVersion: string | null;
      contactVersion: string | null;
      outcomes: TurnOutcome[];
      actions: TurnAction[];
      generalGuidanceLabel: string | null;
      knowledgeVersions: string[];
      knowledgeGaps: Array<{
        intent: string;
        variant_id: string;
        field: string;
        reason: string;
        source_version: string;
      }>;
    }
  | {
      kind: "fallback_to_m1";
      reason: string;
      modelErrorCode?: "MODEL_UNAVAILABLE" | "TURN_TIMEOUT" | "SCHEMA_INVALID" | "AUTH_OR_CONFIG_ERROR" | "QUOTA_EXCEEDED";
      retryAfterSeconds?: number;
      /** Verified catalog snapshot already loaded if any. */
      snapshot?: CatalogSnapshot | null;
    };

interface ValidationIssue {
  code: string;
  detail: string;
}

const CLARIFY_TEMPLATES: Record<
  NonNullable<AgentStepDecision["clarify_field"]>,
  (relaxField?: AgentStepDecision["relax_suggestion_field"] | null) => {
    question: string;
    options: string[];
  }
> = {
  category: () => ({
    question: "Bạn đang tìm đèn học hay đèn ngủ để mình lọc đúng nhóm sản phẩm?",
    options: ["Học tập, làm việc", "Đèn ngủ"]
  }),
  mount_type: () => ({
    question:
      "Góc học của bạn phù hợp kiểu lắp nào để mình lọc đúng mẫu gọn hơn (kẹp bàn, gắn tường, để bàn hay gấp gọn)?",
    options: ["Kẹp bàn", "Gắn tường", "Để bàn", "Gấp gọn"]
  }),
  variant: () => ({
    question: "Bạn đang quan tâm phiên bản cụ thể nào của mẫu đèn này?",
    options: ["Bản thường", "Bản có remote", "Bản có đồng hồ"]
  }),
  budget: () => ({
    question: "Bạn dự kiến tầm ngân sách khoảng bao nhiêu cho mẫu đèn này?",
    options: ["Dưới 100k", "Dưới 150k", "Dưới 200k"]
  }),
  compare_targets: () => ({
    question: "Bạn muốn so sánh cụ thể hai mẫu hoặc hai phiên bản đèn nào?",
    options: ["So sánh mẫu 1 và mẫu 2"]
  }),
  relax_constraint: (relaxField) => {
    if (relaxField === "budget") {
      return {
        question:
          "Hiện chưa có mẫu nào đáp ứng đồng thời mọi điều kiện bạn yêu cầu. Bạn có muốn mình nới trần ngân sách cao hơn một chút (vẫn giữ các tính năng bắt buộc) không?",
        options: ["Nới ngân sách cao hơn", "Giữ nguyên ngân sách, bỏ bớt tính năng"]
      };
    }
    if (relaxField === "remote") {
      return {
        question:
          "Hiện chưa có mẫu nào khớp toàn bộ điều kiện cùng lúc. Bạn có muốn giữ mức ngân sách hiện tại và xem thêm các mẫu không có remote không?",
        options: ["Giữ ngân sách, bỏ yêu cầu remote", "Giữ remote, nới ngân sách"]
      };
    }
    if (relaxField === "mount_type") {
      return {
        question:
          "Hiện chưa có mẫu nào khớp đồng thời kiểu lắp và điều kiện giá/tính năng này. Bạn có muốn xem thêm các kiểu lắp khác không?",
        options: ["Xem thêm kiểu lắp khác", "Giữ kiểu lắp, nới ngân sách"]
      };
    }
    if (relaxField === "require_in_stock") {
      return {
        question:
          "Hiện chưa có mẫu xác nhận có sẵn khớp toàn bộ điều kiện. Bạn có muốn xem các mẫu cần kiểm tra tồn kho với shop không?",
        options: ["Không cần còn hàng cũng được", "Giữ nguyên điều kiện"]
      };
    }
    return {
      question:
        "Hiện chưa có mẫu nào đáp ứng đồng thời toàn bộ điều kiện bạn yêu cầu. Bạn muốn nới điều kiện nào trước để mình tìm lại?",
      options: ["Nới ngân sách", "Bỏ bớt tính năng bắt buộc"]
    };
  }
};

function convertToolCallPlan(
  plan: AgentToolCallPlan
): { ok: true; request: ToolCallRequest } | { ok: false; issue: ValidationIssue } {
  if (plan.name === "search_products") {
    if (!plan.search_args) {
      return {
        ok: false,
        issue: { code: "missing_search_args", detail: "search_products thiếu search_args" }
      };
    }
    const a = plan.search_args;
    const req: SearchProductsToolInput = {
      category: a.category ?? null,
      budget_amount_vnd: a.budget_amount_vnd ?? null,
      budget_min_vnd: a.budget_min_vnd ?? null,
      budget_operator: a.budget_operator ?? null,
      preferred_budget_vnd: a.preferred_budget_vnd ?? null,
      required_features: a.required_features ?? [],
      preferred_features: a.preferred_features ?? [],
      excluded_features: a.excluded_features ?? [],
      require_in_stock: a.require_in_stock ?? false,
      mount_type: a.mount_type ?? null,
      limit: Math.min(Math.max(a.limit ?? 3, 1), 3)
    };
    return { ok: true, request: { name: "search_products", args: req } };
  }

  if (plan.name === "get_product_details") {
    if (!plan.details_args) {
      return {
        ok: false,
        issue: { code: "missing_details_args", detail: "get_product_details thiếu details_args" }
      };
    }
    const productIds = (plan.details_args.product_ids ?? []).filter(Boolean);
    const variantIds = (plan.details_args.variant_ids ?? []).filter(Boolean);
    if (productIds.length === 0 && variantIds.length === 0) {
      return {
        ok: false,
        issue: { code: "empty_details_ids", detail: "get_product_details không có ID nào" }
      };
    }
    return {
      ok: true,
      request: {
        name: "get_product_details",
        args: { product_ids: productIds, variant_ids: variantIds }
      }
    };
  }

  if (!plan.knowledge_args) {
    return {
      ok: false,
      issue: { code: "missing_knowledge_args", detail: "search_knowledge thiếu knowledge_args" }
    };
  }
  const k = plan.knowledge_args;
  const kReq: SearchKnowledgeToolInput = {
    kind: k.kind,
    topic: k.topic,
    channel: k.channel ?? "web",
    product_id: k.product_id ?? null,
    variant_id: k.variant_id ?? null
  };
  return { ok: true, request: { name: "search_knowledge", args: kReq } };
}

/**
 * Semantic verification BEFORE executing a tool call proposed by the Single Agent:
 * - Hard constraints from confirmedState MUST NEVER be silently relaxed or dropped
 *   (e.g. dropping required_features=['remote'], relaxing budget_operator lt->lte, raising cap,
 *   dropping excluded_features, or dropping require_in_stock=true).
 * - IDs in get_product_details MUST exist in the current catalog snapshot (rejects fabricated IDs)
 *   and if the customer referenced a session list, MUST belong to that session's list.
 */
function validateAgentCallSemantics(params: {
  request: ToolCallRequest;
  confirmedState: ConversationState;
  snapshot: CatalogSnapshot | null;
  input: SingleAgentInput;
  observed: ReadonlyMap<string, { product: Product; variant: Variant }>;
}): ValidationIssue | null {
  const { request, confirmedState, snapshot, input, observed } = params;
  const { resolvedOrderedItems, targetProducts, targetVariants, deterministicIntents } = input;

  if (request.name === "search_knowledge") {
    const { kind, topic, channel, product_id, variant_id } = request.args;
    const policy = deterministicIntents.find((i) => i.kind === "policy");
    if ((channel && channel !== "web") ||
        (policy && (kind !== "policy" || policy.topic !== topic ||
          policy.policyChannelMentioned === "shopee" || policy.policyChannelMentioned === "marketplace"))) {
      return { code: "wrong_policy_scope", detail: "Chủ đề hoặc kênh không khớp câu hỏi." };
    }
    const product = targetProducts[0]?.product_id ?? input.state.current_product_id;
    const variant = targetVariants[0]?.variant_id ?? (targetProducts.length ? null : input.state.current_variant_id);
    if ((product_id && product_id !== product) || (variant_id && variant_id !== variant)) {
      return { code: "wrong_knowledge_target", detail: "Sai phạm vi tài liệu." };
    }
    request.args = { ...request.args, channel: "web", product_id: product, variant_id: variant };
  }

  if (request.name === "search_products") {
    const a = request.args;
    if (resolvedOrderedItems?.length) {
      return { code: "session_list_replaced", detail: "Không thay thế danh sách đang tham chiếu." };
    }
    if (confirmedState.preferred_budget_vnd !== null) {
      a.preferred_budget_vnd = confirmedState.preferred_budget_vnd;
    }

    // 1. Category preservation
    if (confirmedState.category && a.category && a.category !== confirmedState.category) {
      return {
        code: "hard_constraint_relaxed:category",
        detail: `Plan đổi category từ ${confirmedState.category} sang ${a.category}`
      };
    }
    if (confirmedState.category && !a.category) {
      return {
        code: "hard_constraint_relaxed:category_dropped",
        detail: "Plan bỏ category đã xác nhận"
      };
    }

    // 2. Hard budget preservation
    if (confirmedState.budget_operator && confirmedState.budget_amount_vnd !== null) {
      if (!a.budget_operator || a.budget_amount_vnd == null) {
        return {
          code: "hard_constraint_relaxed:budget_dropped",
          detail: "Plan tự ý bỏ trần ngân sách bắt buộc"
        };
      }
      if (a.budget_amount_vnd > confirmedState.budget_amount_vnd) {
        return {
          code: "hard_constraint_relaxed:budget_raised",
          detail: `Plan tự nới trần ngân sách (${a.budget_amount_vnd} > ${confirmedState.budget_amount_vnd})`
        };
      }
      if (confirmedState.budget_operator === "lt" && a.budget_operator !== "lt") {
        return {
          code: "hard_constraint_relaxed:budget_operator",
          detail: "Plan tự đổi toán tử lt sang lte/range"
        };
      }
      if (
        confirmedState.budget_operator === "range" &&
        confirmedState.budget_min_vnd !== null &&
        (a.budget_operator !== "range" || a.budget_min_vnd == null || a.budget_min_vnd < confirmedState.budget_min_vnd)
      ) {
        return {
          code: "hard_constraint_relaxed:budget_min",
          detail: "Plan tự hạ mức min của khoảng ngân sách"
        };
      }
    }

    // 3. Required features preservation (NEVER drop remote/clock/timer!)
    const callRequired = new Set<string>(a.required_features ?? []);
    if (a.mount_type) callRequired.add(a.mount_type);
    for (const req of confirmedState.required_features) {
      if (!callRequired.has(req)) {
        return {
          code: `hard_constraint_relaxed:required_feature:${req}`,
          detail: `Plan tự bỏ điều kiện bắt buộc ${req}`
        };
      }
    }

    // 4. Excluded features preservation
    const callExcluded = new Set<string>(a.excluded_features ?? []);
    for (const ex of confirmedState.excluded_features) {
      if (!callExcluded.has(ex)) {
        return {
          code: `hard_constraint_relaxed:excluded_feature:${ex}`,
          detail: `Plan tự bỏ điều kiện loại trừ ${ex}`
        };
      }
    }

    // 5. Stock requirement preservation
    if (confirmedState.require_in_stock && !a.require_in_stock) {
      return {
        code: "hard_constraint_relaxed:require_in_stock",
        detail: "Plan tự bỏ yêu cầu bắt buộc còn hàng"
      };
    }

    // 6. Mount type preservation
    if (confirmedState.mount_type && a.mount_type !== confirmedState.mount_type) {
      return {
        code: "hard_constraint_relaxed:mount_type",
        detail: "Plan tự đổi/bỏ kiểu lắp đã xác nhận"
      };
    }
  }

  if (request.name === "get_product_details" && snapshot) {
    const validProductIds = new Set(snapshot.products.filter((p) => p.active).map((p) => p.product_id));
    const validVariantIds = new Set(snapshot.variants.filter((v) => validProductIds.has(v.product_id)).map((v) => v.variant_id));

    for (const pid of request.args.product_ids ?? []) {
      if (!validProductIds.has(pid)) {
        return {
          code: "invalid_product_id",
          detail: `product_id không tồn tại trong catalog: ${pid}`
        };
      }
    }
    for (const vid of request.args.variant_ids ?? []) {
      if (!validVariantIds.has(vid)) {
        return {
          code: "invalid_variant_id",
          detail: `variant_id không tồn tại trong catalog: ${vid}`
        };
      }
    }

    // If the turn referenced ordered list items from this session, do not silently jump to unrelated IDs
    if (resolvedOrderedItems && resolvedOrderedItems.length > 0) {
      const allowedVids = new Set(resolvedOrderedItems.map((x) => x.variant.variant_id));
      for (const vid of request.args.variant_ids ?? []) {
        if (!allowedVids.has(vid)) {
          return {
            code: "session_list_mismatch_variant_id",
            detail: `variant_id không thuộc danh sách tham chiếu của phiên: ${vid}`
          };
        }
      }
      // A parent product expands into variants the customer did not choose.
      if (request.args.product_ids?.length || new Set(request.args.variant_ids).size !== allowedVids.size) {
        return { code: "session_list_mismatch_product_id", detail: "Không được thay đổi các mẫu khách chọn." };
      }
      request.args.variant_ids = [...allowedVids];
    } else {
      // A detail lookup must never bypass the hard filters of a search.
      const isSearch = deterministicIntents.some((i) => i.kind === "recommend");
      const variants = new Set(isSearch ? [] : targetVariants.map((v) => v.variant_id));
      for (const vid of observed.keys()) variants.add(vid);
      const products = new Set(isSearch || variants.size ? [] : targetProducts.map((p) => p.product_id));
      if (request.args.variant_ids?.some((id) => !variants.has(id)) ||
          request.args.product_ids?.some((id) => !products.has(id))) {
        return { code: "unrelated_details_id", detail: "Mẫu chưa được khách chọn hoặc lọc theo yêu cầu." };
      }
    }
  }

  return null;
}

function summarizeWave1ForStep2(
  results: ToolResult[],
  confirmedState: ConversationState,
  rawMsg: string,
  registry: EvidenceRegistry
): {
  needsStep2: boolean;
  observations: Record<string, unknown>;
} {
  const folded = foldVi(rawMsg);
  const mentionsSmallSpace = /\b(?:ky tuc xa|\bktx\b|ban nho|ban chat|ban hep|goc nho|goc hoc chat)\b/.test(
    folded
  );

  let needsStep2 = false;
  const searchSummaries: Array<Record<string, unknown>> = [];
  const detailSummaries: Array<Record<string, unknown>> = [];
  const knowledgeSummaries: Array<Record<string, unknown>> = [];

  for (const r of results) {
    if (!r.ok) {
      needsStep2 = true;
      continue;
    }

    if (r.tool === "search_products") {
      const data = r.data as SearchProductsOutput;
      const distinctMounts = Array.from(
        new Set(
          data.matches
            .map((m) => m.variant.verified_features.mount_type)
            .filter((mt): mt is NonNullable<typeof mt> => Boolean(mt))
        )
      );
      const ambiguousMountForSmallSpace =
        data.status === "matched" &&
        mentionsSmallSpace &&
        !confirmedState.mount_type &&
        distinctMounts.length >= 2;

      if (data.status === "no_match" || data.status === "unknown_only" || ambiguousMountForSmallSpace) {
        needsStep2 = true;
      }

      searchSummaries.push({
        status: data.status,
        catalog_version: data.catalog_version,
        match_count: data.matches.length,
        distinct_mount_types: distinctMounts,
        ambiguous_mount_for_small_space: ambiguousMountForSmallSpace,
        matches: data.matches.map((m) => ({
          variant_id: m.variant.variant_id,
          product_id: m.product.product_id,
          price_vnd: m.variant.price_vnd,
          stock_status: m.variant.stock_status,
          remote: m.variant.verified_features.remote ?? null,
          clock: m.variant.verified_features.clock ?? null,
          mount_type: m.variant.verified_features.mount_type ?? null
        })),
        missing_fields: Array.from(
          new Set(data.unknown_candidates.flatMap((c) => c.missing_fields))
        )
      });
    } else if (r.tool === "get_product_details") {
      const data = r.data as ProductDetailsResult;
      if (data.not_found_ids.length > 0) needsStep2 = true;
      detailSummaries.push({
        catalog_version: data.catalog_version,
        items: data.items.map((it) => ({
          variant_id: it.variant.variant_id,
          product_id: it.product.product_id,
          price_vnd: it.variant.price_vnd,
          stock_status: it.variant.stock_status,
          remote: it.variant.verified_features.remote ?? null,
          clock: it.variant.verified_features.clock ?? null,
          accessories_complete: it.variant.accessories_complete,
          included_accessories: it.variant.included_accessories
        })),
        not_found_ids: data.not_found_ids
      });
    } else if (r.tool === "search_knowledge") {
      const data = r.data as SearchKnowledgeResult;
      knowledgeSummaries.push({
        status: data.status,
        document_ids: data.documents.map((d) => d.document_id)
      });
    }
  }

  return {
    needsStep2,
    observations: {
      search_results: searchSummaries,
      detail_results: detailSummaries,
      knowledge_results: knowledgeSummaries,
      registered_evidence_ids: registry.citations.map((c) => ({
        id: c.id,
        variant_id: c.variant_id ?? null,
        field: c.field ?? null,
        document_id: c.document_id ?? null
      }))
    }
  };
}

/**
 * Bounded Single Agent M2 executor (Phase 2–3):
 * - Maximum 2 model calls per turn (including any 1 transient retry).
 * - Maximum 4 tool calls per turn (max 2 concurrent, single shared catalog snapshot).
 * - Strict server-side semantic validation BEFORE tool execution and BEFORE rendering.
 * - Stops early after Wave 1 when evidence is sufficient.
 * - Calls Step 2 ONLY when an adaptive next decision is genuinely needed and budget/time allow.
 * - Renders ALL customer-facing Vietnamese text, cards, diffs, citations and actions by code.
 * - Falls back cleanly to M1 rules inside the same TurnContext on model/plan/semantic failure.
 */
export async function runBoundedSingleAgent(
  input: SingleAgentInput
): Promise<SingleAgentExecutionResult> {
  const { ctx, toolExecutor, registry, llmClient, contactService } = input;
  ctx.route = "single_agent";

  // Working copy of state — NEVER mutates caller state until verified!
  const workingState: ConversationState = structuredClone(input.state);
  const preMerge = mergeConstraintsIntoState(workingState, input.parsedConstraints, null);
  if (preMerge.contradictions.length > 0) {
    // Deterministic contradictions are handled directly by M1 without wasting a model call
    return { kind: "fallback_to_m1", reason: "deterministic_contradiction" };
  }

  // Ensure catalog snapshot is available for ID validation (shared single-flight per turn)
  const snapOutcome = await ctx.loadCatalogSnapshot();
  const snapshot = snapOutcome.ok ? snapOutcome.snapshot : null;

  const buildMinimalStatePayload = (st: ConversationState) => ({
    category: st.category,
    budget_amount_vnd: st.budget_amount_vnd,
    budget_min_vnd: st.budget_min_vnd,
    budget_operator: st.budget_operator,
    preferred_budget_vnd: st.preferred_budget_vnd,
    required_features: st.required_features,
    preferred_features: st.preferred_features,
    excluded_features: st.excluded_features,
    require_in_stock: st.require_in_stock,
    mount_type: st.mount_type,
    current_product_id: st.current_product_id,
    current_variant_id: st.current_variant_id,
    last_recommended_variant_ids: st.last_recommended_variant_ids,
    resolved_variant_ids: input.targetVariants.map((v) => v.variant_id).slice(0, 3),
    resolved_product_ids: input.targetProducts.map((p) => p.product_id).slice(0, 3),
    pending_question: st.pending_question
  });

  // Helper to invoke a bounded agent model step with optional 1 retry on transient 5xx/timeout
  const invokeAgentStep = async (
    step: 1 | 2,
    wave1Obs: Record<string, unknown> | null,
    allowRetry: boolean
  ): Promise<LlmCallOutcome<AgentStepDecision>> => {
    let lastRes!: LlmCallOutcome<AgentStepDecision>;
    const maxLoops = allowRetry ? 2 : 1;

    for (let i = 1; i <= maxLoops; i++) {
      if (!ctx.canInvokeModel(250)) {
        return {
          ok: false,
          code: ctx.remainingMs() < 250 ? "TURN_TIMEOUT" : "QUOTA_EXCEEDED",
          retryable: false,
          attempt: {
            stage: step === 1 ? "agent_step_1" : "agent_step_2",
            attempt: ctx.usage.model_calls + 1,
            status: ctx.remainingMs() < 250 ? "timeout" : "quota_denied",
            latency_ms: 0
          }
        };
      }
      if (i > 1) ctx.modelRetriesUsed += 1;

      lastRes = await llmClient.planAgentStep({
        step,
        redactedMessage: input.redactedMsg,
        minimalState: buildMinimalStatePayload(workingState),
        pageContext: input.pageContext,
        recentTurns: workingState.recent_turns,
        wave1Observations: wave1Obs,
        remainingMs: ctx.remainingMs(),
        attemptNumber: ctx.usage.model_calls + 1,
        preservedCatalogIds: ctx.preservedCatalogIds
      });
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

      // NEVER retry auth/config errors, schema errors, 429, or quota denials!
      if (!lastRes.retryable || i >= maxLoops || !ctx.canInvokeModel(700)) {
        return lastRes;
      }
    }

    return lastRes;
  };

  // ==================== STEP 1 ====================
  const step1Res = await invokeAgentStep(1, null, true);
  if (!step1Res.ok) {
    return {
      kind: "fallback_to_m1",
      reason: `step1_model_error:${step1Res.code}`,
      modelErrorCode: step1Res.code,
      retryAfterSeconds: step1Res.retryAfterSeconds,
      snapshot
    };
  }

  const decision1 = step1Res.data;

  // Apply additive safe state updates from Step 1 (never weakens hard constraints!)
  applySafeAgentStateUpdates(workingState, decision1.state_updates, input.parsedConstraints);

  // Collect accumulated verified tool outputs across Wave 1 & Wave 2
  const observedSearchResults: SearchProductsOutput[] = [];
  const observedDetailItems: Array<{ product: Product; variant: Variant }> = [];
  const observedKnowledgeResults: Array<{
    topic: string;
    kind: SearchKnowledgeToolInput["kind"];
    res: SearchKnowledgeResult;
  }> = [];
  const observedVariantsById = new Map<string, { product: Product; variant: Variant }>();

  const registerToolResults = (
    requests: ToolCallRequest[],
    results: ToolResult[]
  ): { hadCatalogFailure: boolean; hadKnowledgeFailure: boolean } => {
    let hadCatalogFailure = false;
    let hadKnowledgeFailure = false;

    for (let i = 0; i < results.length; i++) {
      const res = results[i]!;
      const req = requests[i]!;
      if (!res.ok) {
        if (res.errorCode === "CATALOG_UNAVAILABLE") hadCatalogFailure = true;
        if (res.errorCode === "KNOWLEDGE_UNAVAILABLE") hadKnowledgeFailure = true;
        continue;
      }
      if (res.tool === "search_products") {
        const data = res.data as SearchProductsOutput;
        observedSearchResults.push(data);
        for (const m of data.matches) {
          observedVariantsById.set(m.variant.variant_id, {
            product: m.product,
            variant: m.variant
          });
          if (m.variant.price_vnd !== null) {
            registry.addCatalogFact({
              version: data.catalog_version,
              variant_id: m.variant.variant_id,
              product_id: m.product.product_id,
              field: "price_vnd",
              value: m.variant.price_vnd
            });
          }
        }
      } else if (res.tool === "get_product_details") {
        const data = res.data as ProductDetailsResult;
        for (const it of data.items) {
          observedDetailItems.push(it);
          observedVariantsById.set(it.variant.variant_id, it);
          if (it.variant.price_vnd !== null) {
            registry.addCatalogFact({
              version: data.catalog_version,
              variant_id: it.variant.variant_id,
              product_id: it.product.product_id,
              field: "price_vnd",
              value: it.variant.price_vnd
            });
          }
        }
      } else if (res.tool === "search_knowledge" && req.name === "search_knowledge") {
        const data = res.data as SearchKnowledgeResult;
        observedKnowledgeResults.push({
          topic: req.args.topic,
          kind: req.args.kind,
          res: data
        });
        if (data.status === "matched" && data.documents[0]) {
          registry.addKnowledgeClauses(data.documents[0]);
        }
      }
    }

    return { hadCatalogFailure, hadKnowledgeFailure };
  };

  let finalDecision: AgentStepDecision = decision1;
  let hadCatalogFailure = !snapshot && input.deterministicIntents.some((i) =>
    ["recommend", "price", "compare", "price_diff", "accessories", "spec_check", "stock_check", "feature_check"].includes(i.kind)
  );
  let hadKnowledgeFailure = false;

  // Handle Step 1 action
  if (decision1.action === "clarify") {
    if (decision1.clarify_field === "relax_constraint" || decision1.clarify_reason === "no_match_relax") {
      return { kind: "fallback_to_m1", reason: "relax_before_search", snapshot };
    }
    const clarifyErr = validateClarifyDecision(decision1, workingState);
    if (clarifyErr) {
      return { kind: "fallback_to_m1", reason: `step1_invalid_clarify:${clarifyErr}`, snapshot };
    }
    ctx.stopReason = "step1_clarify";
  } else if (decision1.action === "finish") {
    // Allow finish without tools ONLY for pure guidance / needs_human with no unverified IDs
    if (decision1.evidence_ids.length > 0 || decision1.selected_variant_ids.length > 0) {
      return {
        kind: "fallback_to_m1",
        reason: "step1_finish_claimed_unverified_ids",
        snapshot
      };
    }
    if (!decision1.guidance_code && !decision1.needs_human) {
      return { kind: "fallback_to_m1", reason: "step1_empty_finish", snapshot };
    }
    ctx.stopReason = "step1_direct_finish";
  } else if (decision1.action === "lookup") {
    if (decision1.calls.length === 0) {
      return { kind: "fallback_to_m1", reason: "step1_lookup_empty_calls", snapshot };
    }

    const wave1Requests: ToolCallRequest[] = [];
    for (const c of decision1.calls) {
      const converted = convertToolCallPlan(c);
      if (!converted.ok) {
        return {
          kind: "fallback_to_m1",
          reason: `step1_invalid_tool_args:${converted.issue.code}`,
          snapshot
        };
      }
      const semErr = validateAgentCallSemantics({
        request: converted.request,
        confirmedState: workingState,
        snapshot,
        input,
        observed: observedVariantsById
      });
      if (semErr) {
        return {
          kind: "fallback_to_m1",
          reason: `step1_semantic_violation:${semErr.code}`,
          snapshot
        };
      }
      wave1Requests.push(converted.request);
    }

    // Execute Wave 1 bounded tool batch (dedup active, <= 2 parallel, <= 4 total)
    const wave1Results = await toolExecutor.executeBatch(wave1Requests, ctx, {
      allowDuplicate: false
    });
    const wave1Errs = registerToolResults(wave1Requests, wave1Results);
    hadCatalogFailure = hadCatalogFailure || wave1Errs.hadCatalogFailure;
    hadKnowledgeFailure = hadKnowledgeFailure || wave1Errs.hadKnowledgeFailure;

    // If catalog failed completely with no verified results, fail closed via M1 path
    if (hadCatalogFailure && observedVariantsById.size === 0 && observedKnowledgeResults.length === 0) {
      return { kind: "fallback_to_m1", reason: "wave1_catalog_unavailable", snapshot: null };
    }

    // Evaluate whether Wave 1 evidence is already sufficient (EARLY STOP!) or needs Step 2
    const wave1Eval = summarizeWave1ForStep2(wave1Results, workingState, input.rawMsg, registry);

    if (!wave1Eval.needsStep2) {
      ctx.stopReason = "early_stop_sufficient_wave1";
      finalDecision = {
        ...decision1,
        action: "finish"
      };
    } else if (!ctx.canInvokeModel(600)) {
      // Budget exhausted (e.g. Call 2 already used for Step 1 retry) or deadline too close -> render Wave 1 directly!
      ctx.stopReason = "budget_or_deadline_stop_after_wave1";
      finalDecision = {
        ...decision1,
        action: "finish"
      };
    } else {
      // ==================== STEP 2 (ADAPTIVE DECISION) ====================
      const step2Res = await invokeAgentStep(2, wave1Eval.observations, false);
      if (!step2Res.ok) {
        // Keep verified Wave 1 results instead of failing the turn!
        ctx.stopReason = `step2_failed_kept_wave1:${step2Res.code}`;
        finalDecision = { ...decision1, action: "finish" };
      } else {
        const decision2 = step2Res.data;
        // No new customer input between steps. Observations cannot change preferences.

        if (decision2.action === "clarify") {
          const clarifyErr = validateClarifyDecision(decision2, workingState);
          const latest = observedSearchResults.at(-1);
          const asksToRelax = decision2.clarify_field === "relax_constraint" ||
            decision2.clarify_reason === "no_match_relax";
          if (latest?.status === "unknown_only" || (asksToRelax && latest?.status !== "no_match")) {
            ctx.stopReason = "step2_preserve_unverified_or_matching_results";
            finalDecision = { ...decision1, action: "finish" };
          } else if (clarifyErr) {
            ctx.stopReason = `step2_invalid_clarify_kept_wave1:${clarifyErr}`;
            finalDecision = { ...decision1, action: "finish" };
          } else {
            ctx.stopReason = "step2_clarify";
            finalDecision = decision2;
          }
        } else if (decision2.action === "finish") {
          // Verify any claimed evidence_ids or selected_variant_ids exist in Wave 1!
          const invalidSelected = decision2.selected_variant_ids.filter(
            (vid) => !observedVariantsById.has(vid)
          );
          const evCheck =
            decision2.evidence_ids.length > 0
              ? registry.verifyEvidenceIds(decision2.evidence_ids)
              : { ok: true as const };

          if (invalidSelected.length > 0 || !evCheck.ok) {
            ctx.stopReason = "step2_unverified_finish_ids_sanitized";
            finalDecision = {
              ...decision2,
              evidence_ids: [],
              selected_variant_ids: []
            };
          } else {
            ctx.stopReason = "step2_finish";
            finalDecision = decision2;
          }
        } else if (decision2.action === "lookup") {
          // Validate & run Wave 2 final bounded lookup (strictly within 4-tool cap & dedup)
          const wave2Requests: ToolCallRequest[] = [];
          let wave2SemanticErr: string | null = null;
          for (const c of decision2.calls) {
            const converted = convertToolCallPlan(c);
            if (!converted.ok) {
              wave2SemanticErr = converted.issue.code;
              break;
            }
            const semErr = validateAgentCallSemantics({
              request: converted.request,
              confirmedState: workingState,
              snapshot,
              input,
              observed: observedVariantsById
            });
            if (semErr) {
              wave2SemanticErr = semErr.code;
              break;
            }
            wave2Requests.push(converted.request);
          }

          if (wave2SemanticErr || wave2Requests.length === 0) {
            ctx.stopReason = `step2_lookup_rejected:${wave2SemanticErr ?? "empty"}`;
            finalDecision = { ...decision1, action: "finish" };
          } else {
            const wave2Results = await toolExecutor.executeBatch(wave2Requests, ctx, {
              allowDuplicate: false
            });
            const wave2Errs = registerToolResults(wave2Requests, wave2Results);
            hadCatalogFailure = hadCatalogFailure || wave2Errs.hadCatalogFailure;
            hadKnowledgeFailure = hadKnowledgeFailure || wave2Errs.hadKnowledgeFailure;
            ctx.stopReason = "wave2_completed_code_render";
            finalDecision = { ...decision2, action: "finish" };
          }
        }
      }
    }
  }

  // ==================== GROUNDED CODE RENDERING ====================
  const answerParts: string[] = [];
  const productCards: ProductCard[] = [];
  const outcomes: TurnOutcome[] = [];
  const actions: TurnAction[] = [];
  const knowledgeVersions = new Set<string>();
  const knowledgeGaps: Array<{
    intent: string;
    variant_id: string;
    field: string;
    reason: string;
    source_version: string;
  }> = [];
  let followUp: FollowUp | null = null;
  let generalGuidanceLabel: string | null = null;
  let nextActionIdx = 1;

  const addContactActionsOnce = (issueSummary: string, product?: Product, variant?: Variant) => {
    const summaryText = contactService.buildNeutralQuestionSummary({
      productName: product?.name ?? null,
      variantLabel: variant?.label ?? null,
      issueText: issueSummary,
      preservedCatalogIds: ctx.preservedCatalogIds
    });
    const built = contactService.buildContactActions({
      activeContact: input.activeContact,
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

  // 1. Optional approved general guidance (rendered ONLY from shop-approved template code!)
  const guidanceCode = finalDecision.guidance_code ?? decision1.guidance_code ?? null;
  if (guidanceCode && ctx.config.generalGuidanceEnabled) {
    const rendered = renderApprovedGeneralGuidance(input.rawMsg, guidanceCode);
    generalGuidanceLabel = rendered.label;
    answerParts.push(rendered.text);
    outcomes.push(rendered.outcome);
  }

  // 2. Render verified knowledge results (policy / usage_guide)
  for (const kItem of observedKnowledgeResults) {
    if (kItem.res.status === "matched" && kItem.res.documents[0]) {
      const doc = kItem.res.documents[0];
      knowledgeVersions.add(doc.version);
      const clauseIds = registry.addKnowledgeClauses(doc);
      answerParts.push(input.renderPolicyText(doc));
      outcomes.push({
        intent: kItem.kind === "policy" ? `policy:${kItem.topic}` : kItem.kind,
        result: "answered",
        reason: "verified",
        evidence_ids: clauseIds
      });
    } else if (kItem.res.status === "wrong_channel") {
      answerParts.push(
        "Mình chỉ giải thích chính sách áp dụng cho đơn mua trực tiếp trên website Luna, không áp dụng điều khoản của sàn thương mại điện tử."
      );
      outcomes.push({
        intent: `policy:${kItem.topic}`,
        result: "unknown",
        reason: "wrong_channel",
        evidence_ids: []
      });
    } else if (kItem.res.status === "expired") {
      answerParts.push(
        "Tài liệu chính sách website trước đây đã hết hiệu lực nên mình chưa thể dùng để xác nhận."
      );
      outcomes.push({
        intent: `policy:${kItem.topic}`,
        result: "unknown",
        reason: "expired",
        evidence_ids: []
      });
      addContactActionsOnce(input.rawMsg);
    } else if (kItem.res.status === "conflict") {
      answerParts.push(
        "Hiện có thông tin chính sách website chưa thống nhất giữa hai tài liệu. Bạn nên xác nhận trực tiếp với shop."
      );
      outcomes.push({
        intent: `policy:${kItem.topic}`,
        result: "unknown",
        reason: "conflict",
        evidence_ids: []
      });
      addContactActionsOnce(input.rawMsg);
    } else {
      answerParts.push(
        kItem.kind === "usage_guide"
          ? "Mình chưa có tài liệu hướng dẫn sử dụng đã duyệt cho đúng phiên bản này. Bạn có thể sao chép câu hỏi để nhờ shop hướng dẫn nhé."
          : "Mình chưa có tài liệu chính sách website đã được shop phê duyệt cho chủ đề này. Bạn có thể sao chép câu hỏi để shop xác nhận trực tiếp nhé."
      );
      outcomes.push({
        intent: kItem.kind === "policy" ? `policy:${kItem.topic}` : kItem.kind,
        result: "unknown",
        reason: kItem.kind === "usage_guide" ? "no_guide" : "missing_policy",
        evidence_ids: []
      });
      knowledgeGaps.push({
        intent: kItem.kind === "policy" ? `policy:${kItem.topic}` : kItem.kind,
        variant_id: "",
        field: kItem.topic,
        reason: kItem.kind === "usage_guide" ? "no_guide" : "missing_policy",
        source_version: snapshot?.catalog_version ?? ""
      });
      addContactActionsOnce(input.rawMsg);
    }
  }

  if (hadKnowledgeFailure) {
    const retryId = `a${nextActionIdx++}`;
    actions.push({
      id: retryId,
      type: "retry",
      retry_intent: "policy",
      retry_payload: { topic: "returns", channel: "web" }
    });
    answerParts.push(
      "Mình tạm thời chưa tra cứu được tài liệu chính sách website. Bạn bấm thử lại giúp mình nhé."
    );
    outcomes.push({
      intent: "policy",
      result: "unavailable",
      reason: "dependency_error",
      evidence_ids: [],
      retry_action_id: retryId
    });
  }

  // 3. Render clarify decision (max 1 clarify question per turn, code-templated!)
  if (finalDecision.action === "clarify" && finalDecision.clarify_field) {
    const field = finalDecision.clarify_field;
    const tpl = CLARIFY_TEMPLATES[field](finalDecision.relax_suggestion_field);
    answerParts.push(tpl.question);
    followUp = { question: tpl.question, options: tpl.options };

    const isNoMatchRelax =
      field === "relax_constraint" || finalDecision.clarify_reason === "no_match_relax";

    if (isNoMatchRelax) {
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
    } else {
      workingState.pending_question = {
        intent: "recommend",
        field,
        ask_count: 1,
        product_id: workingState.current_product_id,
        variant_ids: []
      };
      outcomes.push({
        intent: "recommend",
        result: "clarify",
        reason: finalDecision.clarify_reason ?? `missing_${field}`,
        evidence_ids: []
      });
    }
  } else {
    // 4. Render verified catalog outcomes (compare / details / search recommendations)
    const latestSearch = observedSearchResults.at(-1) ?? null;

    if (observedDetailItems.length >= 2 && snapshot && !latestSearch) {
      const uniqueItems = deduplicateItems(observedDetailItems).slice(0, 3);
      const compared = renderGroundedComparison({
        items: uniqueItems,
        rawQuestion: input.rawMsg,
        snapshot,
        registry
      });
      for (let i = 0; i < uniqueItems.length; i++) {
        const { product, variant } = uniqueItems[i]!;
        const cardActionId = `a${nextActionIdx++}`;
        actions.push({
          id: cardActionId,
          type: "open_product",
          product_id: product.product_id,
          variant_id: variant.variant_id
        });
        productCards.push(
          input.toProductCard(
            product,
            variant,
            cardActionId,
            compared.perItemLines[i] ?? "",
            snapshot
          )
        );
      }
      answerParts.push(compared.text);
      outcomes.push({
        intent: "compare",
        result: "answered",
        reason: "verified",
        evidence_ids: compared.evidenceIds
      });
    } else if (latestSearch && snapshot) {
      if (latestSearch.status === "matched") {
        // Respect agent's verified selected_variant_ids subset if provided and non-empty
        const preferredMatches =
          finalDecision.selected_variant_ids.length > 0
            ? latestSearch.matches.filter((m) =>
                finalDecision.selected_variant_ids.includes(m.variant.variant_id)
              )
            : latestSearch.matches;
        const finalMatches = (preferredMatches.length > 0 ? preferredMatches : latestSearch.matches).slice(
          0,
          3
        );

        const renderedRec = renderGroundedRecommendation({
          matches: finalMatches,
          snapshot,
          registry,
          preferredBudgetVnd: workingState.preferred_budget_vnd,
          hasHardBudget:
            workingState.budget_amount_vnd !== null && workingState.budget_operator !== null,
          requiredFeatures: workingState.required_features,
          rawQuestion: input.rawMsg
        });
        for (const cand of finalMatches) {
          const cardActionId = `a${nextActionIdx++}`;
          actions.push({
            id: cardActionId,
            type: "open_product",
            product_id: cand.product.product_id,
            variant_id: cand.variant.variant_id
          });
          productCards.push(
            input.toProductCard(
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
      } else if (latestSearch.status === "unknown_only") {
        const missingFields = Array.from(
          new Set(latestSearch.unknown_candidates.flatMap((c) => c.missing_fields))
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
            variant_id: latestSearch.unknown_candidates[0]?.variant.variant_id ?? "",
            field: mf,
            reason: "missing_field",
            source_version: snapshot.catalog_version
          });
        }
        addContactActionsOnce(input.rawMsg);
      } else {
        const tpl = CLARIFY_TEMPLATES.relax_constraint("budget");
        answerParts.push(tpl.question);
        followUp = { question: tpl.question, options: tpl.options };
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
    } else if (observedDetailItems.length === 1 && snapshot) {
      const { product, variant } = observedDetailItems[0]!;
      workingState.current_product_id = product.product_id;
      workingState.current_variant_id = variant.variant_id;
      const evIds: string[] = [];
      const parts: string[] = [];
      if (variant.price_vnd !== null) {
        const ePrice = registry.addCatalogFact({
          version: snapshot.catalog_version,
          variant_id: variant.variant_id,
          product_id: product.product_id,
          field: "price_vnd",
          value: variant.price_vnd
        });
        evIds.push(ePrice);
        parts.push(`giá ${variant.price_vnd.toLocaleString("vi-VN")}đ`);
      }
      if (variant.verified_features.remote === true || variant.verified_features.remote === false) {
        const eRem = registry.addCatalogFact({
          version: snapshot.catalog_version,
          variant_id: variant.variant_id,
          product_id: product.product_id,
          field: "verified_features.remote",
          value: variant.verified_features.remote
        });
        evIds.push(eRem);
        parts.push(variant.verified_features.remote ? "có remote" : "không có remote");
      }
      if (!variant.accessories_complete && /\b(?:cu sac|phu kien|day sac|kem)\b/.test(foldVi(input.rawMsg))) {
        answerParts.push(
          `${variant.label} (${product.name}): ${parts.join(", ")}. Tuy nhiên mình chưa xác nhận được bộ này có kèm đủ phụ kiện (như củ sạc) hay không.`
        );
        outcomes.push({
          intent: "price",
          result: "answered",
          reason: "verified",
          evidence_ids: evIds,
          variant_id: variant.variant_id
        });
        outcomes.push({
          intent: "accessories",
          result: "unknown",
          reason: "missing_field",
          evidence_ids: [],
          variant_id: variant.variant_id,
          field: "included_accessories"
        });
        addContactActionsOnce(input.rawMsg, product, variant);
      } else {
        answerParts.push(`${variant.label} (${product.name}): ${parts.join(", ")}.`);
        outcomes.push({
          intent: "product_details",
          result: "answered",
          reason: "verified",
          evidence_ids: evIds,
          variant_id: variant.variant_id
        });
      }
      const cardActionId = `a${nextActionIdx++}`;
      actions.push({
        id: cardActionId,
        type: "open_product",
        product_id: product.product_id,
        variant_id: variant.variant_id
      });
      productCards.push(
        input.toProductCard(product, variant, cardActionId, parts.join(", "), snapshot)
      );
    }
  }

  // 5. Optional human handoff requested by agent when contact is valid
  if (finalDecision.needs_human && !outcomes.some((o) => o.result === "contact_offered")) {
    if (input.activeContact) {
      answerParts.push(
        `Bạn có thể nhắn Zalo trực tiếp cho shop qua số ${input.activeContact.phone} (nhớ bấm Gửi trong Zalo để shop nhận được tin).`
      );
      outcomes.push({
        intent: "human_contact",
        result: "contact_offered",
        reason: "agent_offered_human",
        evidence_ids: []
      });
    } else {
      answerParts.push("Hiện chưa có số Zalo đã xác nhận của shop để hiển thị.");
      outcomes.push({
        intent: "human_contact",
        result: "unknown",
        reason: "no_contact",
        evidence_ids: []
      });
    }
    addContactActionsOnce(input.rawMsg);
  }

  // Safety net: if agent produced zero outcomes, fall back to M1 deterministically!
  // Keep every explicit intent, even when the planner omitted a required lookup.
  const uncovered = input.deterministicIntents.find(({ kind, topic }) => {
    if (kind === "policy") return !outcomes.some((o) => o.intent === "policy" || o.intent === "policy:" + topic);
    if (kind === "price") return !outcomes.some((o) => o.intent === "price" || o.intent === "product_details");
    return !outcomes.some((o) => o.intent === kind);
  });
  if (uncovered) {
    return { kind: "fallback_to_m1", reason: "missing_intent:" + uncovered.kind, snapshot };
  }
  if (outcomes.length === 0) {
    return { kind: "fallback_to_m1", reason: "agent_produced_no_outcomes", snapshot };
  }

  return {
    kind: "handled",
    state: workingState,
    answerParts,
    productCards,
    followUp,
    catalogVersion: snapshot?.catalog_version ?? null,
    contactVersion:
      input.activeContact &&
      actions.some((a) => a.type === "open_zalo" || a.type === "copy_number")
        ? input.activeContact.version
        : null,
    outcomes,
    actions,
    generalGuidanceLabel,
    knowledgeVersions: Array.from(knowledgeVersions),
    knowledgeGaps
  };
}

function validateClarifyDecision(
  decision: AgentStepDecision,
  state: ConversationState
): string | null {
  if (!decision.clarify_field) {
    return "missing_clarify_field";
  }
  // Never re-ask a field that was already asked in pending_question!
  if (
    state.pending_question &&
    state.pending_question.field === decision.clarify_field &&
    state.pending_question.ask_count >= 1
  ) {
    return `repeat_clarify:${decision.clarify_field}`;
  }
  return null;
}

function applySafeAgentStateUpdates(
  state: ConversationState,
  updates: AgentStepDecision["state_updates"],
  parsed: ParsedConstraints
): void {
  for (const ch of updates) {
    // Hard-constraint guard: Agent can NEVER remove or clear confirmed hard constraints!
    if (ch.op === "clear" || ch.op === "remove") continue;

    if (
      ch.field === "category" &&
      ch.op === "set" &&
      !parsed.category &&
      !state.category &&
      typeof ch.value === "string"
    ) {
      if (ch.value === "study_lamp" || ch.value === "night_lamp" || ch.value === "accessory") {
        state.category = ch.value;
      }
    }
    if (
      ch.field === "mount_type" &&
      ch.op === "set" &&
      !parsed.mount_type &&
      !parsed.clear_mount_type &&
      !state.mount_type &&
      typeof ch.value === "string"
    ) {
      if (
        ch.value === "clamp" ||
        ch.value === "wall_mount" ||
        ch.value === "desk_stand" ||
        ch.value === "foldable"
      ) {
        state.mount_type = ch.value;
      }
    }
  }
}

function deduplicateItems(
  items: Array<{ product: Product; variant: Variant }>
): Array<{ product: Product; variant: Variant }> {
  const seen = new Set<string>();
  const out: Array<{ product: Product; variant: Variant }> = [];
  for (const it of items) {
    if (!seen.has(it.variant.variant_id)) {
      seen.add(it.variant.variant_id);
      out.push(it);
    }
  }
  return out;
}
