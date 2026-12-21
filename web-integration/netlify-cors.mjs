// Site B, server only. Wrap each POST handler, including its session and quota checks.
const store = "https://denhocluna.netlify.app";
export function withStoreCors(handler) {
  return async (request, context) => {
    if (request.headers.get("Origin") !== store) {
      return new Response(null, {status:403, headers:{"Vary":"Origin"}});
    }
    const headers = {
      "Access-Control-Allow-Origin": store,
      "Access-Control-Allow-Methods": "POST, OPTIONS",
      "Access-Control-Allow-Headers": "Authorization, Content-Type",
      "Cache-Control": "private, no-store",
      "Vary": "Origin"
    };
    if (request.method === "OPTIONS") return new Response(null, {status:204, headers});
    if (request.method !== "POST") return Response.json({code:"METHOD_NOT_ALLOWED"}, {status:405, headers});
    try {
      const response = await handler(request, context);
      const out = new Response(response.body, response);
      for (const [key, value] of Object.entries(headers)) out.headers.set(key, value);
      return out;
    } catch {
      return Response.json({code:"INTERNAL_ERROR"}, {status:500, headers});
    }
  };
}
