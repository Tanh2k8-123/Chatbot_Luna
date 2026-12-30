// Run from repository root with node --import tsx ops/monitoring/benchmark.mjs.
import assert from "node:assert/strict";
import { createAppRuntime } from "../../src/server/runtime.ts";
import { loadConfig } from "../../src/platform/config/index.ts";
import { createChatHandler, createSessionsHandler } from "../../src/server/http/index.ts";
import { createLokiSink, trackRequest } from "../../src/platform/observability/index.ts";

const config = loadConfig({
  APP_ENV: "test",
  CATALOG_MODE: "fixture",
  PGLITE_DATA_DIR: ":memory:",
  LLM_ENABLED: "false",
  CHAT_RATE_LIMIT_PER_SESSION_PER_MIN: "500",
  CHAT_RATE_LIMIT_PER_IP_PER_MIN: "500"
});
let exported = 0;
const sink = createLokiSink(
  {
    OBS_ENABLED: "true",
    LOKI_USER_ID: "1234",
    LOKI_WRITE_TOKEN: "mock",
    LOKI_PUSH_URL: "https://logs-test.grafana.net/loki/api/v1/push"
  },
  async (_url, init) => {
    const streams = JSON.parse(init.body).streams;
    assert.equal(JSON.parse(streams[0].values[0][1]).model_calls, 0);
    exported++;
    return new Response(null, { status: 204 });
  }
);
const failNetwork = async () => {
  throw new Error("Unexpected external call");
};
const app = await createAppRuntime({
  config,
  knowledgeDocs: [],
  contactConfig: null,
  fetchImpl: failNetwork,
  llmFetchImpl: failNetwork
});
try {
  const run = createChatHandler(app);
  const url = "https://site-b.invalid/";
  const headers = { Origin: "https://denhocluna.netlify.app", "Content-Type": "application/json" };
  const tokens = [];
  for (let i = 0; i < 2; i++) {
    const session = await createSessionsHandler(app)(new Request(url, { method: "POST", headers }));
    assert.equal(session.status, 201);
    tokens.push((await session.json()).session_token);
  }
  const times = [[], []];
  for (let i = 0; i < 120; i++) {
    const answers = [];
    const body = JSON.stringify({
      client_message_id: "obs-" + i,
      message: i % 2 ? "Xin chào" : "Tìm đèn học dưới 100k"
    });
    for (const mode of i % 2 ? [1, 0] : [0, 1]) {
      const tasks = [];
      const req = new Request(url, {
        method: "POST",
        headers: { ...headers, Authorization: "Bearer " + tokens[mode] },
        body
      });
      const start = performance.now();
      const r = mode
        ? await trackRequest(
            "chat",
            "POST",
            () => run(req),
            sink,
            (p) => tasks.push(p)
          )
        : await run(req);
      if (i >= 20) times[mode].push(performance.now() - start);
      assert.equal(r.status, 200);
      const result = await r.json();
      answers.push([result.status, result.answer, result.products, result.outcomes, result.citations]);
      await Promise.all(tasks);
    }
    assert.deepEqual(answers[0], answers[1]);
  }
  assert.equal(exported, 120);
  const [off, on] = times.map((t) => t.sort((a, b) => a - b)[94]);
  console.log(JSON.stringify({ samplesPerMode: 100, p95OffMs: off, p95OnMs: on, deltaMs: on - off }));
  assert.ok(on - off < 50);
} finally {
  await app.close();
}
