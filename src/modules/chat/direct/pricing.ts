import type { CatalogSnapshot } from "../../../contracts/index.js";
import { formatVnd } from "../../catalog/index.js";
import { toProductCard } from "../response/render.js";
import type { DetectedIntent } from "../understanding/nlu.js";
import type { DirectInput } from "./input.js";
import { resolveSingleVariantOrClarify } from "./variant.js";

export async function answerPrice(
  input: DirectInput,
  intent: DetectedIntent,
  snapshot: CatalogSnapshot
): Promise<void> {
  const { draft, targetProducts, targetVariants } = input;
  const { state, registry, actions, outcomes, productCards, knowledgeGaps, answerParts } = draft;
  if (intent.kind === "price") {
    const target = resolveSingleVariantOrClarify(targetProducts, targetVariants, snapshot, state);
    if (target.kind === "clarify") {
      const opts = target.variants.map((v) => v.label);
      const q = `Bạn đang hỏi giá phiên bản nào của ${target.product.name}?`;
      answerParts.push(q);
      draft.followUp = { question: q, options: opts };
      state.pending_question = {
        intent: "price",
        field: "variant",
        ask_count: 1,
        product_id: target.product.product_id,
        variant_ids: target.variants.map((v) => v.variant_id)
      };
      outcomes.push({
        intent: "price",
        result: "clarify",
        reason: "ambiguous_variant",
        evidence_ids: []
      });
    } else if (target.kind === "none") {
      answerParts.push("Bạn đang hỏi giá của mẫu đèn nào để mình kiểm tra chính xác?");
      outcomes.push({
        intent: "price",
        result: "clarify",
        reason: "missing_product",
        evidence_ids: []
      });
    } else {
      const { product, variant } = target;
      state.current_product_id = product.product_id;
      state.current_variant_id = variant.variant_id;
      if (variant.price_vnd === null) {
        answerParts.push(`Mình chưa xác nhận được giá hiện tại của ${variant.label}.`);
        outcomes.push({
          intent: "price",
          result: "unknown",
          reason: "missing_field",
          evidence_ids: [],
          variant_id: variant.variant_id,
          field: "price_vnd"
        });
        knowledgeGaps.push({
          intent: "price",
          variant_id: variant.variant_id,
          field: "price_vnd",
          reason: "missing_field",
          source_version: snapshot.catalog_version
        });
      } else {
        const evId = registry.addCatalogFact({
          version: snapshot.catalog_version,
          variant_id: variant.variant_id,
          product_id: product.product_id,
          field: "price_vnd",
          value: variant.price_vnd
        });
        answerParts.push(
          `${variant.label} (${product.name}) hiện có giá ${formatVnd(variant.price_vnd)}.`
        );
        const cardActionId = draft.nextActionId();
        actions.push({
          id: cardActionId,
          type: "open_product",
          product_id: product.product_id,
          variant_id: variant.variant_id
        });
        productCards.push(
          toProductCard(product, variant, cardActionId, `Giá ${formatVnd(variant.price_vnd)}`, snapshot)
        );
        outcomes.push({
          intent: "price",
          result: "answered",
          reason: "verified",
          evidence_ids: [evId],
          variant_id: variant.variant_id
        });
      }
    }
    return;
  }
}
