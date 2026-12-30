import { metrics } from "../../platform/observability/index.js";
export function jsonError(
  requestId: string,
  status: number,
  code: string,
  message: string,
  retryable: boolean,
  retryAfterSeconds?: number
): Response {
  metrics()?.error(code);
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
