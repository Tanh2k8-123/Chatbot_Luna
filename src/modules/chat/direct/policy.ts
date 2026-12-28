import type { TurnOutcome } from "../../../contracts/index.js";
import type { SearchKnowledgeResult } from "../../knowledge/index.js";
import type { KnowledgeGapItem } from "../response/draft.js";
import type { EvidenceRegistry } from "../response/grounding.js";
import { renderPolicyText } from "../response/render.js";
import { ALLOWED_KNOWLEDGE_TOPICS } from "../tools/readOnly.js";

export function isAllowedKnowledgeTopic(
  topic: string
): topic is (typeof ALLOWED_KNOWLEDGE_TOPICS)[number] {
  return (ALLOWED_KNOWLEDGE_TOPICS as readonly string[]).includes(topic);
}

export function applyPolicyOutcome(params: {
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
