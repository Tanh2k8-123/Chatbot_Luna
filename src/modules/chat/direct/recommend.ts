import type { CatalogSnapshot } from "../../../contracts/index.js";
import { renderGroundedRecommendation } from "../response/grounding.js";
import { toProductCard } from "../response/render.js";
import { parseConstraints, type DetectedIntent } from "../understanding/nlu.js";
import { mergeConstraintsIntoState } from "../understanding/stateMerger.js";
import type { DirectInput } from "./input.js";

export async function recommend(
  input: DirectInput,
  intent: DetectedIntent,
  snapshot: CatalogSnapshot
): Promise<void> {
  const { draft, llmPlan } = input;
  const {
    ctx,
    state,
    rawMsg,
    toolExecutor,
    registry,
    actions,
    outcomes,
    productCards,
    knowledgeGaps,
    answerParts,
    addContactActionsOnce
  } = draft;
  if (intent.kind === "recommend") {
    const parsed = parseConstraints(rawMsg);
    const candidateState = structuredClone(state);
    const mergeRes = mergeConstraintsIntoState(candidateState, parsed, llmPlan);

    if (mergeRes.contradictions.length > 0) {
      const first = mergeRes.contradictions[0]!;
      answerParts.push(first.message);
      draft.followUp = {
        question: first.message,
        options: first.options
      };
      outcomes.push({
        intent: "recommend",
        result: "clarify",
        reason: first.kind,
        evidence_ids: []
      });
      return;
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
      draft.followUp = {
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
      return;
    }

    const searchCategory = state.category ?? parsed.category ?? null;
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
      const retryId = draft.nextActionId();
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
      return;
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
        const cardActionId = draft.nextActionId();
        actions.push({
          id: cardActionId,
          type: "open_product",
          product_id: cand.product.product_id,
          variant_id: cand.variant.variant_id
        });
        productCards.push(
          toProductCard(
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
        id: draft.nextActionId(),
        type: "browse_catalog"
      });
    }
  }
}
