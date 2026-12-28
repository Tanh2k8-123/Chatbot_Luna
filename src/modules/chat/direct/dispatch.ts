import type { CatalogSnapshot } from "../../../contracts/index.js";
import type { DetectedIntent } from "../understanding/nlu.js";
import { answerAccessories } from "./accessories.js";
import { answerComparison } from "./comparison.js";
import type { DirectInput } from "./input.js";
import { answerPrice } from "./pricing.js";
import { recommend } from "./recommend.js";
import { answerSpecifications } from "./specifications.js";
import { answerSupport } from "./support.js";

export async function answerDirect(
  input: DirectInput,
  intents: DetectedIntent[],
  snapshot: CatalogSnapshot | null
) {
  const { draft } = input;
  const { actions, answerParts, outcomes } = draft;
  // Preserve the customer's order and use the same action sequence across intents.
  for (const intent of intents) {
    if (
      intent.kind === "shop_handling_status" ||
      intent.kind === "human_contact" ||
      intent.kind === "general_guidance" ||
      intent.kind === "out_of_scope" ||
      intent.kind === "policy" ||
      intent.kind === "usage_guide"
    ) {
      await answerSupport(input, intent, snapshot);
      continue;
    }
    // Below intents require validated catalog snapshot!
    if (!snapshot) {
      const retryId = draft.nextActionId();
      actions.push({
        id: retryId,
        type: "retry",
        retry_intent: intent.kind
      });
      answerParts.push("Mình tạm thời chưa tra cứu được dữ liệu sản phẩm và giá hiện hành.");
      outcomes.push({
        intent: intent.kind,
        result: "unavailable",
        reason: "dependency_error",
        evidence_ids: [],
        retry_action_id: retryId
      });
      continue;
    }

    if (intent.kind === "price_diff" || intent.kind === "compare") {
      await answerComparison(input, intent, snapshot);
      continue;
    }
    if (intent.kind === "price") {
      await answerPrice(input, intent, snapshot);
      continue;
    }
    if (intent.kind === "accessories") {
      await answerAccessories(input, intent, snapshot);
      continue;
    }
    if (
      intent.kind === "feature_check" ||
      intent.kind === "spec_check" ||
      intent.kind === "stock_check"
    ) {
      await answerSpecifications(input, intent, snapshot);
      continue;
    }
    if (intent.kind === "recommend") {
      await recommend(input, intent, snapshot);
      continue;
    }
  }
}
