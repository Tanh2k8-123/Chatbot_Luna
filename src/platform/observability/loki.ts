export type EventName = "http_request" | "catalog_fetch" | "llm_attempt" | "quota_snapshot" | "release";
export interface Event {
  event: EventName;
  fields: Record<string, string | number | boolean>;
}

export type Sink = (endpoint: string, events: Event[]) => Promise<void>;

// Separate application and CI credentials, both scoped to logs:write.
export function createLokiSink(env: NodeJS.ProcessEnv, send: typeof fetch = fetch): Sink | undefined {
  if (env.OBS_ENABLED !== "true") return;
  const url = env.LOKI_PUSH_URL ?? "";
  const user = env.LOKI_USER_ID ?? "";
  const token = env.LOKI_WRITE_TOKEN ?? "";
  if (
    !/^https:\/\/logs-[a-z0-9-]+\.grafana\.net\/loki\/api\/v1\/push$/.test(url) ||
    !/^\d+$/.test(user) ||
    !token.trim()
  )
    throw new Error("Invalid Loki configuration");

  const authorization = "Basic " + Buffer.from(user + ":" + token).toString("base64");
  return async (endpoint, events) => {
    const now = BigInt(Date.now()) * 1000000n;
    const streams = events.map(({ event, fields }, i) => ({
      stream: { service: "luna-chatbot", env: "production", event, endpoint },
      values: [[String(now + BigInt(i)), JSON.stringify(fields)]]
    }));
    const body = JSON.stringify({ streams });
    if (Buffer.byteLength(body) > 8192) throw new Error("Oversized event batch");
    const result = await send(url, {
      method: "POST",
      body,
      redirect: "error",
      signal: AbortSignal.timeout(1000),
      headers: { "Content-Type": "application/json", Authorization: authorization }
    });
    if (!result.ok) throw new Error("Loki rejected batch");
  };
}
