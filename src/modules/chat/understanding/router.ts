import type { AppConfig } from "../../../platform/config/index.js";
import { foldVi, type DetectedIntent, type ParsedConstraints } from "./nlu.js";
import type { ConversationState } from "../../../contracts/index.js";

export interface RouteDecision {
  route: "direct" | "single_agent";
  reason: string;
  signals: string[];
}

const CONTEXTUAL_SPACE_OR_ADVICE_RE =
  /\b(?:ky tuc xa|\bktx\b|ban nho|ban chat|ban hep|goc nho|goc hoc chat|phong tro|hoc khuya|chua biet chon|phan van|nen chon|nen lay|can nhac|tu van giup|goi y giup|phu hop voi)\b/;

const MULTI_CLAUSE_CONNECTOR_RE =
  /\b(?:tien hoi|tien cho hoi|ngoai ra|voi lai|them nua|nhung ma|hay la|dong thoi|con ve|cung nhu)\b/;

/**
 * Complexity-aware router (Phase 2–3 #2):
 * - Direct clear single-intent queries, safety hazards, human contact, greetings,
 *   out-of-scope, Zalo follow-ups, order issues and complaints ALWAYS use the M1 direct path (0 LLM calls).
 * - Multi-intent, contextual/space-dependent, free-form, complex negation or ambiguous queries
 *   route to the bounded Single Agent ONLY when `SINGLE_AGENT_ENABLED=true` and LLM is available.
 * - Logs sanitized reason codes only (never raw customer PII).
 */
export function decideTurnRoute(params: {
  rawMessage: string;
  intents: DetectedIntent[];
  constraints: ParsedConstraints;
  hasTargets: boolean;
  hasOrderedListRef: boolean;
  state: ConversationState;
  config: AppConfig;
  canInvokeModel: boolean;
  forceSingleAgent?: boolean;
}): RouteDecision {
  const { rawMessage, intents, constraints, config, canInvokeModel } = params;

  if (!config.singleAgentEnabled) {
    return {
      route: "direct",
      reason: "single_agent_flag_disabled",
      signals: []
    };
  }

  if (!canInvokeModel) {
    return {
      route: "direct",
      reason: "model_unavailable_or_disabled",
      signals: []
    };
  }

  // Safety, direct human contact, greeting, out-of-scope, Zalo follow-up, order/complaint
  // must NEVER depend on the agent/model.
  const deterministicDirectOnly = new Set<DetectedIntent["kind"]>([
    "safety_hazard",
    "human_contact",
    "greeting",
    "out_of_scope",
    "zalo_followup",
    "order_issue",
    "complaint",
    "delivery_eta",
    "medical_or_safety_guarantee"
  ]);
  if (intents.length === 1 && deterministicDirectOnly.has(intents[0]!.kind)) {
    return {
      route: "direct",
      reason: `direct_rule_protected:${intents[0]!.kind}`,
      signals: []
    };
  }

  if (params.forceSingleAgent) {
    return {
      route: "single_agent",
      reason: "forced_agent_test",
      signals: ["force_single_agent"]
    };
  }

  const folded = foldVi(rawMessage);
  const signals: string[] = [];

  if (intents.length === 0) {
    signals.push("freeform_no_deterministic_intent");
  }
  if (intents.length >= 2) {
    signals.push("multi_intent");
  }
  if (CONTEXTUAL_SPACE_OR_ADVICE_RE.test(folded)) {
    signals.push("contextual_space_or_advice");
  }
  if (MULTI_CLAUSE_CONNECTOR_RE.test(folded) && folded.length >= 28) {
    signals.push("multi_clause_connector");
  }
  if (constraints.contradictions.length > 0) {
    signals.push("constraint_contradiction");
  }
  if (
    constraints.excluded_features.length > 0 &&
    (constraints.required_features.length > 0 ||
      constraints.preferred_features.length > 0 ||
      constraints.budget.preferred_budget_vnd !== null)
  ) {
    signals.push("complex_negation_with_constraints");
  }
  if (
    params.hasOrderedListRef &&
    (intents.length >= 2 || constraints.budget.budget_amount_vnd !== null)
  ) {
    signals.push("reference_plus_constraints");
  }

  // Check if a single intent left a long descriptive sentence that deterministic regex may not fully cover
  if (
    intents.length === 1 &&
    signals.length === 0 &&
    intents[0]!.kind === "recommend" &&
    folded.split(" ").length >= 16 &&
    /(?:nhung|nhưng|hoac|hoặc|uu tien|ưu tiên|vua|vừa)/.test(folded)
  ) {
    signals.push("long_compound_recommend");
  }

  if (signals.length > 0) {
    return {
      route: "single_agent",
      reason: `agent_routed:${signals.join("+")}`,
      signals
    };
  }

  return {
    route: "direct",
    reason: "direct_clear_intent",
    signals: []
  };
}
