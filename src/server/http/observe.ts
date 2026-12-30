import { createHmac, timingSafeEqual } from "node:crypto";
import type { Context } from "@netlify/functions";
import {
  createLokiSink,
  trackRequest,
  type Endpoint,
  type Sink
} from "../../platform/observability/index.js";

// This marker affects metrics only. It never grants access or bypasses rate limits.
function isProbe(request: Request, endpoint: Endpoint) {
  const secret = process.env.OBS_PROBE_KEY;
  const value = request.headers.get("x-luna-probe");
  if (!secret || secret.length < 32 || !value || value.length > 80) return false;
  const parts = /^(\d{13})\.([a-f0-9]{64})$/.exec(value);
  if (!parts || Math.abs(Date.now() - Number(parts[1])) > 60_000) return false;
  const expected = createHmac("sha256", secret)
    .update([parts[1], request.method, endpoint].join(":"))
    .digest();
  return timingSafeEqual(expected, Buffer.from(parts[2]!, "hex"));
}

export function observe(endpoint: Endpoint, handler: (req: Request) => Promise<Response>) {
  return (request: Request, context?: Pick<Context, "waitUntil" | "deploy">): Promise<Response> => {
    const env = process.env;
    if (
      env.APP_ENV !== "production" ||
      env.SITE_NAME !== "tanhchatbot" ||
      context?.deploy?.context !== "production" ||
      context.deploy.published !== true ||
      !["local", "true"].includes(env.OBS_ENABLED ?? "")
    )
      return handler(request);

    // "local" writes to the existing Netlify log only.
    let sink: Sink | undefined;
    try {
      sink = createLokiSink(env);
    } catch {
      console.warn("luna_observation_configuration_invalid");
    }
    const local: Sink = async (name, events) => {
      for (const { event, fields } of events)
        console.log(JSON.stringify({ endpoint: name, event, ...fields }));
    };
    return trackRequest(
      endpoint,
      request.method,
      () => handler(request),
      sink ?? local,
      (work) => context.waitUntil(work),
      isProbe(request, endpoint),
      Boolean(sink)
    );
  };
}
