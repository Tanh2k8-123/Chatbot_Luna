import type { SearchKnowledgeResult } from "../../knowledge/index.js";
import type { Draft } from "../response/draft.js";
import { renderPolicyText } from "../response/render.js";
import type { DetectedIntent } from "../understanding/nlu.js";

// These routes finish before catalog loading or model calls.
export async function matchPriorityIntent(draft: Draft, initialIntents: DetectedIntent[]) {
  const {
    ctx,
    toolExecutor,
    registry,
    activeContact,
    outcomes,
    knowledgeVersions,
    knowledgeGaps,
    answerParts,
    addContactActionsOnce
  } = draft;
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
    return { contactVersion: activeContact?.version ?? null };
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
    return { contactVersion: activeContact?.version ?? null };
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
    draft.followUp = {
      question: "Bạn đang quan tâm nhóm sản phẩm nào?",
      options: ["Đèn học dưới 150k", "Đèn học có remote", "Đèn ngủ"]
    };
    return { contactVersion: null };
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
    return { contactVersion: null };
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
    return { contactVersion: null };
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
    return { contactVersion: activeContact?.version ?? null };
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
    addContactActionsOnce("Nhờ shop kiểm tra giúp thời gian giao hàng dự kiến đến khu vực của mình.");
    return { contactVersion: activeContact?.version ?? null };
  }

  if (initialIntents.length === 1 && initialIntents[0]?.kind === "medical_or_safety_guarantee") {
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
    return { contactVersion: null };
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
    return { contactVersion: activeContact?.version ?? null };
  }

  return null;
}
