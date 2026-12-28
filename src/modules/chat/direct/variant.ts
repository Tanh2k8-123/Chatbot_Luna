import type {
  CatalogSnapshot,
  ConversationState,
  Product,
  TurnOutcome,
  Variant
} from "../../../contracts/index.js";
import type { KnowledgeGapItem } from "../response/draft.js";
import type { EvidenceRegistry } from "../response/grounding.js";
import { foldVi } from "../understanding/nlu.js";

export function resolveSingleVariantOrClarify(
  targetProducts: Product[],
  targetVariants: Variant[],
  snapshot: CatalogSnapshot,
  state: ConversationState
):
  | { kind: "resolved"; product: Product; variant: Variant }
  | { kind: "clarify"; product: Product; variants: Variant[] }
  | { kind: "none" } {
  if (targetVariants.length === 1) {
    const v = targetVariants[0]!;
    const p = snapshot.products.find((x) => x.product_id === v.product_id);
    if (p) return { kind: "resolved", product: p, variant: v };
  }
  if (targetProducts.length === 1) {
    const p = targetProducts[0]!;
    const pVars = snapshot.variants.filter((v) => v.product_id === p.product_id);
    if (pVars.length === 1) {
      return { kind: "resolved", product: p, variant: pVars[0]! };
    }
    if (pVars.length > 1) {
      return { kind: "clarify", product: p, variants: pVars };
    }
  }
  if (targetProducts.length || targetVariants.length) return { kind: "none" };
  if (state.current_variant_id) {
    const v = snapshot.variants.find((x) => x.variant_id === state.current_variant_id);
    const p = v ? snapshot.products.find((x) => x.product_id === v.product_id) : undefined;
    if (p && v) return { kind: "resolved", product: p, variant: v };
  }
  return { kind: "none" };
}

export function evaluateAccessoryOnVariant(
  product: Product,
  variant: Variant,
  accessoryName: string,
  snapshot: CatalogSnapshot,
  registry: EvidenceRegistry
): {
  outcome: TurnOutcome;
  sentence: string;
  includedState: "yes" | "no" | "unknown";
  gap?: KnowledgeGapItem;
} {
  const accFold = foldVi(accessoryName);
  const list = variant.included_accessories;
  const hasMatch =
    Array.isArray(list) &&
    list.some((item) => {
      const f = foldVi(item);
      return f.includes(accFold) || accFold.includes(f);
    });

  if (hasMatch) {
    const evId = registry.addCatalogFact({
      version: snapshot.catalog_version,
      variant_id: variant.variant_id,
      product_id: product.product_id,
      field: "included_accessories",
      value: list
    });
    return {
      includedState: "yes",
      sentence: `${variant.label} (${product.name}) có kèm ${accessoryName} trong bộ sản phẩm.`,
      outcome: {
        intent: "accessories",
        result: "answered",
        reason: "verified",
        evidence_ids: [evId],
        variant_id: variant.variant_id
      }
    };
  }

  if (variant.accessories_complete) {
    const evId = registry.addCatalogFact({
      version: snapshot.catalog_version,
      variant_id: variant.variant_id,
      product_id: product.product_id,
      field: "included_accessories",
      value: list
    });
    const includedNote = list && list.length > 0 ? ` (bộ đầy đủ chỉ gồm: ${list.join(", ")})` : "";
    return {
      includedState: "no",
      sentence: `${variant.label} không kèm ${accessoryName}${includedNote}.`,
      outcome: {
        intent: "accessories",
        result: "answered",
        reason: "verified",
        evidence_ids: [evId],
        variant_id: variant.variant_id
      }
    };
  }

  const partialNote =
    list && list.length > 0 ? ` Danh sách hiện ghi nhận có ${list.join(", ")}, nhưng` : "";
  const evIds =
    list && list.length > 0
      ? [
          registry.addCatalogFact({
            version: snapshot.catalog_version,
            variant_id: variant.variant_id,
            product_id: product.product_id,
            field: "included_accessories",
            value: list
          })
        ]
      : [];

  return {
    includedState: "unknown",
    sentence: `${partialNote ? `${variant.label}:${partialNote}` : `Với ${variant.label},`} mình chưa xác nhận được bộ này có kèm ${accessoryName} hay không.`,
    outcome: {
      intent: "accessories",
      result: "unknown",
      reason: "missing_field",
      evidence_ids: evIds,
      variant_id: variant.variant_id,
      field: "included_accessories"
    },
    gap: {
      intent: "accessories",
      variant_id: variant.variant_id,
      field: "included_accessories",
      reason: "missing_field",
      source_version: snapshot.catalog_version
    }
  };
}
