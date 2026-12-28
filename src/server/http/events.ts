import { z } from "zod";
import { createRequestId } from "../../modules/chat/index.js";
import { hashSessionToken } from "../../modules/conversation/index.js";
import type { AppRuntime } from "../runtime.js";
import { extractBearerToken, readBoundedJson } from "./request.js";
import { withLunaCors } from "./cors.js";
import { jsonError } from "./errors.js";

type Dependencies = Pick<AppRuntime, "config" | "overrides"> & {
  conversations: Pick<AppRuntime["conversations"], "getActiveConversation">;
  interactions: Pick<AppRuntime["interactions"], "recordEvent">;
};

const eventRequestSchema = z
  .object({
    event_id: z.string().min(4).max(128),
    turn_id: z.string().min(1).max(128),
    event_type: z.enum([
      "contact_shown",
      "zalo_open_clicked",
      "number_copied",
      "question_copied",
      "product_clicked"
    ]),
    action_id: z.string().max(64).nullable(),
    config_version: z.string().max(64).nullable()
  })
  .strict();

export function createEventsHandler(runtime: Dependencies): (request: Request) => Promise<Response> {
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

    const validated = eventRequestSchema.safeParse(parsedBody.data);
    if (!validated.success) {
      return jsonError(requestId, 422, "INVALID_REQUEST", "Sự kiện widget không hợp lệ.", false);
    }

    try {
      const tokenHash = hashSessionToken(token, runtime.config.payloadHmacKey);
      const conv = await runtime.conversations.getActiveConversation(tokenHash, runtime.overrides?.now);
      if (!conv) {
        return jsonError(requestId, 401, "SESSION_EXPIRED", "Phiên đã hết hạn.", false);
      }

      const rec = await runtime.interactions.recordEvent({
        conversationId: conv.id,
        eventId: validated.data.event_id,
        turnId: validated.data.turn_id,
        eventType: validated.data.event_type,
        actionId: validated.data.action_id,
        configVersion: validated.data.config_version,
        now: runtime.overrides?.now
      });

      if (!rec.ok) {
        const status = rec.reason === "turn_not_found" ? 404 : 422;
        const code = rec.reason === "turn_not_found" ? "RESOURCE_UNAVAILABLE" : "INVALID_REQUEST";
        return jsonError(
          requestId,
          status,
          code,
          "Sự kiện không khớp với lượt chat hoặc hành động đã cấp.",
          false
        );
      }

      return Response.json(
        { request_id: requestId, recorded: true, deduplicated: rec.deduplicated },
        { status: 200 }
      );
    } catch {
      return jsonError(
        requestId,
        503,
        "SESSION_STORE_UNAVAILABLE",
        "Không thể ghi nhận sự kiện lúc này.",
        true
      );
    }
  });
}
