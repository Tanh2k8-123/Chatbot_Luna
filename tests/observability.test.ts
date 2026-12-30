import { createHmac } from "node:crypto";
import { notify } from "../scripts/notify-release.js";
import { afterEach, expect, it, vi } from "vitest";
import {
  createLokiSink,
  metrics,
  trackRequest,
  type Event,
  type Sink
} from "../src/platform/observability/index.js";
import { loadConfig } from "../src/platform/config/index.js";
import { createCatalog, loadFreshnessConfig } from "../src/modules/catalog/index.js";
import { TurnContext } from "../src/modules/chat/context/turnContext.js";
import { FptDeepSeekClient } from "../src/platform/llm/client.js";
import { observe } from "../src/server/http/observe.js";
import { jsonError } from "../src/server/http/errors.js";

const env = {
  APP_ENV: "production",
  SITE_NAME: "tanhchatbot",
  OBS_ENABLED: "true",
  LOKI_USER_ID: "1234567",
  LOKI_WRITE_TOKEN: "fake-write-only-key",
  LOKI_PUSH_URL: "https://logs-prod-test.grafana.net/loki/api/v1/push"
};
const deploy = { id: "test", context: "production", published: true };
const secret = "private-token-0900000000@example.invalid";
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

async function capture(handle: () => Promise<Response>) {
  const events: Event[] = [];
  const tasks: Promise<void>[] = [];
  const response = await trackRequest(
    "chat",
    "POST",
    handle,
    async (_, batch) => {
      events.push(...batch);
    },
    (task) => tasks.push(task)
  );
  await Promise.all(tasks);
  return { events, response };
}

it("one result per request including early errors, with isolated request state", async () => {
  const cases = [
    [401, "SESSION_EXPIRED"],
    [422, "INVALID_REQUEST"],
    [429, "RATE_LIMITED"],
    [503, "SESSION_STORE_UNAVAILABLE"]
  ] as const;
  await Promise.all(
    cases.map(async ([status, code]) => {
      const { events, response } = await capture(async () => {
        const r = jsonError(secret, status, code, secret, false);
        await new Promise((resolve) => setTimeout(resolve, 5));
        return r;
      });
      expect(events).toHaveLength(1);
      expect(response.status).toBe(status);
      expect(events[0]?.fields).toMatchObject({ code, status, failed: status >= 500 });
      expect(JSON.stringify(events)).not.toContain(secret);
    })
  );
  expect(metrics()).toBeUndefined();
});

it("records an exception once and preserves the thrown error", async () => {
  const events: Event[] = [];
  const tasks: Promise<void>[] = [];
  await expect(
    trackRequest(
      "chat",
      "POST",
      async () => {
        throw new Error(secret);
      },
      async (_, batch) => {
        events.push(...batch);
      },
      (p) => tasks.push(p)
    )
  ).rejects.toThrow(secret);
  await Promise.all(tasks);
  expect(events).toHaveLength(1);
  expect(events[0]?.fields).toMatchObject({ failed: true, status: 500, code: "exception" });
  expect(JSON.stringify(events)).not.toContain(secret);
});

it("coalesces concurrent catalog failures and records one actual GET", async () => {
  const config = loadConfig({ APP_ENV: "test", CATALOG_MODE: "live" });
  for (const result of ["timeout", "invalid", "http", "network"]) {
    const get = vi.fn(async () => {
      if (result === "timeout") throw new DOMException(secret, "TimeoutError");
      if (result === "network") throw new Error(secret);
      return Response.json({ invalid: secret }, { status: result === "http" ? 503 : 200 });
    });
    const catalogService = createCatalog(
      config,
      loadFreshnessConfig(config.sourceFreshnessConfig),
      undefined,
      get
    );
    const ctx = new TurnContext({
      config,
      catalogService,
      requestId: secret,
      turnId: secret,
      conversationId: secret,
      attemptId: secret,
      now: new Date()
    });
    const { events } = await capture(async () => {
      await Promise.all([ctx.loadCatalogSnapshot(), ctx.loadCatalogSnapshot()]);
      return Response.json({ status: "partial" });
    });
    expect(get).toHaveBeenCalledTimes(1);
    expect(events).toHaveLength(2);
    expect(events[0]?.fields).toMatchObject({
      status: 200,
      catalog_needed: true,
      catalog_result: result === "timeout" ? "timeout" : "source_error"
    });
    expect(events[1]).toMatchObject({ event: "catalog_fetch", fields: { result } });
    expect(JSON.stringify(events)).not.toContain(secret);
  }
});

it("separates FPT 429 and a circuit block and reads the ledger once", async () => {
  const fetchImpl = vi.fn(
    async () => new Response(secret, { status: 429, headers: { "Retry-After": "15" } })
  );
  const snapshot = vi.fn(async () => ({
    day: "2026-12-30",
    reserved_requests: 8,
    actual_requests: 6,
    reserved_cost_usd: 0.95,
    actual_cost_usd: 0.85,
    actual_input_tokens: 40,
    actual_output_tokens: 40,
    unreconciled_count: 1,
    dailyRequestLimit: 10,
    dailyBudgetUsd: 1,
    extra: secret
  }));
  const model = new FptDeepSeekClient({
    config: loadConfig({ APP_ENV: "test", LLM_ENABLED: "true", LLM_API_KEY: secret }),
    fetchImpl,
    quotaSnapshot: snapshot
  });
  const { events } = await capture(async () => {
    metrics()?.startAgent();
    for (const attemptNumber of [1, 2])
      await model.analyze({
        attemptNumber,
        remainingMs: 3000,
        redactedMessage: secret,
        recentTurns: [],
        minimalState: {}
      });
    metrics()?.fallbackToDirect("invalid_variant:" + secret);
    return Response.json({});
  });
  expect(events[0]?.fields).toMatchObject({
    route: "fallback",
    model_calls: 1,
    fallback_group: "validation"
  });
  expect(events[1]?.fields).toMatchObject({ sent: true, http_status: 429 });
  expect(events[2]?.fields).toMatchObject({ sent: false, result: "circuit_open" });
  expect(events[3]?.fields).toMatchObject({ request_pct: 80, budget_pct: 95, unreconciled_count: 1 });
  expect(snapshot).toHaveBeenCalledTimes(1);
  expect(fetchImpl).toHaveBeenCalledTimes(1);
  expect(JSON.stringify(events)).not.toContain(secret);
});

it("rejects unsafe URLs, bounds the payload, and sends no credentials in the body", async () => {
  for (const url of [
    "http://logs-test.grafana.net/loki/api/v1/push",
    "https://logs-a.grafana.net.attacker.invalid/loki/api/v1/push",
    env.LOKI_PUSH_URL + "?foo"
  ]) {
    expect(() => createLokiSink({ ...env, LOKI_PUSH_URL: url })).toThrow();
  }
  expect(createLokiSink({ ...env, OBS_ENABLED: "false" })).toBeUndefined();
  const sender = vi.fn(
    async (_url: unknown, _options?: RequestInit) => new Response(null, { status: 204 })
  );
  const sink = createLokiSink(env, sender)!;
  const event: Event = { event: "http_request", fields: { code: "none" } };
  await sink("chat", [event]);
  const init = sender.mock.calls[0]![1]!;
  expect(init.redirect).toBe("error");
  expect(String(init.body)).not.toContain(env.LOKI_WRITE_TOKEN);
  expect(JSON.parse(String(init.body)).streams[0].stream).toEqual({
    env: "production",
    service: "luna-chatbot",
    event: "http_request",
    endpoint: "chat"
  });
  await expect(sink("chat", Array(100).fill(event))).rejects.toThrow("Oversized");
  expect(sender).toHaveBeenCalledTimes(1);
});

it("keeps production separate, validates the synthetic marker and drops request content", async () => {
  for (const [k, v] of Object.entries(env)) vi.stubEnv(k, v);
  vi.stubEnv("OBS_PROBE_KEY", secret);
  const send = vi.fn(async (_url: unknown, _init?: RequestInit) => new Response(null, { status: 204 }));
  vi.stubGlobal("fetch", send);
  const run = observe("chat", async () => {
    metrics()?.turn(true, 0);
    return Response.json({ user: secret });
  });
  const sign = (at: number, name: string) =>
    at + "." + createHmac("sha256", secret).update([at, "POST", name].join(":")).digest("hex");
  const valid = sign(Date.now(), "chat");
  for (const marker of ["forged", secret, sign(Date.now() - 61_000,"chat"), sign(Date.now(),"events"), valid]) {
    const waits: Promise<unknown>[] = [];
    const response = await run(
      new Request("https://test.invalid/?q=" + secret, {
        method: "POST",
        headers: { Authorization: secret, "x-luna-probe": marker },
        body: secret
      }),
      {
        deploy,
        waitUntil: (p) => {
          waits.push(p);
        }
      }
    );
    await Promise.all(waits);
    expect(response.status).toBe(200);
    const body = String(send.mock.lastCall![1]!.body);
    expect(body).not.toContain(secret);
    expect(JSON.parse(JSON.parse(body).streams[0].values[0][1])).toMatchObject({
      route: "replay",
      synthetic: marker === valid
    });
  }
  // Even an inherited production env flag cannot opt an unpublished deploy in.
  vi.stubEnv("CONTEXT", "production");
  const request = new Request("https://test.invalid/");
  await run(request);
  const waitUntil = vi.fn();
  await run(request, { deploy: { ...deploy, context: "deploy-preview" }, waitUntil });
  await run(request, { deploy: { ...deploy, published: false }, waitUntil });
  expect(waitUntil).not.toHaveBeenCalled();
  expect(send).toHaveBeenCalledTimes(5);
});

it("never blocks on telemetry or turns a sink failure into a customer failure", async () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  let finish!: () => void;
  const gate = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const waits: Promise<void>[] = [];
  const pending: Sink = async () => {
    await gate;
    throw new Error(secret);
  };
  const response = await trackRequest(
    "chat",
    "POST",
    async () => new Response("ok"),
    pending,
    (p) => waits.push(p)
  );
  expect(await response.text()).toBe("ok");
  finish();
  await Promise.all(waits);
  expect(warn).toHaveBeenCalledWith("luna_observation_failed");
  expect(JSON.stringify(warn.mock.calls)).not.toContain(secret);
  for (const status of [429, 500]) {
    const failed = createLokiSink(env, async () => new Response("", { status }))!;
    const result = await trackRequest(
      "chat",
      "POST",
      async () => new Response("ok"),
      failed,
      (p) => waits.push(p)
    );
    expect(result.status).toBe(200);
  }
  await Promise.all(waits);
});

it("skips quota reads for pre-send blocks and handles an unavailable quota store", async () => {
  const lookup = vi.fn(async () => {
    throw new Error(secret);
  });
  const event = { stage: "analyze" as const, status: "quota_denied" as const, latency_ms: 1 };
  const denied = await capture(async () => {
    metrics()?.attempt(event, false, lookup);
    return new Response("");
  });
  expect(lookup).not.toHaveBeenCalled();
  expect(denied.events[1]?.fields.sent).toBe(false);
  const lost = await capture(async () => {
    metrics()?.attempt({ ...event, status: "ok" }, true, lookup);
    return new Response("");
  });
  expect(lookup).toHaveBeenCalledTimes(1);
  expect(lost.events[0]?.fields.quota_read_failed).toBe(true);
  expect(lost.response.status).toBe(200);
  expect(JSON.stringify(lost.events)).not.toContain(secret);
});

it("ignores disabled instrumentation and prevents cross-request leakage during concurrent errors", async () => {
  const run = observe("feedback", async () => Response.json({ ok: true }));
  for (const [k, v] of Object.entries(env)) vi.stubEnv(k, v);
  const waitUntil = vi.fn();
  vi.stubEnv("OBS_ENABLED", "false");
  await run(new Request("https://test.invalid/"), { deploy, waitUntil });
  expect(waitUntil).not.toHaveBeenCalled();
  const response = await capture(async () => new Response("", { status: 403 }));
  expect(response.events).toHaveLength(1);
  expect(response.events[0]?.fields).toMatchObject({ status: 403, code: "none" });
});

it("Loki timeout is bounded and does not change the customer response", async () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const send = vi.fn(
    async (_url: unknown, init?: RequestInit) =>
      new Promise<Response>((_, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new Error(secret)), { once: true });
      })
  );
  const tasks: Promise<void>[] = [];
  const response = await trackRequest(
    "health-live",
    "GET",
    async () => Response.json({ status: "ok" }),
    createLokiSink(env, send)!,
    (p) => tasks.push(p)
  );
  expect(response.status).toBe(200);
  expect(warn).not.toHaveBeenCalled();
  await Promise.all(tasks);
  expect(warn).toHaveBeenCalledTimes(1);
  expect(send).toHaveBeenCalledTimes(1);
});

it("only reports sanitized main push outcomes and distinguishes skipped and degraded releases", async () => {
  const outcomes: string[] = [];
  const send: typeof fetch = async (_url, init) => {
    const fields = JSON.parse(JSON.parse(String(init?.body)).streams[0].values[0][1]);
    outcomes.push(fields.outcome);
    return new Response(null, { status: 204 });
  };
  const base = {
    ...env,
    GITHUB_EVENT_NAME: "push",
    GITHUB_REF: "refs/heads/main",
    GITHUB_REPOSITORY: "Tanh2k8-123/Chatbot_Luna",
    GITHUB_SHA: "a".repeat(40),
    GITHUB_RUN_ID: "3",
    OFFLINE_RESULT: "success",
    E2E_RESULT: "success",
    DEPLOY_RESULT: "success",
    RELEASE_STATE: "verified"
  };
  await notify({ ...base, GITHUB_EVENT_NAME: "pull_request" }, send);
  await notify({ ...base, GITHUB_REF: "refs/heads/feat/test" }, send);
  await notify(base, send);
  await notify({ ...base, RELEASE_STATE: "degraded" }, send);
  await notify({ ...base, DEPLOY_RESULT: "skipped" }, send);
  await notify({ ...base, DEPLOY_RESULT: "skipped", OFFLINE_RESULT: "failure" }, send);
  await notify({ ...base, RELEASE_STATE: secret }, send);
  expect(outcomes).toEqual(["verified", "degraded", "skipped", "failed", "failed"]);
});
