import type { AppConfig } from "../../platform/config/index.js";

export interface CorsOptions {
  methods: string[];
  allowNoOrigin?: boolean;
}

export function getAllowedOrigins(config: AppConfig): Set<string> {
  const set = new Set<string>(config.allowedOrigins);
  if (config.appEnv !== "production") {
    for (const devOrigin of config.devAllowedOrigins) {
      set.add(devOrigin);
    }
  }
  return set;
}

export function buildBaseHeaders(origin: string | null, methods: string[]): Record<string, string> {
  const headers: Record<string, string> = {
    "Cache-Control": "private, no-store",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "strict-origin-when-cross-origin",
    Vary: "Origin"
  };
  if (origin) {
    headers["Access-Control-Allow-Origin"] = origin;
    headers["Access-Control-Allow-Methods"] = methods.join(", ");
    headers["Access-Control-Allow-Headers"] = "Authorization, Content-Type";
    headers["Access-Control-Max-Age"] = "600";
  }
  return headers;
}

export function withLunaCors(
  config: AppConfig,
  opts: CorsOptions,
  handler: (request: Request) => Promise<Response>
): (request: Request) => Promise<Response> {
  const allowedOrigins = getAllowedOrigins(config);
  const allowedMethods = Array.from(new Set([...opts.methods, "OPTIONS"]));

  return async (request: Request): Promise<Response> => {
    const origin = request.headers.get("Origin");

    if (origin) {
      if (!allowedOrigins.has(origin)) {
        return new Response(
          JSON.stringify({
            code: "ORIGIN_NOT_ALLOWED",
            message: "Nguồn truy cập không được phép.",
            retryable: false
          }),
          {
            status: 403,
            headers: {
              "Content-Type": "application/json; charset=utf-8",
              "Cache-Control": "private, no-store",
              "X-Content-Type-Options": "nosniff",
              Vary: "Origin"
            }
          }
        );
      }
    } else if (!opts.allowNoOrigin) {
      return new Response(
        JSON.stringify({
          code: "ORIGIN_REQUIRED",
          message: "Thiếu header Origin hợp lệ.",
          retryable: false
        }),
        {
          status: 403,
          headers: {
            "Content-Type": "application/json; charset=utf-8",
            "Cache-Control": "private, no-store",
            "X-Content-Type-Options": "nosniff",
            Vary: "Origin"
          }
        }
      );
    }

    const headers = buildBaseHeaders(origin, allowedMethods);

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers });
    }

    if (!opts.methods.includes(request.method)) {
      return Response.json(
        {
          code: "METHOD_NOT_ALLOWED",
          message: "Phương thức HTTP không được hỗ trợ.",
          retryable: false
        },
        { status: 405, headers }
      );
    }

    try {
      const response = await handler(request);
      const out = new Response(response.body, {
        status: response.status,
        statusText: response.statusText,
        headers: new Headers(response.headers)
      });
      for (const [key, value] of Object.entries(headers)) {
        out.headers.set(key, value);
      }
      return out;
    } catch {
      return Response.json(
        {
          code: "INTERNAL_ERROR",
          message: "Đã xảy ra lỗi hệ thống nội bộ. Bạn vui lòng thử lại sau.",
          retryable: true
        },
        { status: 500, headers }
      );
    }
  };
}
