import type { CatalogSnapshot, Product, Variant } from "../../../contracts/index.js";
import { formatVnd } from "../../catalog/index.js";
import { auditSynthesisOutput, renderGroundedComparison } from "../response/grounding.js";
import { toProductCard } from "../response/render.js";
import type { DetectedIntent } from "../understanding/nlu.js";
import type { DirectInput } from "./input.js";

export async function answerComparison(
  input: DirectInput,
  intent: DetectedIntent,
  snapshot: CatalogSnapshot
): Promise<void> {
  const {
    draft,
    config,
    llmClient,
    targetProducts,
    targetVariants,
    resolvedOrderedItems,
    redactedMessage
  } = input;
  const { ctx, rawMsg, toolExecutor, registry, actions, outcomes, productCards, answerParts } = draft;
  if (intent.kind === "price_diff") {
    let pair: Array<{ product: Product; variant: Variant }> = [];
    if (resolvedOrderedItems) {
      pair = resolvedOrderedItems.slice(0, 2);
    } else if (targetVariants.length >= 2) {
      pair = targetVariants.slice(0, 2).map((v) => ({
        product: snapshot!.products.find((p) => p.product_id === v.product_id)!,
        variant: v
      }));
    } else if (targetProducts.length === 1) {
      const det = await toolExecutor.executeGetProductDetails(
        { product_ids: [targetProducts[0]!.product_id] },
        ctx,
        { allowDuplicate: true }
      );
      if (det.ok && det.data.items.length === 2) {
        pair = det.data.items;
      }
    }
    if (
      pair.length === 2 &&
      pair[0]!.variant.price_vnd !== null &&
      pair[1]!.variant.price_vnd !== null
    ) {
      const [item1, item2] = [pair[0]!, pair[1]!];
      const diff = Math.abs(item1.variant.price_vnd! - item2.variant.price_vnd!);
      const e1 = registry.addCatalogFact({
        version: snapshot.catalog_version,
        variant_id: item1.variant.variant_id,
        product_id: item1.product.product_id,
        field: "price_vnd",
        value: item1.variant.price_vnd
      });
      const e2 = registry.addCatalogFact({
        version: snapshot.catalog_version,
        variant_id: item2.variant.variant_id,
        product_id: item2.product.product_id,
        field: "price_vnd",
        value: item2.variant.price_vnd
      });
      answerParts.push(
        `${item1.variant.label} giá ${formatVnd(item1.variant.price_vnd!)} và ${item2.variant.label} giá ${formatVnd(item2.variant.price_vnd!)}, chênh lệch ${formatVnd(diff)}.`
      );
      outcomes.push({
        intent: "price_diff",
        result: "answered",
        reason: "computed",
        evidence_ids: [e1, e2]
      });
    } else {
      answerParts.push("Bạn muốn so sánh mức chênh giá giữa hai phiên bản cụ thể nào?");
      outcomes.push({
        intent: "price_diff",
        result: "clarify",
        reason: "ambiguous_variant",
        evidence_ids: []
      });
    }
    return;
  }

  if (intent.kind === "compare") {
    let items: Array<{ product: Product; variant: Variant }> = [];

    if (resolvedOrderedItems) {
      // Strict separation: comparing listed items NEVER expands a single product's variants!
      if (resolvedOrderedItems.length >= 2) {
        items = resolvedOrderedItems.slice(0, 3);
      }
    } else if (targetVariants.length >= 2) {
      items = targetVariants.slice(0, 3).map((v) => ({
        product: snapshot!.products.find((p) => p.product_id === v.product_id)!,
        variant: v
      }));
    } else if (targetProducts.length === 1) {
      // Single-product multi-variant comparison ("So sánh các phiên bản đèn học để bàn tích điện")
      const det = await toolExecutor.executeGetProductDetails(
        { product_ids: [targetProducts[0]!.product_id] },
        ctx,
        { allowDuplicate: true }
      );
      if (det.ok) {
        items = det.data.items.slice(0, 3);
      }
    } else if (targetProducts.length >= 2) {
      const det = await toolExecutor.executeGetProductDetails(
        { product_ids: targetProducts.slice(0, 2).map((p) => p.product_id) },
        ctx,
        { allowDuplicate: true }
      );
      if (det.ok) {
        const seenP = new Set<string>();
        for (const it of det.data.items) {
          if (!seenP.has(it.product.product_id)) {
            seenP.add(it.product.product_id);
            items.push(it);
            if (items.length >= 2) break;
          }
        }
      }
    }

    if (items.length >= 2) {
      const compared = renderGroundedComparison({
        items,
        rawQuestion: rawMsg,
        snapshot,
        registry
      });

      for (let i = 0; i < items.length; i++) {
        const { product, variant } = items[i]!;
        const cardActionId = draft.nextActionId();
        actions.push({
          id: cardActionId,
          type: "open_product",
          product_id: product.product_id,
          variant_id: variant.variant_id
        });
        productCards.push(
          toProductCard(product, variant, cardActionId, compared.perItemLines[i] ?? "", snapshot)
        );
      }

      // Optional synthesis call when explicitly enabled & budget remains (V3-14):
      // Output is strictly audited by auditSynthesisOutput; free-form sales prose is NEVER emitted verbatim!
      if (config.llmSynthesisEnabled && ctx.canInvokeModel(600)) {
        const synRes = await llmClient.synthesize({
          redactedMessage: redactedMessage,
          verifiedEvidence: compared.synthesisEvidence,
          remainingMs: ctx.remainingMs(),
          attemptNumber: ctx.usage.model_calls + 1,
          preservedCatalogIds: ctx.preservedCatalogIds
        });
        ctx.attempts.push(synRes.attempt);
        if (synRes.attempt.status !== "quota_denied" && synRes.attempt.status !== "circuit_open") {
          ctx.usage.model_calls += 1;
        }
        if (synRes.ok) {
          if (synRes.usage.input_tokens !== null && synRes.usage.output_tokens !== null) {
            ctx.usage.input_tokens += synRes.usage.input_tokens;
            ctx.usage.output_tokens += synRes.usage.output_tokens;
            ctx.usage.cost_usd += synRes.usage.cost_usd ?? 0;
          } else {
            ctx.usage.unreconciled = true;
          }
          const audit = auditSynthesisOutput(synRes.data, registry);
          ctx.synthesisRejectedReason = audit.reason;
        } else {
          ctx.synthesisRejectedReason = `synthesis_call_failed:${synRes.code}`;
        }
      }

      answerParts.push(compared.text);
      outcomes.push({
        intent: "compare",
        result: "answered",
        reason: "verified",
        evidence_ids: compared.evidenceIds
      });
    } else {
      answerParts.push("Bạn muốn so sánh những mẫu hoặc phiên bản đèn nào?");
      outcomes.push({
        intent: "compare",
        result: "clarify",
        reason: "ambiguous_variant",
        evidence_ids: []
      });
    }
    return;
  }
}
