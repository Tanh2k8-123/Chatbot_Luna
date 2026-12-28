import { createRequestId } from "../../modules/chat/index.js";
import { generateSessionToken, hashSessionToken } from "../../modules/conversation/index.js";
import type { AppRuntime } from "../runtime.js";
import { extractBearerToken, extractClientIp, logSafeEvent } from "./request.js";
import { withLunaCors } from "./cors.js";
import { jsonError } from "./errors.js";

type Dependencies = Pick<AppRuntime, "config" | "overrides"> & {
  conversations: Pick<AppRuntime["conversations"], "createConversation" | "revokeConversation">;
  rateLimits: Pick<AppRuntime["rateLimits"], "checkRateLimit">;
};

export function createSessionsHandler(runtime: Dependencies): (request: Request) => Promise<Response> {
  return withLunaCors(runtime.config, { methods: ["POST", "DELETE"] }, async (request) => {
    const requestId = createRequestId();

    if (!runtime.config.payloadHmacKey) {
      return jsonError(
        requestId,
        503,
        "SESSION_STORE_UNAVAILABLE",
        "Cấu hình máy chủ phiên chưa sẵn sàng.",
        true
      );
    }

    if (request.method === "DELETE") {
      return revokeSessionInternal(runtime, request, requestId);
    }

    const ip = extractClientIp(request);
    try {
      const rl = await runtime.rateLimits.checkRateLimit(
        `sess_ip:${ip}`,
        runtime.config.sessionRateLimitPerMin
      );
      if (!rl.allowed) {
        return jsonError(
          requestId,
          429,
          "RATE_LIMITED",
          "Bạn thao tác hơi nhanh. Vui lòng thử lại sau ít giây.",
          true,
          rl.retryAfterSeconds
        );
      }

      const token = generateSessionToken();
      const tokenHash = hashSessionToken(token, runtime.config.payloadHmacKey);
      const created = await runtime.conversations.createConversation(
        tokenHash,
        runtime.config.sessionTtlHours,
        runtime.overrides?.now
      );

      logSafeEvent("session_created", { request_id: requestId, conversation_id: created.id });
      return Response.json(
        {
          request_id: requestId,
          conversation_id: created.id,
          session_token: token,
          expires_at: created.expiresAt
        },
        { status: 201 }
      );
    } catch {
      return jsonError(
        requestId,
        503,
        "SESSION_STORE_UNAVAILABLE",
        "Không thể khởi tạo phiên lúc này. Bạn vui lòng thử lại.",
        true
      );
    }
  });
}

async function revokeSessionInternal(
  runtime: Dependencies,
  request: Request,
  requestId: string
): Promise<Response> {
  const token = extractBearerToken(request);
  if (!token) {
    return jsonError(requestId, 401, "SESSION_EXPIRED", "Thiếu mã phiên hợp lệ.", false);
  }
  try {
    const tokenHash = hashSessionToken(token, runtime.config.payloadHmacKey);
    await runtime.conversations.revokeConversation(tokenHash, runtime.overrides?.now);
    logSafeEvent("session_revoked", { request_id: requestId });
    return Response.json({ request_id: requestId, revoked: true }, { status: 200 });
  } catch {
    return jsonError(
      requestId,
      503,
      "SESSION_STORE_UNAVAILABLE",
      "Không thể thu hồi phiên lúc này.",
      true
    );
  }
}

export function createSessionsCurrentHandler(
  runtime: Dependencies
): (request: Request) => Promise<Response> {
  return withLunaCors(runtime.config, { methods: ["DELETE"] }, async (request) => {
    const requestId = createRequestId();
    return revokeSessionInternal(runtime, request, requestId);
  });
}
