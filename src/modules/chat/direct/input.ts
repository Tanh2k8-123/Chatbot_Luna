import type { Product, Variant } from "../../../contracts/index.js";
import type { AppConfig } from "../../../platform/config/index.js";
import type { ModelClient, LlmAnalysisPlan } from "../../../platform/llm/index.js";
import type { Draft } from "../response/draft.js";

export interface DirectInput {
  draft: Draft;
  config: Pick<AppConfig, "generalGuidanceEnabled" | "llmSynthesisEnabled">;
  llmClient: Pick<ModelClient, "synthesize">;
  llmPlan: LlmAnalysisPlan | null;
  targetProducts: Product[];
  targetVariants: Variant[];
  resolvedOrderedItems: Array<{ product: Product; variant: Variant }> | null;
  redactedMessage: string;
}
