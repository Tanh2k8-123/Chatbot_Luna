import { renderApprovedGeneralGuidance } from "../response/grounding.js";
import { renderPolicyText } from "../response/render.js";
import type { DetectedIntent } from "../understanding/nlu.js";
import type { DirectInput } from "./input.js";
import { applyPolicyOutcome, isAllowedKnowledgeTopic } from "./policy.js";

import type { CatalogSnapshot } from "../../../contracts/index.js";

export async function answerSupport(
  input: DirectInput,
  intent: DetectedIntent,
  snapshot: CatalogSnapshot | null
): Promise<void> {
  const { draft, config, llmPlan, targetProducts, targetVariants } = input;
  const {
    ctx,
    state,
    rawMsg,
    toolExecutor,
    registry,
    activeContact,
    actions,
    outcomes,
    knowledgeVersions,
    knowledgeGaps,
    answerParts,
    addContactActionsOnce
  } = draft;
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
    return;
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
    return;
  }

  if (intent.kind === "general_guidance") {
    if (config.generalGuidanceEnabled) {
      // ALWAYS render from shop-approved guidance templates (NEVER emit raw LLM general_tip prose!)
      const rendered = renderApprovedGeneralGuidance(rawMsg, llmPlan?.guidance_code);
      draft.generalGuidanceLabel = rendered.label;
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
    return;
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
    return;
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
        variant_id:
          targetVariants[0]?.variant_id ?? (targetProducts.length ? null : state.current_variant_id)
      },
      ctx,
      { allowDuplicate: true }
    );
    if (!toolRes.ok) {
      const retryId = draft.nextActionId();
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
      return;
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
      return;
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
      rawIssue: rawMsg
    });
    return;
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
      const retryId = draft.nextActionId();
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
      return;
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
    return;
  }
}
