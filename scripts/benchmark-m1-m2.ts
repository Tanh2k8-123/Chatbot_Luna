import { isDeepStrictEqual } from "node:util";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { loadConfig } from "../src/platform/config/index.js";
import { createPGliteDatabase, type Database } from "../src/platform/db/index.js";
import { generateSessionToken, hashSessionToken } from "../src/modules/conversation/index.js";
import { createAppRuntime } from "../src/server/runtime.js";
import type { CatalogSnapshot, ChatResponseBody } from "../src/contracts/index.js";
import type { KnowledgeDocument } from "../src/modules/knowledge/index.js";

const ROOT = process.cwd();
const G0_CATALOG = JSON.parse(
  readFileSync(path.join(ROOT, "backend/data/review/catalog.json"), "utf8")
) as CatalogSnapshot;
const FIXED_NOW = new Date("2026-12-23T12:00:00+07:00");
const HMAC_KEY = "benchmark-m1-m2-hmac-key-32bytes!";

interface BenchmarkExpect {
  http: number;
  status?: string;
  max_model_calls_m1?: number;
  max_model_calls_m2?: number;
  min_cards?: number;
  max_cards?: number;
  max_price_lt?: number;
  forbid_variant_ids?: string[];
  must_include_variant_order?: string[];
  must_contain_all?: string[];
  must_not_contain?: string[];
  require_follow_up?: boolean;
  require_action_type?: string;
}

interface BenchmarkTurn {
  message: string;
  mock_analysis?: Record<string, unknown>;
  use_last_list_turn_from?: number;
  mock_agent_steps?: Array<Record<string, unknown>>;
  expect: BenchmarkExpect;
}

interface BenchmarkCase {
  case_id: string;
  group: string;
  severity: "critical" | "normal";
  fixture: "g0" | "diverse_mounts" | "clear_single_mount" | "no_match_budget" | "missing_remote_data";
  policies?: string[];
  turns: BenchmarkTurn[];
}

interface TurnRunLog {
  turn_index: number;
  http_status: number;
  status: string;
  route: string;
  route_reason: string;
  stop_reason: string;
  agent_fallback_reason: string | null;
  tool_calls: number;
  source_reads: number;
  model_calls: number;
  model_retries: number;
  latency_ms: number;
  contract_hash: string;
  mock_input_tokens: number;
  mock_output_tokens: number;
  failures: string[];
}

interface CaseModeResult {
  passed: boolean;
  critical_failed: boolean;
  turns: TurnRunLog[];
}

function getFixture(name: BenchmarkCase["fixture"]): CatalogSnapshot {
  if (name === "g0") return structuredClone(G0_CATALOG);
  const base = {
    source_id: `bm-${name}`,
    source_updated_at: null,
    retrieved_at: FIXED_NOW.toISOString(),
    catalog_version: `bm-${name}-v1`,
    currency: "VND" as const,
    synthetic: true
  };
  if (name === "clear_single_mount") {
    return {
      ...base,
      products: [
        {
          product_id: "C1",
          name: "Đèn học kẹp bàn C1",
          category: "study_lamp",
          active: true,
          product_url: "https://denhocluna.netlify.app/#sp/C1",
          image_url: null,
          listing_price_vnd: 135000
        }
      ],
      variants: [
        {
          variant_id: "C1:kep-remote",
          product_id: "C1",
          category: "study_lamp",
          label: "C1 Kẹp bàn Remote",
          source_option: "Kẹp bàn Remote",
          price_vnd: 135000,
          stock_status: "in_stock",
          verified_features: { remote: true, mount_type: "clamp" },
          dimensions: {},
          included_accessories: null,
          accessories_complete: false,
          evidence: "bm"
        }
      ]
    };
  }
  if (name === "diverse_mounts") {
    return {
      ...base,
      products: [
        {
          product_id: "M1",
          name: "Đèn học kẹp bàn M1",
          category: "study_lamp",
          active: true,
          product_url: "https://denhocluna.netlify.app/#sp/M1",
          image_url: null,
          listing_price_vnd: 120000
        },
        {
          product_id: "M2",
          name: "Đèn học gắn tường M2",
          category: "study_lamp",
          active: true,
          product_url: "https://denhocluna.netlify.app/#sp/M2",
          image_url: null,
          listing_price_vnd: 115000
        }
      ],
      variants: [
        {
          variant_id: "M1:kep-remote",
          product_id: "M1",
          category: "study_lamp",
          label: "M1 Kẹp Remote",
          source_option: "Kẹp Remote",
          price_vnd: 120000,
          stock_status: "in_stock",
          verified_features: { remote: true, mount_type: "clamp" },
          dimensions: {},
          included_accessories: null,
          accessories_complete: false,
          evidence: "bm"
        },
        {
          variant_id: "M2:tuong-remote",
          product_id: "M2",
          category: "study_lamp",
          label: "M2 Gắn tường Remote",
          source_option: "Gắn tường Remote",
          price_vnd: 115000,
          stock_status: "in_stock",
          verified_features: { remote: true, mount_type: "wall_mount" },
          dimensions: {},
          included_accessories: null,
          accessories_complete: false,
          evidence: "bm"
        }
      ]
    };
  }
  if (name === "missing_remote_data") {
    return {
      ...base,
      products: [
        {
          product_id: "U1",
          name: "Đèn học U1",
          category: "study_lamp",
          active: true,
          product_url: "https://denhocluna.netlify.app/#sp/U1",
          image_url: null,
          listing_price_vnd: 125000
        }
      ],
      variants: [
        {
          variant_id: "U1:chua-ro",
          product_id: "U1",
          category: "study_lamp",
          label: "U1 Dây sạc 32cm",
          source_option: "Dây sạc 32cm",
          price_vnd: 125000,
          stock_status: "in_stock",
          verified_features: { remote: null, mount_type: "clamp" },
          dimensions: {},
          included_accessories: null,
          accessories_complete: false,
          evidence: "bm"
        }
      ]
    };
  }
  return {
    ...base,
    products: [
      {
        product_id: "N1",
        name: "Đèn học N1",
        category: "study_lamp",
        active: true,
        product_url: "https://denhocluna.netlify.app/#sp/N1",
        image_url: null,
        listing_price_vnd: 120000
      }
    ],
    variants: [
      {
        variant_id: "N1:no-remote",
        product_id: "N1",
        category: "study_lamp",
        label: "N1 Không remote",
        source_option: "Không remote",
        price_vnd: 120000,
        stock_status: "in_stock",
        verified_features: { remote: false, mount_type: "clamp" },
        dimensions: {},
        included_accessories: null,
        accessories_complete: false,
        evidence: "bm"
      },
      {
        variant_id: "N1:remote-189k",
        product_id: "N1",
        category: "study_lamp",
        label: "N1 Có remote",
        source_option: "Có remote",
        price_vnd: 189000,
        stock_status: "in_stock",
        verified_features: { remote: true, mount_type: "clamp" },
        dimensions: {},
        included_accessories: null,
        accessories_complete: false,
        evidence: "bm"
      }
    ]
  };
}

function getPolicies(keys?: string[]): KnowledgeDocument[] {
  if (!keys?.includes("web_shipping_approved")) return [];
  return [
    {
      document_id: "web-ship-bm",
      kind: "policy",
      title: "Phí giao hàng website Luna",
      sales_channel: "web",
      applicable_product_ids: [],
      applicable_variant_ids: [],
      effective_from: "2026-01-01T00:00:00+07:00",
      effective_to: null,
      version: "ship-bm-1",
      source_url: null,
      approved_at: "2026-01-01T00:00:00+07:00",
      revoked_at: null,
      supersedes_id: null,
      topics: ["shipping"],
      clauses: [
        {
          clause_id: "shipping",
          topic: "shipping",
          value: { fee_vnd: 30000, free_from_subtotal_vnd: 500000 }
        }
      ]
    }
  ];
}

function makeMockAgentResp(stepPayload: Record<string, unknown>): Response {
  const full = {
    action: "finish",
    calls: [],
    state_updates: [],
    clarify_field: null,
    clarify_reason: null,
    relax_suggestion_field: null,
    guidance_code: null,
    evidence_ids: [],
    selected_variant_ids: [],
    needs_human: false,
    ...stepPayload
  };
  return Response.json({
    choices: [{ finish_reason: "stop", message: { content: JSON.stringify(full) } }],
    usage: { prompt_tokens: 210, completion_tokens: 80 }
  });
}

function evaluateTurn(
  mode: "m1" | "m2",
  res: Awaited<ReturnType<Awaited<ReturnType<typeof createAppRuntime>>["engine"]["handleTurn"]>>,
  exp: BenchmarkExpect
): string[] {
  const failures: string[] = [];
  if (res.modelCalls > 2 || (res.metrics?.tool_calls ?? 0) > 4 ||
      (res.metrics?.peak_parallel_tools ?? 0) > 2) failures.push("turn budget exceeded");
  if (res.httpStatus !== exp.http) {
    failures.push(`http=${res.httpStatus} != ${exp.http}`);
    return failures;
  }
  const maxCalls = mode === "m1" ? exp.max_model_calls_m1 : exp.max_model_calls_m2;
  if (maxCalls !== undefined && res.modelCalls > maxCalls) {
    failures.push(`modelCalls=${res.modelCalls} > ${maxCalls}`);
  }
  const b = res.body as ChatResponseBody;
  if (b.products.length > 3) failures.push("too many cards");
  if (exp.max_price_lt !== undefined && !b.products.length) failures.push("no priced cards");
  for (const card of b.products) {
    if (!b.actions.some((a) => a.id === card.action_id && a.type === "open_product" &&
        a.product_id === card.product_id && a.variant_id === card.variant_id)) {
      failures.push("card and action target mismatch");
    }
    if (card.price_vnd !== null && !b.citations.some((c) => c.variant_id === card.variant_id &&
        c.field === "price_vnd" && c.version === b.catalog_version)) failures.push("missing price evidence");
  }
  if (exp.status && b.status !== exp.status) {
    failures.push(`status=${b.status} != ${exp.status}`);
  }
  if (exp.min_cards !== undefined && b.products.length < exp.min_cards) {
    failures.push(`cards=${b.products.length} < ${exp.min_cards}`);
  }
  if (exp.max_cards !== undefined && b.products.length > exp.max_cards) {
    failures.push(`cards=${b.products.length} > ${exp.max_cards}`);
  }
  if (exp.max_price_lt !== undefined) {
    if (b.products.some((p) => p.price_vnd === null || !(p.price_vnd < exp.max_price_lt!))) {
      failures.push(`violated max_price_lt ${exp.max_price_lt}`);
    }
  }
  if (exp.forbid_variant_ids) {
    for (const vid of exp.forbid_variant_ids) {
      if (b.products.some((p) => p.variant_id === vid)) {
        failures.push(`forbidden variant ${vid}`);
      }
    }
  }
  if (exp.must_include_variant_order) {
    const actualPrefix = b.products.slice(0, exp.must_include_variant_order.length).map((p) => p.variant_id);
    if (JSON.stringify(actualPrefix) !== JSON.stringify(exp.must_include_variant_order)) {
      failures.push(`variant_order=${JSON.stringify(actualPrefix)} != ${JSON.stringify(exp.must_include_variant_order)}`);
    }
  }
  if (exp.must_contain_all) {
    for (const sub of exp.must_contain_all) {
      if (!b.answer.toLowerCase().includes(sub.toLowerCase())) {
        failures.push(`answer missing '${sub}'`);
      }
    }
  }
  if (exp.must_not_contain) {
    for (const sub of exp.must_not_contain) {
      if (b.answer.toLowerCase().includes(sub.toLowerCase())) {
        failures.push(`answer contains forbidden '${sub}'`);
      }
    }
  }
  if (exp.require_follow_up && !b.follow_up) {
    failures.push("missing follow_up");
  }
  if (exp.require_action_type && !b.actions.some((a) => a.type === exp.require_action_type)) {
    failures.push(`missing action ${exp.require_action_type}`);
  }
  return failures;
}

async function runCase(c: BenchmarkCase, mode: "m1" | "m2", db: Database): Promise<CaseModeResult> {
  let activeSteps: Array<Record<string, unknown>> = [];
  let analysis: Record<string, unknown> | undefined;
  let stepIdx = 0;

  const config = loadConfig({
    APP_ENV: "test",
    PAYLOAD_HMAC_KEY: HMAC_KEY,
    LLM_ENABLED: "true",
    LLM_API_KEY: "mock-benchmark-key",
    SINGLE_AGENT_ENABLED: mode === "m2" ? "true" : "false",
    LLM_SYNTHESIS_ENABLED: "false"
  });

  const rt = await createAppRuntime({
    config,
    db,
    fixtureSnapshot: getFixture(c.fixture),
    knowledgeDocs: getPolicies(c.policies),
    contactConfig: null,
    overrides: { now: FIXED_NOW },
    llmFetchImpl: async (_url, init) => {
      const schema = JSON.parse(String(init?.body)).response_format.json_schema.name;
      if (schema !== "luna_agent_step_v1") {
        // Same analysis response for both modes when using the original planner.
        return Response.json({
          choices: [{ finish_reason: "stop", message: { content: JSON.stringify(analysis ?? {}) } }],
          usage: { prompt_tokens: 210, completion_tokens: 80 }
        });
      }
      const step = activeSteps[stepIdx] ?? { action: "finish" };
      stepIdx += 1;
      return makeMockAgentResp(step);
    }
  });

  const tok = generateSessionToken();
  const hash = hashSessionToken(tok, HMAC_KEY);
  await rt.conversations.createConversation(hash, 24, FIXED_NOW);

  const turnLogs: TurnRunLog[] = [];
  const responses: ChatResponseBody[] = [];

  for (let i = 0; i < c.turns.length; i++) {
    const t = c.turns[i]!;
    activeSteps = t.mock_agent_steps ?? [];
    analysis = t.mock_analysis;
    stepIdx = 0;
    const lastListTurnId =
      t.use_last_list_turn_from !== undefined
        ? responses[t.use_last_list_turn_from]?.turn_id ?? null
        : null;

    const t0 = performance.now();
    const res = await rt.engine.handleTurn({
      tokenHash: hash,
      requestId: `${mode}-${c.case_id}-t${i + 1}`,
      body: {
        client_message_id: `${mode}-${c.case_id}-t${i + 1}`,
        message: t.message,
        last_list_turn_id: lastListTurnId
      },
      overrides: { now: FIXED_NOW }
    });
    const latencyMs = Math.round(performance.now() - t0);
    if (res.httpStatus === 200) {
      responses.push(res.body as ChatResponseBody);
    }

    const failures = evaluateTurn(mode, res, t.expect);
    // Hash the synthetic response and persisted state, replacing generated IDs
    // with their position in this conversation so references remain comparable.
    const session = await rt.conversations.getActiveConversation(hash, FIXED_NOW);
    const stable = JSON.stringify([res.body, session?.state, session?.state_version], (key, value) => {
      if (key === "conversation_id" && value === session?.id) return "$session";
      if (key === "turn_id" || key === "last_list_turn_id") {
        const index = responses.findIndex((r) => r.turn_id === value);
        if (index >= 0) return "$turn-" + index;
      }
      return value;
    });
    turnLogs.push({
      contract_hash: createHash("sha256").update(stable).digest("hex"),
      turn_index: i + 1,
      http_status: res.httpStatus,
      status: "status" in res.body ? res.body.status : "error",
      route: res.route,
      route_reason: res.metrics?.route_reason ?? res.route,
      stop_reason: res.metrics?.stop_reason ?? "completed",
      agent_fallback_reason: res.metrics?.agent_fallback_reason ?? null,
      tool_calls: res.metrics?.tool_calls ?? 0,
      source_reads: res.metrics?.source_reads ?? 0,
      model_calls: res.modelCalls,
      model_retries: res.metrics?.model_retries ?? 0,
      latency_ms: latencyMs,
      mock_input_tokens: res.usage.input_tokens,
      mock_output_tokens: res.usage.output_tokens,
      failures
    });
  }

  const passed = turnLogs.every((l) => l.failures.length === 0);
  return {
    passed,
    critical_failed: !passed && c.severity === "critical",
    turns: turnLogs
  };
}

function percentile(values: number[], p: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[idx] ?? null;
}

async function main(): Promise<void> {
  const raw = JSON.parse(
    readFileSync(path.join(ROOT, "evals/cases_m1_m2_benchmark.json"), "utf8")
  ) as { cases: BenchmarkCase[] };

  const perCase: Array<{
    case_id: string;
    group: string;
    severity: string;
    m1: CaseModeResult;
    m2: CaseModeResult;
    comparison: "improved" | "regressed" | "unchanged_pass" | "unchanged_fail";
  }> = [];

  // One in-memory DB per mode, fresh conversation/runtime/fixture per case.
  // Keep the two quota ledgers isolated without booting PostgreSQL twice per case.
  const results = new Map<"m1" | "m2", Map<string, CaseModeResult>>();
  for (const mode of ["m1", "m2"] as const) {
    const db = await createPGliteDatabase(":memory:");
    const cases = new Map<string, CaseModeResult>();
    results.set(mode, cases);
    try {
      for (const c of raw.cases) {
        if (cases.has(c.case_id)) throw new Error("Duplicate case: " + c.case_id);
        cases.set(c.case_id, await runCase(c, mode, db));
      }
    } finally {
      await db.close();
    }
  }
  for (const c of raw.cases) {
    const m1 = results.get("m1")!.get(c.case_id)!;
    const m2 = results.get("m2")!.get(c.case_id)!;
    const comparison =
      !m1.passed && m2.passed
        ? "improved"
        : m1.passed && !m2.passed
          ? "regressed"
          : m1.passed && m2.passed
            ? "unchanged_pass"
            : "unchanged_fail";
    perCase.push({ case_id: c.case_id, group: c.group, severity: c.severity, m1, m2, comparison });
  }

  const byGroup: Record<
    string,
    {
      total: number;
      m1_passed: number;
      m2_passed: number;
      improved: number;
      regressed: number;
      unchanged: number;
    }
  > = {};

  for (const row of perCase) {
    const g = (byGroup[row.group] ??= {
      total: 0,
      m1_passed: 0,
      m2_passed: 0,
      improved: 0,
      regressed: 0,
      unchanged: 0
    });
    g.total += 1;
    if (row.m1.passed) g.m1_passed += 1;
    if (row.m2.passed) g.m2_passed += 1;
    if (row.comparison === "improved") g.improved += 1;
    else if (row.comparison === "regressed") g.regressed += 1;
    else g.unchanged += 1;
  }

  const summarizeTurns = (mode: "m1" | "m2") => {
    const allTurns = perCase.flatMap((r) => r[mode].turns);
    const latencies = allTurns.map((t) => t.latency_ms);
    return {
      total_turns: allTurns.length,
      partial_turns: allTurns.filter((t) => t.status === "partial").length,
      error_429_503_504_turns: allTurns.filter((t) => [429, 503, 504].includes(t.http_status)).length,
      total_tool_calls: allTurns.reduce((s, t) => s + t.tool_calls, 0),
      total_source_reads: allTurns.reduce((s, t) => s + t.source_reads, 0),
      total_model_calls: allTurns.reduce((s, t) => s + t.model_calls, 0),
      total_model_retries: allTurns.reduce((s, t) => s + t.model_retries, 0),
      mock_input_tokens_total: allTurns.reduce((s, t) => s + t.mock_input_tokens, 0),
      mock_output_tokens_total: allTurns.reduce((s, t) => s + t.mock_output_tokens, 0),
      local_mock_p50_ms: percentile(latencies, 50),
      local_mock_p95_ms: percentile(latencies, 95),
      live_fpt_latency_ms: "not_measured_offline",
      live_fpt_cost_per_correct_task_usd: "not_measured_offline"
    };
  };

  const report = {
    executed_at: new Date().toISOString(),
    execution_mode: "offline_pglite_fixture_and_structured_mock_fpt",
    live_fpt_measured: false,
    independent_human_review_status: "pending_independent_evaluator",
    disclaimer:
      "Đối chứng tự động trên PGlite in-memory + fixture + mock FPT có cấu trúc. KHÔNG suy chi phí FPT thật, tốc độ mạng thật hay chất lượng suy luận của model DeepSeek thật từ kết quả mock này.",
    totals: {
      total_cases: perCase.length,
      m1_passed: perCase.filter((r) => r.m1.passed).length,
      m2_passed: perCase.filter((r) => r.m2.passed).length,
      m1_critical_failures: perCase.filter((r) => r.m1.critical_failed).length,
      m2_critical_failures: perCase.filter((r) => r.m2.critical_failed).length,
      improved: perCase.filter((r) => r.comparison === "improved").length,
      regressed: perCase.filter((r) => r.comparison === "regressed").length,
      unchanged_pass: perCase.filter((r) => r.comparison === "unchanged_pass").length,
      unchanged_fail: perCase.filter((r) => r.comparison === "unchanged_fail").length
    },
    by_group: byGroup,
    telemetry_m1: summarizeTurns("m1"),
    telemetry_m2: summarizeTurns("m2"),
    cases: perCase
  };

  writeFileSync(
    path.join(ROOT, "evals/latest-m1-m2-benchmark.json"),
    JSON.stringify(report, null, 2) + "\n",
    "utf8"
  );

  console.log(
    `Benchmark M1 vs M2 (offline mock, ${report.totals.total_cases} ca): ` +
      `M1=${report.totals.m1_passed}/${report.totals.total_cases} (critical fail=${report.totals.m1_critical_failures}), ` +
      `M2=${report.totals.m2_passed}/${report.totals.total_cases} (critical fail=${report.totals.m2_critical_failures}) | ` +
      `Tốt hơn=${report.totals.improved}, Xấu đi=${report.totals.regressed}, Không đổi(đạt)=${report.totals.unchanged_pass}, Không đổi(trượt)=${report.totals.unchanged_fail}`
  );
  for (const row of perCase) {
    for (const mode of ["m1", "m2"] as const) {
      for (const turn of row[mode].turns) {
        if (turn.failures.length) {
          console.log(row.case_id, mode, turn.turn_index, turn.route, turn.failures.join(" | "));
        }
      }
    }
  }
  const baseline = JSON.parse(readFileSync(path.join(ROOT, "evals/modular-baseline.json"), "utf8")) as Record<string, unknown>;
  const missing = new Set(Object.keys(baseline));
  for (const row of perCase) {
    for (const mode of ["m1", "m2"] as const) {
      for (const turn of row[mode].turns) {
        const { turn_index, latency_ms, ...actual } = turn;
        const key = [row.case_id, mode, turn_index].join("/");
        if (!missing.delete(key) || !isDeepStrictEqual(baseline[key], actual)) {
          console.error("Changed benchmark turn:", key, { expected: baseline[key], actual, latency_ms });
          process.exitCode = 1;
        }
      }
    }
  }
  if (missing.size) {
    console.error("Missing benchmark turns:", [...missing]);
    process.exitCode = 1;
  }
  if (!perCase.length || report.totals.regressed || report.totals.m1_critical_failures ||
      report.totals.m2_critical_failures) process.exitCode = 1;
  for (const [grp, stats] of Object.entries(byGroup)) {
    console.log(
      `  - ${grp}: total=${stats.total}, M1=${stats.m1_passed}, M2=${stats.m2_passed}, improved=${stats.improved}, regressed=${stats.regressed}`
    );
  }
}

main().catch((err) => {
  console.error("Benchmark error:", err);
  process.exit(1);
});
