import type { CatalogSnapshot } from "../../../contracts/index.js";
import type { DetectedIntent } from "../understanding/nlu.js";
import type { DirectInput } from "./input.js";
import { evaluateAccessoryOnVariant, resolveSingleVariantOrClarify } from "./variant.js";

export async function answerAccessories(
  input: DirectInput,
  intent: DetectedIntent,
  snapshot: CatalogSnapshot
): Promise<void> {
  const { draft, targetProducts, targetVariants, resolvedOrderedItems } = input;
  const { state, rawMsg, registry, outcomes, knowledgeGaps, answerParts, addContactActionsOnce } = draft;
  if (intent.kind === "accessories") {
    const accName = intent.accessoryName ?? "củ sạc";
    if (resolvedOrderedItems && resolvedOrderedItems.length >= 2) {
      for (const { product, variant } of resolvedOrderedItems) {
        const ev = evaluateAccessoryOnVariant(product, variant, accName, snapshot, registry);
        answerParts.push(ev.sentence);
        outcomes.push(ev.outcome);
        if (ev.gap) knowledgeGaps.push(ev.gap);
      }
      if (outcomes.some((o) => o.intent === "accessories" && o.result === "unknown")) {
        addContactActionsOnce(rawMsg);
      }
      return;
    }
    const target = resolveSingleVariantOrClarify(targetProducts, targetVariants, snapshot, state);
    if (target.kind === "clarify") {
      const perVariant = target.variants.map((v) =>
        evaluateAccessoryOnVariant(target.product, v, accName, snapshot!, registry)
      );
      const allAnsweredSame =
        perVariant.every((x) => x.outcome.result === "answered") &&
        new Set(perVariant.map((x) => x.includedState)).size === 1;

      if (allAnsweredSame) {
        answerParts.push(perVariant[0]!.sentence);
        outcomes.push(perVariant[0]!.outcome);
      } else {
        const opts = target.variants.map((v) => v.label);
        const q = `Bạn đang hỏi phụ kiện của phiên bản nào thuộc ${target.product.name}?`;
        answerParts.push(q);
        draft.followUp = { question: q, options: opts };
        state.pending_question = {
          intent: "accessories",
          field: "variant",
          ask_count: 1,
          product_id: target.product.product_id,
          variant_ids: target.variants.map((v) => v.variant_id),
          topic: accName
        };
        outcomes.push({
          intent: "accessories",
          result: "clarify",
          reason: "ambiguous_variant",
          evidence_ids: []
        });
      }
    } else if (target.kind === "none") {
      answerParts.push(`Bạn muốn kiểm tra ${accName} đi kèm cho mẫu đèn và phiên bản cụ thể nào?`);
      outcomes.push({
        intent: "accessories",
        result: "clarify",
        reason: "missing_product",
        evidence_ids: []
      });
    } else {
      const { product, variant } = target;
      state.current_product_id = product.product_id;
      state.current_variant_id = variant.variant_id;
      const ev = evaluateAccessoryOnVariant(product, variant, accName, snapshot, registry);
      answerParts.push(ev.sentence);
      outcomes.push(ev.outcome);
      if (ev.gap) knowledgeGaps.push(ev.gap);
      if (ev.outcome.result === "unknown") {
        addContactActionsOnce(`${variant.label} có kèm ${accName} không?`, product, variant);
      }
    }
    return;
  }
}
