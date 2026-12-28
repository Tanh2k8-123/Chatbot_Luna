import type { Database } from "../db/index.js";
import { FptDeepSeekClient, type FptClientOptions } from "./client.js";
import { QuotaLedger } from "./repository.js";

export type {
  AgentStepDecision,
  AgentToolCallPlan,
  LlmAnalysisPlan,
  LlmAttemptRecord,
  LlmCallOutcome,
  LlmSynthesisOutput,
  LlmUsageSummary
} from "./client.js";

export type ModelClient = Pick<FptDeepSeekClient, "analyze" | "synthesize" | "planAgentStep">;

export function createModelClient(db: Database, options: Omit<FptClientOptions, "quota">): ModelClient {
  return new FptDeepSeekClient({ ...options, quota: new QuotaLedger(db) });
}
