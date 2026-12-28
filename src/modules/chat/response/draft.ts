import type {
  ConversationState,
  FollowUp,
  Product,
  ProductCard,
  TurnAction,
  TurnOutcome,
  Variant
} from "../../../contracts/index.js";
import type { ContactService, ActiveContact } from "../../contact/index.js";
import type { TurnContext } from "../context/turnContext.js";
import { EvidenceRegistry } from "../response/grounding.js";
import type { ReadOnlyToolExecutor } from "../tools/readOnly.js";

export interface KnowledgeGapItem {
  intent: string;
  variant_id: string;
  field: string;
  reason: string;
  source_version: string;
}

export function createDraft(
  ctx: TurnContext,
  state: ConversationState,
  contactService: ContactService,
  toolExecutor: ReadOnlyToolExecutor,
  rawMsg: string
) {
  const registry = new EvidenceRegistry();

  const activeContact: ActiveContact | null = contactService.getActiveContact(ctx.now);
  const outcomes: TurnOutcome[] = [];
  const actions: TurnAction[] = [];
  const productCards: ProductCard[] = [];
  const knowledgeVersions = new Set<string>();
  const knowledgeGaps: KnowledgeGapItem[] = [];
  const answerParts: string[] = [];
  let nextActionIdx = 1;

  const addContactActionsOnce = (issueSummary: string, product?: Product, variant?: Variant) => {
    const summaryText = contactService.buildNeutralQuestionSummary({
      productName: product?.name ?? null,
      variantLabel: variant?.label ?? null,
      issueText: issueSummary,
      preservedCatalogIds: ctx.preservedCatalogIds
    });
    const built = contactService.buildContactActions({
      activeContact,
      copyQuestionText: summaryText,
      startActionIndex: nextActionIdx
    });
    for (const act of built) {
      const alreadyHasType =
        act.type !== "copy_question" && actions.some((existing) => existing.type === act.type);
      if (!alreadyHasType) {
        actions.push(act);
        nextActionIdx++;
      }
    }
  };

  return {
    ctx,
    state,
    toolExecutor,
    rawMsg,
    registry,
    activeContact,
    actions,
    outcomes,
    productCards,
    knowledgeVersions,
    knowledgeGaps,
    answerParts,
    addContactActionsOnce,
    nextActionId: () => "a" + nextActionIdx++,
    followUp: null as FollowUp | null,
    generalGuidanceLabel: null as string | null
  };
}

export type Draft = ReturnType<typeof createDraft>;

export function issuedContactVersion({ activeContact, actions }: Draft) {
  return activeContact && actions.some((a) => a.type === "open_zalo" || a.type === "copy_number")
    ? activeContact.version
    : null;
}
