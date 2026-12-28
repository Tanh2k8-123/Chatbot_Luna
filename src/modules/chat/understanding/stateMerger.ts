import type { LlmAnalysisPlan } from "../../../platform/llm/index.js";
import type { ParsedConstraints } from "./nlu.js";
import type { ConversationState } from "../../../contracts/index.js";

export interface StateContradiction {
  kind: "budget_conflict" | "feature_conflict" | "stock_conflict";
  message: string;
  options: string[];
}

export interface StateMergeResult {
  contradictions: StateContradiction[];
  changedFields: string[];
}

function isPreferredCompatibleWithCap(
  preferred: number,
  operator: ConversationState["budget_operator"],
  maxVnd: number | null,
  minVnd: number | null
): boolean {
  if (!operator || maxVnd === null) return true;
  if (operator === "lt") return preferred < maxVnd;
  if (operator === "lte") return preferred <= maxVnd;
  if (operator === "range") {
    return preferred >= (minVnd ?? 0) && preferred <= maxVnd;
  }
  return true;
}

/**
 * Field-level state merge separating hard constraints, soft preferences,
 * exclusions, stock requirement, price range, category and mount type.
 *
 * Rules:
 * - Explicitly distinguishes keep / set / add / remove / clear.
 * - "Không cần remote" removes requirement (does NOT exclude).
 * - "Không lấy mẫu có remote" excludes feature.
 * - Setting a soft preference ("ưu tiên khoảng 95k") NEVER clears an existing hard cap.
 * - Contradictions (same-turn or against an existing cap without explicit raise/clear)
 *   are reported cleanly so the engine clarifies rather than silently dropping hard constraints.
 * - LLM plan changes can NEVER drop, relax, or overwrite existing hard constraints
 *   unless the customer explicitly changed/cleared them.
 */
export function mergeConstraintsIntoState(
  state: ConversationState,
  parsed: ParsedConstraints,
  llmPlan: LlmAnalysisPlan | null
): StateMergeResult {
  const contradictions: StateContradiction[] = [];
  const changedFields: string[] = [];

  // 1. Check same-turn deterministic contradictions first
  for (const c of parsed.contradictions) {
    contradictions.push(c);
  }

  // 2. Category switch resets category-specific constraints & stale product/variant refs
  if (parsed.category && state.category && parsed.category !== state.category) {
    state.required_features = [];
    state.preferred_features = [];
    state.excluded_features = [];
    state.mount_type = null;
    state.current_product_id = null;
    state.current_variant_id = null;
    changedFields.push("category_reset");
  }
  if (parsed.category && parsed.category !== state.category) {
    state.category = parsed.category;
    changedFields.push("category");
  }

  // 3. Budget merge (hard cap vs soft preference vs explicit clear)
  const b = parsed.budget;
  const hasNewHardCap = Boolean(b.budget_operator && b.budget_amount_vnd !== null);
  const hasNewSoftPref = b.preferred_budget_vnd !== null;

  if (b.clear_hard_budget) {
    state.budget_amount_vnd = null;
    state.budget_min_vnd = null;
    state.budget_operator = null;
    changedFields.push("budget_clear");
  }

  if (hasNewHardCap) {
    // Check same-turn conflict between new hard cap and new soft preference
    if (
      hasNewSoftPref &&
      !isPreferredCompatibleWithCap(
        b.preferred_budget_vnd!,
        b.budget_operator,
        b.budget_amount_vnd,
        b.budget_min_vnd
      )
    ) {
      contradictions.push({
        kind: "budget_conflict",
        message: `Mức ưu tiên khoảng ${b.preferred_budget_vnd!.toLocaleString("vi-VN")}đ đang vượt ngoài giới hạn ngân sách bạn vừa nêu. Bạn muốn giữ trần giá hay đổi sang mức khoảng ${b.preferred_budget_vnd!.toLocaleString("vi-VN")}đ?`,
        options: [
          `Giữ trần ${b.budget_amount_vnd!.toLocaleString("vi-VN")}đ`,
          `Đổi sang khoảng ${b.preferred_budget_vnd!.toLocaleString("vi-VN")}đ`
        ]
      });
    } else {
      state.budget_amount_vnd = b.budget_amount_vnd;
      state.budget_min_vnd = b.budget_min_vnd;
      state.budget_operator = b.budget_operator;
      changedFields.push("budget_hard");
      if (hasNewSoftPref) {
        state.preferred_budget_vnd = b.preferred_budget_vnd;
        changedFields.push("budget_preferred");
      } else {
        // Customer actively changed hard cap without restating an old soft preference ->
        // drop old soft preference if it no longer matches or if cap moved
        state.preferred_budget_vnd = null;
      }
    }
  } else if (hasNewSoftPref) {
    // Customer only stated soft preference ("ưu tiên khoảng 95k", optionally "nhưng vẫn giữ trần giá cũ").
    // NEVER wipe out existing hard cap! Check compatibility against existing hard cap.
    const hasExistingCap = Boolean(state.budget_operator && state.budget_amount_vnd !== null);
    if (
      hasExistingCap &&
      !isPreferredCompatibleWithCap(
        b.preferred_budget_vnd!,
        state.budget_operator,
        state.budget_amount_vnd,
        state.budget_min_vnd
      )
    ) {
      if (b.explicit_raise_or_replace && !b.keep_hard_budget) {
        // Customer explicitly asked to raise/switch to approximate tier ("đổi sang khoảng 150k")
        state.budget_amount_vnd = null;
        state.budget_min_vnd = null;
        state.budget_operator = null;
        state.preferred_budget_vnd = b.preferred_budget_vnd;
        changedFields.push("budget_preferred_replace");
      } else {
        contradictions.push({
          kind: "budget_conflict",
          message: `Mức ưu tiên khoảng ${b.preferred_budget_vnd!.toLocaleString("vi-VN")}đ đang mâu thuẫn với trần giá cũ (${state.budget_operator === "lt" ? "dưới" : "tối đa"} ${state.budget_amount_vnd!.toLocaleString("vi-VN")}đ). Bạn muốn bỏ/nới trần cũ hay giữ nguyên trần cũ?`,
          options: [
            `Giữ trần cũ (${state.budget_amount_vnd!.toLocaleString("vi-VN")}đ)`,
            `Bỏ trần cũ, tìm khoảng ${b.preferred_budget_vnd!.toLocaleString("vi-VN")}đ`
          ]
        });
      }
    } else {
      // Compatible with existing hard cap (or no hard cap yet) -> KEEP hard cap intact!
      state.preferred_budget_vnd = b.preferred_budget_vnd;
      changedFields.push("budget_preferred");
    }
  }

  // 4. Mount type (set / clear)
  if (parsed.clear_mount_type) {
    state.mount_type = null;
    changedFields.push("mount_type_clear");
  } else if (parsed.mount_type) {
    state.mount_type = parsed.mount_type;
    changedFields.push("mount_type");
  }

  // 5. Stock requirement
  if (parsed.require_in_stock !== null) {
    state.require_in_stock = parsed.require_in_stock;
    changedFields.push("require_in_stock");
  }

  // 6. Features: unrequire != exclude!
  for (const f of parsed.unrequired_features) {
    state.required_features = state.required_features.filter((x) => x !== f);
    state.preferred_features = state.preferred_features.filter((x) => x !== f);
    changedFields.push(`unrequire:${f}`);
  }
  for (const f of parsed.excluded_features) {
    if (parsed.required_features.includes(f)) {
      contradictions.push({
        kind: "feature_conflict",
        message: `Bạn vừa yêu cầu vừa loại trừ cùng một tính năng (${f}). Bạn muốn mẫu có hay không có tính năng này?`,
        options: [`Có ${f}`, `Không có ${f}`]
      });
      continue;
    }
    state.required_features = state.required_features.filter((x) => x !== f);
    state.preferred_features = state.preferred_features.filter((x) => x !== f);
    if (!state.excluded_features.includes(f)) {
      state.excluded_features.push(f);
      changedFields.push(`exclude:${f}`);
    }
  }
  for (const f of parsed.required_features) {
    if (parsed.excluded_features.includes(f)) continue;
    state.excluded_features = state.excluded_features.filter((x) => x !== f);
    state.preferred_features = state.preferred_features.filter((x) => x !== f);
    if (!state.required_features.includes(f)) {
      state.required_features.push(f);
      changedFields.push(`require:${f}`);
    }
  }
  for (const f of parsed.preferred_features) {
    if (
      !state.required_features.includes(f) &&
      !state.excluded_features.includes(f) &&
      !state.preferred_features.includes(f)
    ) {
      state.preferred_features.push(f);
      changedFields.push(`prefer:${f}`);
    }
  }

  // 7. Apply LLM plan changes ONLY additively for currently-unset fields.
  // NEVER allow LLM to clear, remove, or weaken a customer's existing hard constraint!
  if (llmPlan && contradictions.length === 0) {
    for (const ch of llmPlan.changes) {
      if (ch.op === "clear" || ch.op === "remove") {
        // Hard-constraint guard: ignore model-initiated removal unless deterministically parsed
        continue;
      }
      if (
        ch.field === "category" &&
        ch.op === "set" &&
        !parsed.category &&
        !state.category &&
        typeof ch.value === "string"
      ) {
        if (ch.value === "study_lamp" || ch.value === "night_lamp" || ch.value === "accessory") {
          state.category = ch.value;
          changedFields.push("llm:category");
        }
      }
      if (
        ch.field === "mount_type" &&
        ch.op === "set" &&
        !parsed.mount_type &&
        !parsed.clear_mount_type &&
        !state.mount_type &&
        typeof ch.value === "string"
      ) {
        if (
          ch.value === "clamp" ||
          ch.value === "wall_mount" ||
          ch.value === "desk_stand" ||
          ch.value === "foldable"
        ) {
          state.mount_type = ch.value;
          changedFields.push("llm:mount_type");
        }
      }
      if (
        ch.field === "require_in_stock" &&
        ch.op === "set" &&
        parsed.require_in_stock === null &&
        ch.value === true &&
        !state.require_in_stock
      ) {
        state.require_in_stock = true;
        changedFields.push("llm:require_in_stock");
      }
    }
  }

  return { contradictions, changedFields };
}
