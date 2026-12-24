import { z } from "zod";
import { redactPii } from "../ai/privacy.js";
import { generateSessionToken, hashSessionToken } from "../db/repository.js";
import { createRequestId } from "../domain/chatEngine.js";
import { withLunaCors } from "./cors.js";
import {
  extractBearerToken,
  extractClientIp,
  logSafeEvent,
  readBoundedJson,
  type AppRuntime
} from "./runtime.js";

const chatRequestSchema = z
  .object({
    client_message_id: z.string().min(4).max(128),
    message: z.string().min(1).max(2000),
    last_list_turn_id: z.string().max(128).nullable().optional(),
    retry_of: z
      .object({
        turn_id: z.string().min(1).max(128),
        action_id: z.string().min(1).max(64)
      })
      .strict()
      .nullable()
      .optional(),
    page_context: z
      .object({
        product_id: z.string().max(64).nullable().optional(),
        variant_id: z.string().max(128).nullable().optional()
      })
      .strict()
      .nullable()
      .optional()
  })
  .strict();

const feedbackRequestSchema = z
  .object({
    turn_id: z.string().min(1).max(128),
    rating: z.enum(["helpful", "not_helpful"]),
    comment: z.string().max(500).nullable().optional()
  })
  .strict();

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

function jsonError(
  requestId: string,
  status: number,
  code: string,
  message: string,
  retryable: boolean,
  retryAfterSeconds?: number
): Response {
  const headers: Record<string, string> = {};
  if (retryAfterSeconds !== undefined) {
    headers["Retry-After"] = String(retryAfterSeconds);
  }
  return Response.json(
    {
      request_id: requestId,
      code,
      message,
      retryable,
      ...(retryAfterSeconds !== undefined ? { retry_after_seconds: retryAfterSeconds } : {})
    },
    { status, headers }
  );
}

export function createSessionsHandler(runtime: AppRuntime): (request: Request) => Promise<Response> {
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
      const rl = await runtime.repo.checkRateLimit(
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
      const created = await runtime.repo.createConversation(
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
  runtime: AppRuntime,
  request: Request,
  requestId: string
): Promise<Response> {
  const token = extractBearerToken(request);
  if (!token) {
    return jsonError(requestId, 401, "SESSION_EXPIRED", "Thiếu mã phiên hợp lệ.", false);
  }
  try {
    const tokenHash = hashSessionToken(token, runtime.config.payloadHmacKey);
    await runtime.repo.revokeConversation(tokenHash, runtime.overrides?.now);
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
  runtime: AppRuntime
): (request: Request) => Promise<Response> {
  return withLunaCors(runtime.config, { methods: ["DELETE"] }, async (request) => {
    const requestId = createRequestId();
    return revokeSessionInternal(runtime, request, requestId);
  });
}

export function createChatHandler(runtime: AppRuntime): (request: Request) => Promise<Response> {
  return withLunaCors(runtime.config, { methods: ["POST"] }, async (request) => {
    const requestId = createRequestId();
    const started = performance.now();

    const token = extractBearerToken(request);
    if (!token) {
      return jsonError(
        requestId,
        401,
        "SESSION_EXPIRED",
        "Phiên trò chuyện chưa được khởi tạo hoặc đã hết hạn.",
        false
      );
    }

    const parsedBody = await readBoundedJson(request, runtime.config.maxRequestBodyBytes);
    if (!parsedBody.ok) {
      return jsonError(requestId, parsedBody.status, parsedBody.code, parsedBody.message, false);
    }

    const validated = chatRequestSchema.safeParse(parsedBody.data);
    if (!validated.success) {
      return jsonError(
        requestId,
        422,
        "INVALID_REQUEST",
        "Dữ liệu tin nhắn không hợp lệ hoặc vượt quá 2.000 ký tự.",
        false
      );
    }

    if (validated.data.message.trim().length === 0 || validated.data.message.length > runtime.config.maxMessageChars) {
      return jsonError(
        requestId,
        422,
        "INVALID_REQUEST",
        `Tin nhắn cần từ 1 đến ${runtime.config.maxMessageChars} ký tự.`,
        false
      );
    }

    const tokenHash = hashSessionToken(token, runtime.config.payloadHmacKey);
    const ip = extractClientIp(request);

    try {
      const ipRl = await runtime.repo.checkRateLimit(
        `chat_ip:${ip}`,
        runtime.config.chatRateLimitPerIpPerMin,
        runtime.overrides?.now
      );
      if (!ipRl.allowed) {
        return jsonError(
          requestId,
          429,
          "RATE_LIMITED",
          "Hệ thống nhận quá nhiều yêu cầu từ mạng của bạn. Vui lòng thử lại sau.",
          true,
          ipRl.retryAfterSeconds
        );
      }

      const sessRl = await runtime.repo.checkRateLimit(
        `chat_sess:${tokenHash.slice(0, 24)}`,
        runtime.config.chatRateLimitPerSessionPerMin,
        runtime.overrides?.now
      );
      if (!sessRl.allowed) {
        return jsonError(
          requestId,
          429,
          "RATE_LIMITED",
          "Bạn gửi tin nhắn hơi nhanh. Vui lòng chờ giây lát rồi thử lại.",
          true,
          sessRl.retryAfterSeconds
        );
      }
    } catch {
      return jsonError(
        requestId,
        503,
        "SESSION_STORE_UNAVAILABLE",
        "Hệ thống lưu phiên tạm thời bận. Bạn thử lại với cùng tin nhắn nhé.",
        true
      );
    }

    const result = await runtime.engine.handleTurn({
      tokenHash,
      requestStartedMs: started,
      requestId,
      body: validated.data,
      overrides: runtime.overrides
    });

    logSafeEvent("chat_turn", {
      request_id: requestId,
      http_status: result.httpStatus,
      route: result.route,
      route_reason: result.metrics?.route_reason ?? result.route,
      stop_reason: result.metrics?.stop_reason ?? "completed",
      agent_fallback_reason: result.metrics?.agent_fallback_reason ?? null,
      peak_parallel_tools: result.metrics?.peak_parallel_tools ?? 0,
      dedup_blocked: result.metrics?.dedup_blocked ?? 0,
      unreconciled: result.usage.unreconciled,
      model_calls: result.modelCalls,
      model_retries: result.metrics?.model_retries ?? 0,
      tool_calls: result.metrics?.tool_calls ?? 0,
      source_reads: result.metrics?.source_reads ?? 0,
      input_tokens: result.usage.input_tokens,
      output_tokens: result.usage.output_tokens,
      latency_ms: Math.round(performance.now() - started),
      replayed: Boolean(result.replayed),
      ...(result.attempts.length > 0
        ? {
            llm_attempts: result.attempts.map((a) => ({
              stage: a.stage,
              attempt: a.attempt,
              status: a.status,
              http_status: a.http_status,
              finish_reason: a.finish_reason,
              latency_ms: a.latency_ms,
              error_summary: a.error_summary
            }))
          }
        : {})
    });

    const headers: Record<string, string> = {};
    // Only controlled labels and timings. Never expose provider text, credentials or user data.
    const route = result.route === "single_agent" ? "m2" :
      result.route === "single_agent_fallback_m1" ? "fallback" : result.replayed ? "replay" : "m1";
    headers["Server-Timing"] = [
      `luna;desc="${route}";dur=${Math.round(performance.now() - started)}`,
      ...result.attempts.map((a) => {
        const model = a.deepseek ? `-deepseek-${a.deepseek}` : "";
        const failure = a.status !== "schema_error" ? "" :
          a.finish_reason === "length" ? "-length" :
          a.error_summary === "json_parse_failed" ? "-json" :
          a.error_summary?.startsWith("zod(") ? "-validation" : "-format";
        return `${a.stage};desc="${a.status}${model}${failure}";dur=${a.latency_ms}`;
      })
    ].join(", ");
    if ("retry_after_seconds" in result.body && result.body.retry_after_seconds) {
      headers["Retry-After"] = String(result.body.retry_after_seconds);
    }
    if (runtime.config.appEnv === "staging" && result.attempts.length > 0) {
      const diag = result.attempts
        .map(
          (a) =>
            `${a.stage}#${a.attempt}:${a.status}:http=${a.http_status ?? "none"}:ms=${a.latency_ms}:in=${a.input_tokens ?? 0}:out=${a.output_tokens ?? 0}:${(a.error_summary ?? "ok").replace(/[^\x20-\x7E]/g, " ")}`
        )
        .join(" | ");
      headers["X-Luna-Llm-Diag"] = diag.slice(0, 350);
    }
    return Response.json(result.body, { status: result.httpStatus, headers });
  });
}

export function createFeedbackHandler(runtime: AppRuntime): (request: Request) => Promise<Response> {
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
      const conv = await runtime.repo.getActiveConversation(tokenHash, runtime.overrides?.now);
      if (!conv) {
        return jsonError(requestId, 401, "SESSION_EXPIRED", "Phiên đã hết hạn.", false);
      }

      const redactedComment = validated.data.comment
        ? redactPii(validated.data.comment, runtime.catalogService.getKnownProductIds()).redacted
        : null;

      const saved = await runtime.repo.saveFeedback({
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

export function createEventsHandler(runtime: AppRuntime): (request: Request) => Promise<Response> {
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
      const conv = await runtime.repo.getActiveConversation(tokenHash, runtime.overrides?.now);
      if (!conv) {
        return jsonError(requestId, 401, "SESSION_EXPIRED", "Phiên đã hết hạn.", false);
      }

      const rec = await runtime.repo.recordEvent({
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

export function createHealthLiveHandler(runtime: AppRuntime): (request: Request) => Promise<Response> {
  return withLunaCors(
    runtime.config,
    { methods: ["GET"], allowNoOrigin: true },
    async () => {
      // Never return internal secrets, DB URLs or config details
      return Response.json({ status: "ok" }, { status: 200 });
    }
  );
}

export function createHealthReadyHandler(runtime: AppRuntime): (request: Request) => Promise<Response> {
  return withLunaCors(
    runtime.config,
    { methods: ["GET"], allowNoOrigin: true },
    async () => {
      // Lightweight DB ping only; NEVER invokes LLM!
      const dbOk = await runtime.db.ping();
      const hmacOk = Boolean(runtime.config.payloadHmacKey);
      const ready = dbOk && hmacOk;
      return Response.json(
        {
          status: ready ? "ready" : "degraded",
          dependencies: {
            database: dbOk ? "ok" : "unavailable",
            chat_enabled: runtime.config.chatEnabled
          }
        },
        { status: ready ? 200 : 503 }
      );
    }
  );
}

export function createContactConfigHandler(
  runtime: AppRuntime
): (request: Request) => Promise<Response> {
  return withLunaCors(
    runtime.config,
    { methods: ["GET"], allowNoOrigin: true },
    async () => {
      const active = runtime.contactService.getActiveContact(runtime.overrides?.now);
      if (!active) {
        return Response.json({ enabled: false, version: null, contact: null }, { status: 200 });
      }
      return Response.json(
        {
          enabled: true,
          version: active.version,
          contact: {
            phone: active.phone,
            url: active.url,
            hours: active.hours
          }
        },
        { status: 200 }
      );
    }
  );
}
