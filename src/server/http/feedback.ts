import { z } from "zod";
import { createRequestId } from "../../modules/chat/index.js";
import { hashSessionToken } from "../../modules/conversation/index.js";
import { redactPii } from "../../platform/privacy/index.js";
import type { AppRuntime } from "../runtime.js";
import { extractBearerToken, readBoundedJson } from "./request.js";
import { withLunaCors } from "./cors.js";
import { jsonError } from "./errors.js";

type Dependencies = Pick<AppRuntime, "config" | "overrides"> & {
  conversations: Pick<AppRuntime["conversations"], "getActiveConversation">;
  interactions: Pick<AppRuntime["interactions"], "saveFeedback">;
  catalogService: Pick<AppRuntime["catalogService"], "getKnownProductIds">;
};

const feedbackRequestSchema = z
  .object({
    turn_id: z.string().min(1).max(128),
    rating: z.enum(["helpful", "not_helpful"]),
    comment: z.string().max(500).nullable().optional()
  })
  .strict();

export function createFeedbackHandler(runtime: Dependencies): (request: Request) => Promise<Response> {
  return withLunaCors(runtime.config, { methods: ["POST"] }, async (request) => {
    const requestId = createRequestId();
    const token = extractBearerToken(request);
    if (!token) {
      return jsonError(requestId, 401, "SESSION_EXPIRED", "Phiên không hợp lệ.", false);
    }

    const parsedBody = await readBoundedJson(request, runtime.config.maxRequestBodyBytes);
    if (!parsedBody.ok) {
      return jsonError(requestId, parsedBody.status, parsedBody.code, parsedBody.message, false);
    }

    const validated = feedbackRequestSchema.safeParse(parsedBody.data);
    if (!validated.success) {
      return jsonError(requestId, 422, "INVALID_REQUEST", "Dữ liệu đánh giá không hợp lệ.", false);
    }

    try {
      const tokenHash = hashSessionToken(token, runtime.config.payloadHmacKey);
      const conv = await runtime.conversations.getActiveConversation(tokenHash, runtime.overrides?.now);
      if (!conv) {
        return jsonError(requestId, 401, "SESSION_EXPIRED", "Phiên đã hết hạn.", false);
      }

      const redactedComment = validated.data.comment
        ? redactPii(validated.data.comment, runtime.catalogService.getKnownProductIds()).redacted
        : null;

      const saved = await runtime.interactions.saveFeedback({
        conversationId: conv.id,
        turnId: validated.data.turn_id,
        rating: validated.data.rating,
        redactedComment,
        now: runtime.overrides?.now
      });

      if (!saved.ok) {
        return jsonError(
          requestId,
          404,
          "RESOURCE_UNAVAILABLE",
          "Không tìm thấy lượt chat phù hợp trong phiên hiện tại.",
          false
        );
      }

      return Response.json(
        { request_id: requestId, feedback_id: saved.feedbackId, saved: true },
        { status: 200 }
      );
    } catch {
      return jsonError(
        requestId,
        503,
        "SESSION_STORE_UNAVAILABLE",
        "Không thể lưu đánh giá lúc này.",
        true
      );
    }
  });
}
