import type { CatalogSnapshot, ChatRequestBody, Product, Variant } from "../../../contracts/index.js";
import { formatVnd } from "../../catalog/index.js";
import type { TurnReader } from "../../conversation/index.js";
import { evaluateAccessoryOnVariant } from "../direct/variant.js";
import { issuedContactVersion, type Draft } from "../response/draft.js";
import {
  detectIntents,
  foldVi,
  parseConstraints,
  resolveCatalogTargets,
  type DetectedIntent
} from "../understanding/nlu.js";
import { resolveOrderedListReferences } from "../understanding/referenceResolver.js";

function isDontKnowReply(rawText: string): boolean {
  const t = foldVi(rawText);
  return /(?:khong biet|ko biet|k biet|chua ro|khong ro|ban nao cung duoc|khong nho)/.test(t);
}

function isClarificationCategoryReply(
  rawText: string
): "study_lamp" | "night_lamp" | "accessory" | null {
  const t = foldVi(rawText);
  if (/^(?:den hoc|hoc tap|lam viec|hoc tap, lam viec)$/.test(t)) return "study_lamp";
  if (/^(?:den ngu|ngu)$/.test(t)) return "night_lamp";
  if (/^(?:phu kien)$/.test(t)) return "accessory";
  return null;
}

export async function resolveTurn(
  draft: Draft,
  initialIntents: DetectedIntent[],
  body: ChatRequestBody,
  turns: TurnReader
) {
  const {
    ctx,
    state,
    rawMsg,
    toolExecutor,
    registry,
    outcomes,
    knowledgeGaps,
    answerParts,
    addContactActionsOnce
  } = draft;
  // Load single freshness-verified catalog snapshot shared across the entire turn
  const needsCatalogGuess =
    !initialIntents.every((i) => i.kind === "policy") || initialIntents.length === 0;
  let snapshot: CatalogSnapshot | null = null;
  let catalogFailedCode: "CATALOG_UNAVAILABLE" | "TURN_TIMEOUT" | null = null;

  if (needsCatalogGuess) {
    const catRes = await ctx.loadCatalogSnapshot();
    if (catRes.ok) {
      snapshot = catRes.snapshot;
    } else {
      catalogFailedCode = catRes.code;
    }
  }

  // Step B: Resolve ordered list ordinal references strictly within this session FIRST (Case A)
  let targetProducts: Product[] = [];
  let targetVariants: Variant[] = [];
  let resolvedOrderedItems: Array<{ product: Product; variant: Variant }> | null = null;
  let explicitListRefInvalid: {
    reason: string;
    message: string;
  } | null = null;

  if (snapshot) {
    const refOutcome = await resolveOrderedListReferences({
      rawText: rawMsg,
      conversationId: ctx.conversationId,
      explicitLastListTurnId: body.last_list_turn_id,
      state,
      turns,
      toolExecutor,
      ctx
    });

    if (refOutcome.kind === "invalid") {
      // Explicit list reference was invalid/missing/duplicate/cross-session/vanished ->
      // NEVER silently fall back to page_context, another list, or cheapest variant!
      explicitListRefInvalid = {
        reason: refOutcome.reason,
        message: refOutcome.message
      };
    } else if (refOutcome.kind === "resolved") {
      resolvedOrderedItems = refOutcome.items;
      targetProducts = refOutcome.items.map((x) => x.product);
      targetVariants = refOutcome.items.map((x) => x.variant);
    } else {
      // No ordinal list reference -> resolve explicit product/variant names or verified page_context
      const resolved = resolveCatalogTargets(rawMsg, snapshot, body.page_context);
      targetProducts = resolved.products;
      targetVariants = resolved.variants;
    }
  }

  // Re-run intent detection with catalog target awareness
  let intents: DetectedIntent[] = detectIntents(
    rawMsg,
    targetProducts.length > 0 || targetVariants.length > 0 || explicitListRefInvalid !== null
  );
  // A mount/category alias alone (e.g. "Kẹp bàn") can match a product name.
  if (!intents.length && initialIntents.some((intent) => intent.kind === "recommend")) {
    intents = initialIntents;
  }

  // If customer explicitly used an invalid list ordinal reference -> clarify cleanly right away!
  if (explicitListRefInvalid) {
    ctx.route = "direct_invalid_reference";
    const primaryIntent = intents[0]?.kind ?? "compare";
    answerParts.push(explicitListRefInvalid.message);
    outcomes.push({
      intent: primaryIntent,
      result: "clarify",
      reason: explicitListRefInvalid.reason,
      evidence_ids: []
    });
    return {
      kind: "answered" as const,
      catalogVersion: snapshot?.catalog_version ?? null,
      contactVersion: null
    };
  }

  // Handle pending_question reply (e.g., OD-06 "Loại có điều khiển ấy", OD-07 "Mình không biết bản nào", or M2 mount_type)
  let suppressedDontKnowField: string | null = null;
  if (state.pending_question && snapshot) {
    const pq = state.pending_question;
    const catReply = pq.field === "category" ? isClarificationCategoryReply(rawMsg) : null;
    if (catReply) {
      state.category = catReply;
      state.pending_question = null;
      intents = [{ kind: "recommend", position: 0 }];
    } else if (pq.field === "mount_type") {
      const parsedReply = parseConstraints(rawMsg);
      if (parsedReply.mount_type) {
        state.mount_type = parsedReply.mount_type;
        state.pending_question = null;
        intents = [{ kind: "recommend", position: 0 }];
      } else if (isDontKnowReply(rawMsg)) {
        // NEVER re-ask mount_type after customer says "không biết"! Proceed with general search.
        suppressedDontKnowField = "mount_type";
        state.pending_question = null;
        intents = [{ kind: "recommend", position: 0 }];
      } else if (intents.length > 0) {
        state.pending_question = null;
      }
    } else if (pq.field === "variant" && pq.product_id) {
      const detailsTool = await toolExecutor.executeGetProductDetails(
        { product_ids: [pq.product_id] },
        ctx,
        { allowDuplicate: true }
      );
      const pItems = detailsTool.ok ? detailsTool.data.items : [];
      const p = pItems[0]?.product;
      const pVariants = pItems.map((x) => x.variant);

      if (isDontKnowReply(rawMsg)) {
        // NEVER re-ask same field! Answer per variant (OD-07)
        ctx.route = "direct_pending_dont_know";
        state.pending_question = null;
        if (p && pq.intent === "accessories") {
          const accName = pq.topic ?? "củ sạc";
          const parts: string[] = [];
          for (const v of pVariants) {
            const ev = evaluateAccessoryOnVariant(p, v, accName, snapshot, registry);
            outcomes.push(ev.outcome);
            parts.push(ev.sentence);
            if (ev.gap) knowledgeGaps.push(ev.gap);
          }
          answerParts.push(parts.join(" "));
          if (outcomes.some((o) => o.result === "unknown")) {
            addContactActionsOnce(`${p.name} có kèm ${accName} không?`, p);
          }
          return {
            kind: "answered" as const,
            catalogVersion: snapshot?.catalog_version ?? null,
            contactVersion: issuedContactVersion(draft)
          };
        } else if (p && pq.intent === "price") {
          const parts: string[] = [];
          for (const v of pVariants) {
            if (v.price_vnd !== null) {
              const evId = registry.addCatalogFact({
                version: snapshot.catalog_version,
                variant_id: v.variant_id,
                product_id: p.product_id,
                field: "price_vnd",
                value: v.price_vnd
              });
              parts.push(`${v.label}: ${formatVnd(v.price_vnd)}`);
              outcomes.push({
                intent: "price",
                result: "answered",
                reason: "verified",
                evidence_ids: [evId],
                variant_id: v.variant_id
              });
            }
          }
          answerParts.push(`Giá các phiên bản của ${p.name}: ${parts.join("; ")}.`);
          return {
            kind: "answered" as const,
            catalogVersion: snapshot?.catalog_version ?? null,
            contactVersion: null
          };
        }
      } else {
        const subCatalog: CatalogSnapshot = {
          ...snapshot,
          products: p ? [p] : [],
          variants: pVariants
        };
        const resolvedSub = resolveCatalogTargets(rawMsg, subCatalog);
        if (resolvedSub.variants.length === 1 && p) {
          targetProducts = [p];
          targetVariants = resolvedSub.variants;
          state.pending_question = null;
          intents = [
            {
              kind: pq.intent as DetectedIntent["kind"],
              accessoryName: pq.topic ?? undefined,
              position: 0
            }
          ];
        } else if (intents.length > 0) {
          state.pending_question = null;
        }
      }
    } else if (intents.length > 0) {
      state.pending_question = null;
    }
  }

  return {
    kind: "route" as const,
    snapshot,
    catalogFailedCode,
    targetProducts,
    targetVariants,
    resolvedOrderedItems,
    intents,
    suppressedDontKnowField
  };
}
