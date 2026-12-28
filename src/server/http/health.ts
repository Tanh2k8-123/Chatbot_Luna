import type { AppRuntime } from "../runtime.js";
import { withLunaCors } from "./cors.js";

export function createHealthLiveHandler(
  runtime: Pick<AppRuntime, "config">
): (request: Request) => Promise<Response> {
  return withLunaCors(runtime.config, { methods: ["GET"], allowNoOrigin: true }, async () => {
    // Never return internal secrets, DB URLs or config details
    return Response.json({ status: "ok" }, { status: 200 });
  });
}

export function createHealthReadyHandler(
  runtime: Pick<AppRuntime, "config" | "ping">
): (request: Request) => Promise<Response> {
  return withLunaCors(runtime.config, { methods: ["GET"], allowNoOrigin: true }, async () => {
    // Lightweight DB ping only; NEVER invokes LLM!
    const dbOk = await runtime.ping();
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
  });
}
