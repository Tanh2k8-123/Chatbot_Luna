import { timingSafeEqual } from "node:crypto";
import type { Context } from "@netlify/functions";
import {
  createLokiSink,
  trackRequest,
  type Endpoint,
  type Sink
} from "../../platform/observability/index.js";

function isProbe(request: Request) {
  const secret = process.env.OBS_PROBE_KEY;
  const value = request.headers.get("x-luna-probe");
  if (!secret || secret.length < 32 || !value || value.length > 256) return false;
  const a = Buffer.from(secret),
    b = Buffer.from(value);
  return a.length === b.length && timingSafeEqual(a, b);
}

export function observe(endpoint: Endpoint, handler: (req: Request) => Promise<Response>) {
  return (request: Request, context?: Pick<Context, "waitUntil">): Promise<Response> => {
    const env = process.env;
    if (
      env.APP_ENV !== "production" ||
      env.SITE_NAME !== "tanhchatbot" ||
      env.CONTEXT !== "production" ||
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
      (work) => context?.waitUntil(work),
      isProbe(request),
      Boolean(sink)
    );
  };
}
