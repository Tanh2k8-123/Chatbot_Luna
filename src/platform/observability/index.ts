import { AsyncLocalStorage } from "node:async_hooks";
import type { Event, Sink } from "./loki.js";
export { createLokiSink, type Sink, type Event } from "./loki.js";

export type Endpoint =
  | "chat"
  | "sessions"
  | "sessions-current"
  | "feedback"
  | "events"
  | "contact-config"
  | "health-live"
  | "health-ready";
type CatalogResult = "ok" | "timeout" | "source_error" | "stale_cache_blocked" | "deadline";
type Attempt = {
  stage: "analyze" | "synthesize" | "agent_step_1" | "agent_step_2";
  status:
    "ok" | "timeout" | "http_error" | "schema_error" | "quota_denied" | "circuit_open" | "exception";
  latency_ms: number;
  http_status?: number;
};
export interface Quota {
  day: string;
  reserved_requests: number;
  actual_requests: number;
  reserved_cost_usd: number;
  actual_cost_usd: number;
  actual_input_tokens: number;
  actual_output_tokens: number;
  unreconciled_count: number;
  dailyRequestLimit: number;
  dailyBudgetUsd: number;
}

const allowedErrors = new Set([
  "exception",
  "RATE_LIMITED",
  "SESSION_EXPIRED",
  "INVALID_REQUEST",
  "SESSION_STORE_UNAVAILABLE",
  "CATALOG_UNAVAILABLE",
  "TURN_TIMEOUT",
  "MODEL_UNAVAILABLE",
  "KNOWLEDGE_UNAVAILABLE",
  "CHAT_DISABLED",
  "MESSAGE_ID_CONFLICT",
  "TURN_IN_PROGRESS",
  "STALE_TURN",
  "RESOURCE_UNAVAILABLE"
]);
const safeNumber = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : 0);

class RequestStats {
  constructor(private readonly includeQuota: boolean) {}
  private readonly events: Event[] = [];
  private code = "none";
  private catalog: CatalogResult | "unused" = "unused";
  private agent = false;
  private fallback = "none";
  private replay = false;
  private retries = 0;
  private calls = 0;
  private snapshot?: () => Promise<Quota | null>;

  error(code: string) {
    this.code = allowedErrors.has(code) ? code : "other";
  }
  catalogResult(value: CatalogResult) {
    this.catalog = value;
  }
  catalogFetch(result: "ok" | "http" | "invalid" | "timeout" | "network", status: number, ms: number) {
    this.events.push({
      event: "catalog_fetch",
      fields: {
        result,
        http_status: safeNumber(status),
        duration_ms: Math.round(safeNumber(ms))
      }
    });
  }
  startAgent() {
    this.agent = true;
  }
  fallbackToDirect(reason: string) {
    // Reasons can include IDs, model text or untrusted arguments. Never copy them.
    this.fallback = /timeout/i.test(reason)
      ? "timeout"
      : /catalog|source/i.test(reason)
        ? "catalog"
        : /schema|invalid|constraint|mismatch|unverified|repeat/i.test(reason)
          ? "validation"
          : /model|quota|circuit/i.test(reason)
            ? "provider"
            : "other";
  }
  turn(replayed: boolean, retries: number) {
    this.replay = replayed;
    this.retries = safeNumber(retries);
  }
  attempt(a: Attempt, sent: boolean, snapshot?: () => Promise<Quota | null>) {
    if (sent) this.calls++;
    if (sent && snapshot) this.snapshot = snapshot;
    this.events.push({
      event: "llm_attempt",
      fields: {
        stage: a.stage,
        result: a.status,
        sent,
        http_status: safeNumber(a.http_status),
        duration_ms: Math.round(safeNumber(a.latency_ms))
      }
    });
  }
  async flush(
    sink: Sink,
    endpoint: Endpoint,
    method: string,
    status: number,
    duration: number,
    synthetic: boolean
  ) {
    const failed = status >= 500;
    this.events.unshift({
      event: "http_request",
      fields: {
        method: ["GET", "OPTIONS", "POST", "DELETE"].includes(method) ? method : "other",
        status,
        failed,
        code: this.code,
        duration_ms: Math.round(duration),
        replayed: this.replay,
        route: this.replay
          ? "replay"
          : this.fallback !== "none"
            ? "fallback"
            : this.agent
              ? "m2"
              : endpoint === "chat" && status === 200
                ? "m1"
                : "other",
        agent_started: this.agent,
        agent_fallback: this.fallback !== "none",
        fallback_group: this.fallback,
        model_calls: this.calls,
        model_retries: this.retries,
        catalog_needed: this.catalog !== "unused",
        catalog_result: this.catalog
      }
    });
    if (this.snapshot && this.includeQuota) {
      try {
        const q = await Promise.race([
          this.snapshot(),
          new Promise<never>((_, reject) => setTimeout(reject, 250).unref())
        ]);
        if (q && /^\d{4}-\d{2}-\d{2}$/.test(q.day)) {
          const fields: Event["fields"] = { day: q.day };
          for (const key of [
            "reserved_requests",
            "actual_requests",
            "reserved_cost_usd",
            "actual_cost_usd",
            "actual_input_tokens",
            "actual_output_tokens",
            "unreconciled_count"
          ] as const) {
            fields[key] = safeNumber(q[key]);
          }
          if (q.dailyRequestLimit > 0)
            fields.request_pct = (100 * q.reserved_requests) / q.dailyRequestLimit;
          if (q.dailyBudgetUsd > 0) fields.budget_pct = (100 * q.reserved_cost_usd) / q.dailyBudgetUsd;
          this.events.push({ event: "quota_snapshot", fields });
        }
      } catch {
        this.events[0]!.fields.quota_read_failed = true;
      }
    }
    for (const item of this.events) item.fields.synthetic = synthetic;
    await sink(endpoint, this.events);
  }
}

const requests = new AsyncLocalStorage<RequestStats>();
export const metrics = () => requests.getStore();

type Wait = (work: Promise<void>) => void;
export function trackRequest(
  endpoint: Endpoint,
  method: string,
  handle: () => Promise<Response>,
  sink: Sink,
  wait: Wait,
  synthetic = false,
  includeQuota = true
) {
  const stats = new RequestStats(includeQuota);
  return requests.run(stats, async () => {
    const start = performance.now();
    let status = 500;
    try {
      const response = await handle();
      status = response.status;
      return response;
    } catch (error) {
      stats.error("exception");
      throw error;
    } finally {
      const duration = performance.now() - start;
      const task = Promise.resolve()
        .then(() => stats.flush(sink, endpoint, method, status, duration, synthetic))
        .catch(() => {
          console.warn("luna_observation_failed");
        });
      try {
        wait(task);
      } catch {
        /* A platform hook must never affect the response. */
      }
    }
  });
}
