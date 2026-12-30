import { metrics } from "../../platform/observability/index.js";
import { z } from "zod";
import { createRequestId } from "../../modules/chat/index.js";
import { hashSessionToken } from "../../modules/conversation/index.js";
import type { AppRuntime } from "../runtime.js";
import { extractBearerToken, extractClientIp, logSafeEvent, readBoundedJson } from "./request.js";
import { withLunaCors } from "./cors.js";
import { jsonError } from "./errors.js";

type Dependencies = Pick<AppRuntime, "config" | "overrides"> & {
  engine: Pick<AppRuntime["engine"], "handleTurn">;
  rateLimits: Pick<AppRuntime["rateLimits"], "checkRateLimit">;
};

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

export function createChatHandler(runtime: Dependencies): (request: Request) => Promise<Response> {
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

    if (
      validated.data.message.trim().length === 0 ||
      validated.data.message.length > runtime.config.maxMessageChars
    ) {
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
      const ipRl = await runtime.rateLimits.checkRateLimit(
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

      const sessRl = await runtime.rateLimits.checkRateLimit(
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

    metrics()?.turn(Boolean(result.replayed), result.metrics?.model_retries ?? 0);
    if ("code" in result.body) metrics()?.error(result.body.code);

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
    const route =
      result.route === "single_agent"
        ? "m2"
        : result.route === "single_agent_fallback_m1"
          ? "fallback"
          : result.replayed
            ? "replay"
            : "m1";
    headers["Server-Timing"] = [
      `luna;desc="${route}";dur=${Math.round(performance.now() - started)}`,
      ...result.attempts.map((a) => {
        const model = a.deepseek ? `-deepseek-${a.deepseek}` : "";
        const failure =
          a.status !== "schema_error"
            ? ""
            : a.finish_reason === "length"
              ? "-length"
              : a.error_summary === "json_parse_failed"
                ? "-json"
                : a.error_summary?.startsWith("zod(")
                  ? "-validation"
                  : "-format";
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
