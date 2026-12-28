import type { CatalogSnapshot, Product, Variant } from "../../../contracts/index.js";
import type { ModelClient, LlmAnalysisPlan } from "../../../platform/llm/index.js";
import type { TurnContext } from "../context/turnContext.js";
import type { Draft } from "../response/draft.js";
import { foldVi, parseConstraints, type DetectedIntent } from "../understanding/nlu.js";

export async function prepareDirect(input: {
  draft: Draft;
  llmClient: Pick<ModelClient, "analyze">;
  forceLlmAnalyze?: boolean;
  snapshot: CatalogSnapshot | null;
  intents: DetectedIntent[];
  targetProducts: Product[];
  targetVariants: Variant[];
  redactedMessage: string;
}) {
  const { draft, llmClient, forceLlmAnalyze, snapshot, redactedMessage } = input;
  const { ctx, state, toolExecutor, rawMsg } = draft;
  const intents = [...input.intents];
  let { targetProducts, targetVariants } = input;

  // Decide whether M1 LLM analysis is needed (0 calls for clear direct intents; skip if Single Agent already tried)
  const shouldUseLlmAnalyze =
    ctx.agentFallbackReason === null &&
    ctx.canInvokeModel(300) &&
    (forceLlmAnalyze === true ||
      intents.length === 0 ||
      (intents.some((i) => i.kind === "compare") && ctx.config.llmSynthesisEnabled));

  let llmPlan: LlmAnalysisPlan | null = null;
  if (shouldUseLlmAnalyze) {
    ctx.route = "llm_analyze";
    const minimalState = {
      category: state.category,
      budget_amount_vnd: state.budget_amount_vnd,
      budget_operator: state.budget_operator,
      preferred_budget_vnd: state.preferred_budget_vnd,
      required_features: state.required_features,
      preferred_features: state.preferred_features,
      excluded_features: state.excluded_features,
      require_in_stock: state.require_in_stock,
      mount_type: state.mount_type,
      current_product_id: state.current_product_id,
      current_variant_id: state.current_variant_id
    };

    const callRes = await invokeLlmWithBoundedRetry(
      async (attemptNo) =>
        llmClient.analyze({
          redactedMessage: redactedMessage,
          minimalState,
          recentTurns: state.recent_turns,
          remainingMs: ctx.remainingMs(),
          attemptNumber: attemptNo,
          preservedCatalogIds: ctx.preservedCatalogIds
        }),
      ctx
    );

    if (callRes.ok) {
      llmPlan = callRes.data;
    } else if (intents.length === 0) {
      return { ok: false as const, error: callRes };
    }
  }

  // Apply validated LLM plan intents ONLY when deterministic parser had no intents
  if (llmPlan && intents.length === 0) {
    for (const intentName of llmPlan.intents) {
      if (intentName === "recommend") intents.push({ kind: "recommend", position: intents.length });
      else if (intentName === "price") intents.push({ kind: "price", position: intents.length });
      else if (intentName === "compare") intents.push({ kind: "compare", position: intents.length });
      else if (intentName === "policy")
        intents.push({
          kind: "policy",
          topic: llmPlan.topic ?? "returns",
          position: intents.length
        });
      else if (intentName === "general_guidance")
        intents.push({ kind: "general_guidance", position: intents.length });
      else if (intentName === "out_of_scope")
        intents.push({ kind: "out_of_scope", position: intents.length });
      else if (intentName === "human_contact")
        intents.push({ kind: "human_contact", position: intents.length });
    }
    if (snapshot && targetVariants.length === 0 && llmPlan.target_variant_ids.length > 0) {
      const verified = await toolExecutor.executeGetProductDetails(
        { variant_ids: llmPlan.target_variant_ids },
        ctx,
        { allowDuplicate: true }
      );
      if (verified.ok) {
        targetVariants = verified.data.items.map((x) => x.variant);
        targetProducts = verified.data.items.map((x) => x.product);
      }
    }
  }

  // Fallback intent check for short filter/budget follow-ups
  if (intents.length === 0) {
    const c = parseConstraints(rawMsg);
    if (
      c.category ||
      c.budget.budget_amount_vnd !== null ||
      c.budget.preferred_budget_vnd !== null ||
      c.budget.clear_hard_budget ||
      c.required_features.length > 0 ||
      c.excluded_features.length > 0 ||
      c.unrequired_features.length > 0 ||
      c.require_in_stock !== null ||
      c.mount_type !== null ||
      c.clear_mount_type ||
      c.contradictions.length > 0
    ) {
      intents.push({ kind: "recommend", position: 0 });
    } else if (/\b(?:mua|den|tu van|chon)\b/.test(foldVi(rawMsg))) {
      intents.push({ kind: "recommend", position: 0 });
    } else {
      intents.push({ kind: "out_of_scope", position: 0 });
    }
  }

  return { ok: true as const, llmPlan, intents, targetProducts, targetVariants };
}

async function invokeLlmWithBoundedRetry(
  fn: (attemptNo: number) => ReturnType<ModelClient["analyze"]>,
  ctx: TurnContext
): Promise<Awaited<ReturnType<ModelClient["analyze"]>>> {
  let lastRes!: Awaited<ReturnType<ModelClient["analyze"]>>;
  const maxAttempts = Math.min(2, ctx.config.maxModelCallsPerTurn);

  for (let i = 1; i <= maxAttempts; i++) {
    if (ctx.usage.model_calls >= ctx.config.maxModelCallsPerTurn) break;
    if (i > 1) ctx.modelRetriesUsed += 1;
    lastRes = await fn(i);
    ctx.attempts.push(lastRes.attempt);

    if (lastRes.attempt.status !== "quota_denied" && lastRes.attempt.status !== "circuit_open") {
      ctx.usage.model_calls += 1;
    }

    if (lastRes.ok) {
      if (lastRes.usage.input_tokens !== null && lastRes.usage.output_tokens !== null) {
        ctx.usage.input_tokens += lastRes.usage.input_tokens;
        ctx.usage.output_tokens += lastRes.usage.output_tokens;
        ctx.usage.cost_usd += lastRes.usage.cost_usd ?? 0;
      } else {
        ctx.usage.unreconciled = true;
      }
      return lastRes;
    }

    if (!lastRes.retryable || i >= maxAttempts || ctx.remainingMs() < 600) {
      return lastRes;
    }
  }

  return lastRes;
}
