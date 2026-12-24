import { z } from "zod";

export const DEFAULT_CATALOG_SOURCE =
  "https://script.google.com/macros/s/AKfycbyAYABPP5JZS_qljmLja4Q1glVg6mIDzr671gFgK4GVNWvzjqbwn1GNfOGWGz2a_xfmOw/exec?products=1";

export const DEFAULT_FPT_BASE_URL = "https://token-api.fpt.ai/v1";
export const DEFAULT_FPT_MODEL = "DeepSeek-V4.1-Flash-1214";
export const STORE_PRODUCTION_ORIGIN = "https://denhocluna.netlify.app";

function parseBool(value: string | undefined, fallback: boolean): boolean {
  if (value === undefined || value.trim() === "") return fallback;
  return value.trim().toLowerCase() === "true";
}

function parseIntSafe(value: string | undefined, fallback: number, min = 0): number {
  if (value === undefined || value.trim() === "") return fallback;
  const n = Number.parseInt(value.trim(), 10);
  if (!Number.isFinite(n) || n < min) return fallback;
  return n;
}

function parseFloatSafe(value: string | undefined, fallback: number, min = 0): number {
  if (value === undefined || value.trim() === "") return fallback;
  const n = Number.parseFloat(value.trim());
  if (!Number.isFinite(n) || n < min) return fallback;
  return n;
}

function splitCsv(value: string | undefined): string[] {
  if (!value) return [];
  return value
    .split(",")
    .map((s) => s.trim().replace(/\/+$/, ""))
    .filter(Boolean);
}

export interface AppConfig {
  appEnv: "local" | "staging" | "production" | "test";
  chatEnabled: boolean;
  databaseUrl: string;
  pgliteDataDir: string;
  payloadHmacKey: string;
  allowedOrigins: string[];
  devAllowedOrigins: string[];
  catalogSource: string;
  catalogMode: "live" | "fixture";
  fixtureCatalogPath: string;
  sourceFreshnessConfig: string;
  approvedKnowledgePath: string;
  contactConfigSource: string;
  generalGuidanceEnabled: boolean;
  llmEnabled: boolean;
  llmProvider: "fpt";
  llmBaseUrl: string;
  llmModel: string;
  llmApiKey: string;
  llmOutputMode: "json_schema";
  llmThinking: boolean;
  llmSynthesisEnabled: boolean;
  singleAgentEnabled: boolean;
  llmRpmBudget: number;
  llmTpmBudget: number;
  dailyRequestLimit: number;
  dailyBudgetUsd: number;
  llmInputCostPer1MUsd: number;
  llmOutputCostPer1MUsd: number;
  maxModelCallsPerTurn: number;
  maxToolCallsPerTurn: number;
  maxParallelTools: number;
  maxMessageChars: number;
  maxRequestBodyBytes: number;
  maxModelInputTokens: number;
  maxModelOutputTokens: number;
  maxContextTurns: number;
  turnDeadlineSeconds: number;
  turnFinalizeReserveSeconds: number;
  modelTimeoutSeconds: number;
  toolTimeoutMs: number;
  modelConcurrency: number;
  modelQueueTimeoutMs: number;
  sessionTtlHours: number;
  detailRetentionDays: number;
  sessionRateLimitPerMin: number;
  chatRateLimitPerSessionPerMin: number;
  chatRateLimitPerIpPerMin: number;
}

const appEnvSchema = z.enum(["local", "staging", "production", "test"]);

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const rawEnv = (env.APP_ENV || (env.NODE_ENV === "test" ? "test" : "local")).trim().toLowerCase();
  const appEnv = appEnvSchema.safeParse(rawEnv).success
    ? (rawEnv as AppConfig["appEnv"])
    : "local";

  const allowedOrigins = splitCsv(env.ALLOWED_ORIGINS);
  const effectiveAllowedOrigins =
    allowedOrigins.length > 0 ? allowedOrigins : [STORE_PRODUCTION_ORIGIN];

  // Dev origins are STRICTLY disabled in production.
  const devAllowedOrigins =
    appEnv === "production"
      ? []
      : splitCsv(
          env.DEV_ALLOWED_ORIGINS ||
            "http://127.0.0.1:4173,http://localhost:4173,http://127.0.0.1:8888,http://localhost:8888"
        );

  // Never allow fixture catalog mode in production.
  const requestedCatalogMode = (env.CATALOG_MODE || "live").trim().toLowerCase();
  const catalogMode: "live" | "fixture" =
    appEnv !== "production" && requestedCatalogMode === "fixture" ? "fixture" : "live";

  const llmBaseUrl = (env.LLM_BASE_URL || DEFAULT_FPT_BASE_URL).trim().replace(/\/+$/, "");
  const llmModel = (env.LLM_MODEL || DEFAULT_FPT_MODEL).trim();
  // SITE_NAME comes from Netlify Functions, never from the browser or Host header.
  // An explicit server override (especially false) always wins over this rollout.
  const lunaM2Rollout = env.SITE_NAME === "tanhchatbot" &&
    (appEnv === "staging" || appEnv === "production") &&
    parseBool(env.LLM_ENABLED, false) && Boolean(env.LLM_API_KEY?.trim()) &&
    llmBaseUrl.replace(/\/+$/, "") === DEFAULT_FPT_BASE_URL && llmModel === DEFAULT_FPT_MODEL;

  // Pilot hard cap: do not silently exceed 2 calls/turn or 12s deadline unless explicitly validated.
  const maxModelCallsPerTurn = Math.min(parseIntSafe(env.MAX_MODEL_CALLS_PER_TURN, 2, 0), 2);
  const maxToolCallsPerTurn = Math.min(parseIntSafe(env.MAX_TOOL_CALLS_PER_TURN, 4, 1), 4);
  const maxParallelTools = Math.min(parseIntSafe(env.MAX_PARALLEL_TOOLS, 2, 1), 2);
  const turnDeadlineSeconds = Math.min(parseIntSafe(env.TURN_DEADLINE_SECONDS, 12, 2), 12);

  const payloadHmacKey =
    (env.PAYLOAD_HMAC_KEY || "").trim() ||
    (appEnv === "production" ? "" : "luna-local-dev-hmac-key-not-for-production-use");

  return {
    appEnv,
    chatEnabled: parseBool(env.CHAT_ENABLED, true),
    databaseUrl: (env.DATABASE_URL || "").trim(),
    pgliteDataDir: (env.PGLITE_DATA_DIR || ".local-data/pglite").trim(),
    payloadHmacKey,
    allowedOrigins: effectiveAllowedOrigins,
    devAllowedOrigins,
    catalogSource: (env.CATALOG_SOURCE || DEFAULT_CATALOG_SOURCE).trim(),
    catalogMode,
    fixtureCatalogPath: (env.FIXTURE_CATALOG_PATH || "backend/data/review/catalog.json").trim(),
    sourceFreshnessConfig: (env.SOURCE_FRESHNESS_CONFIG || "backend/data/freshness.json").trim(),
    approvedKnowledgePath: (env.APPROVED_KNOWLEDGE_PATH || "data/approved/knowledge.json").trim(),
    contactConfigSource: (env.CONTACT_CONFIG_SOURCE || "").trim(),
    generalGuidanceEnabled: parseBool(env.GENERAL_GUIDANCE_ENABLED, true),
    llmEnabled: parseBool(env.LLM_ENABLED, false),
    llmProvider: "fpt",
    llmBaseUrl,
    llmModel,
    llmApiKey: (env.LLM_API_KEY || "").trim(),
    llmOutputMode: "json_schema",
    llmThinking: parseBool(env.LLM_THINKING, false),
    llmSynthesisEnabled: parseBool(env.LLM_SYNTHESIS_ENABLED, false),
    singleAgentEnabled: parseBool(env.SINGLE_AGENT_ENABLED, lunaM2Rollout),
    llmRpmBudget: parseIntSafe(env.LLM_RPM_BUDGET, 40, 1),
    llmTpmBudget: parseIntSafe(env.LLM_TPM_BUDGET, 1_200_000, 1000),
    dailyRequestLimit: parseIntSafe(env.DAILY_REQUEST_LIMIT, 500, 1),
    dailyBudgetUsd: parseFloatSafe(env.DAILY_BUDGET, 5.0, 0),
    llmInputCostPer1MUsd: parseFloatSafe(env.LLM_INPUT_COST_PER_1M_USD, 0.14, 0),
    llmOutputCostPer1MUsd: parseFloatSafe(env.LLM_OUTPUT_COST_PER_1M_USD, 0.28, 0),
    maxModelCallsPerTurn,
    maxToolCallsPerTurn,
    maxParallelTools,
    maxMessageChars: parseIntSafe(env.MAX_MESSAGE_CHARS, 2000, 100),
    maxRequestBodyBytes: 16 * 1024,
    maxModelInputTokens: Math.min(3000, parseIntSafe(env.MAX_MODEL_INPUT_TOKENS, 3000, 200)),
    maxModelOutputTokens: Math.min(500, parseIntSafe(env.MAX_MODEL_OUTPUT_TOKENS, 500, 64)),
    maxContextTurns: Math.min(4, parseIntSafe(env.MAX_CONTEXT_TURNS, 4, 0)),
    turnDeadlineSeconds,
    turnFinalizeReserveSeconds: parseIntSafe(env.TURN_FINALIZE_RESERVE_SECONDS, 1, 1),
    modelTimeoutSeconds: Math.min(5, parseFloatSafe(env.MODEL_TIMEOUT_SECONDS, 5, 0.2)),
    toolTimeoutMs: Math.min(1500, parseIntSafe(env.TOOL_TIMEOUT_MS, 1500, 100)),
    modelConcurrency: parseIntSafe(env.MODEL_CONCURRENCY, 5, 1),
    modelQueueTimeoutMs: parseIntSafe(env.MODEL_QUEUE_TIMEOUT_MS, 250, 10),
    sessionTtlHours: parseIntSafe(env.SESSION_TTL_HOURS, 24, 1),
    detailRetentionDays: parseIntSafe(env.DETAIL_RETENTION_DAYS, 30, 1),
    sessionRateLimitPerMin: parseIntSafe(env.SESSION_RATE_LIMIT_PER_MIN, 20, 1),
    chatRateLimitPerSessionPerMin: parseIntSafe(env.CHAT_RATE_LIMIT_PER_SESSION_PER_MIN, 20, 1),
    chatRateLimitPerIpPerMin: parseIntSafe(env.CHAT_RATE_LIMIT_PER_IP_PER_MIN, 40, 1)
  };
}
