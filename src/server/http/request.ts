import { stripSensitiveFromLog } from "../../platform/privacy/index.js";

export function extractBearerToken(request: Request): string | null {
  const auth = request.headers.get("Authorization") ?? "";
  const match = /^Bearer\s+(\S+)$/i.exec(auth.trim());
  return match?.[1] ?? null;
}

export function extractClientIp(request: Request): string {
  const netlifyIp = request.headers.get("x-nf-client-connection-ip");
  if (netlifyIp) return netlifyIp.trim();
  const forwarded = request.headers.get("x-forwarded-for");
  if (forwarded) return forwarded.split(",")[0]?.trim() || "unknown";
  return "127.0.0.1";
}

export async function readBoundedJson(
  request: Request,
  maxBytes: number
): Promise<{ ok: true; data: unknown } | { ok: false; status: number; code: string; message: string }> {
  const contentLength = request.headers.get("content-length");
  if (contentLength && Number.parseInt(contentLength, 10) > maxBytes) {
    return {
      ok: false,
      status: 413,
      code: "INVALID_REQUEST",
      message: "Dữ liệu gửi lên vượt quá giới hạn 16 KB."
    };
  }
  const buf = await request.arrayBuffer();
  if (buf.byteLength > maxBytes) {
    return {
      ok: false,
      status: 413,
      code: "INVALID_REQUEST",
      message: "Dữ liệu gửi lên vượt quá giới hạn 16 KB."
    };
  }
  if (buf.byteLength === 0) {
    return { ok: true, data: {} };
  }
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(buf);
    return { ok: true, data: JSON.parse(text) };
  } catch {
    return {
      ok: false,
      status: 400,
      code: "INVALID_REQUEST",
      message: "Nội dung JSON không hợp lệ."
    };
  }
}

export function logSafeEvent(event: string, fields: Record<string, unknown>): void {
  if (process.env.NODE_ENV === "test" || process.env.APP_ENV === "test") return;
  const payload = stripSensitiveFromLog({
    ts: new Date().toISOString(),
    event,
    ...fields
  });
  console.log(JSON.stringify(payload));
}
