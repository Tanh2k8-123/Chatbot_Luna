import type {
  CatalogSnapshot,
  ChatStatus,
  Product,
  ProductCard,
  TurnOutcome,
  Variant
} from "../../../contracts/index.js";
import type { KnowledgeDocument } from "../../knowledge/index.js";
import { formatVnd } from "../../catalog/index.js";

export function aggregateStatus(outcomes: TurnOutcome[]): ChatStatus {
  const hasAnswered = outcomes.some((o) => o.result === "answered");
  const hasNonAnswered = outcomes.some((o) => o.result !== "answered");
  if (hasAnswered && hasNonAnswered) return "partial";
  if (outcomes.length > 0 && outcomes.every((o) => o.result === "answered")) return "answered";
  if (outcomes.some((o) => o.result === "contact_offered")) return "contact_offered";
  if (outcomes.some((o) => o.result === "clarify")) return "needs_clarification";
  if (outcomes.length > 0 && outcomes.every((o) => o.result === "no_match")) return "no_match";
  if (outcomes.length > 0 && outcomes.every((o) => o.result === "out_of_scope")) {
    return "out_of_scope";
  }
  return "unknown";
}
export function renderPolicyText(doc: KnowledgeDocument): string {
  const parts: string[] = [];
  for (const clause of doc.clauses) {
    if (clause.text) {
      parts.push(clause.text);
    } else if (clause.value) {
      const v = clause.value;
      if (clause.clause_id === "shipping" && typeof v.fee_vnd === "number") {
        const freeFrom =
          typeof v.free_from_subtotal_vnd === "number"
            ? ` miễn phí từ ${formatVnd(v.free_from_subtotal_vnd)}`
            : "";
        parts.push(`Phí giao hàng ${formatVnd(v.fee_vnd)}${freeFrom ? `,${freeFrom}` : ""}.`);
      } else if (clause.clause_id === "payment" && Array.isArray(v.methods)) {
        const methods = v.methods.map((method) =>
          method === "bank_transfer" ? "chuyển khoản ngân hàng" : String(method)
        );
        if (methods.length) parts.push("Hỗ trợ thanh toán qua " + methods.join(" hoặc ") + ".");
      } else if (clause.clause_id === "inspection" && v.cod_check_before_payment === true) {
        parts.push("Với đơn COD, bạn được kiểm tra đèn trước khi thanh toán.");
      } else if (clause.clause_id === "confirmation" && v.phone_confirmation_before_delivery === true) {
        parts.push("Shop sẽ gọi xác nhận đơn trước khi giao hàng.");
      }
    }
  }
  return parts.join(" ").trim() || doc.content || doc.title;
}

export function toProductCard(
  product: Product,
  variant: Variant,
  actionId: string,
  reason: string,
  snapshot: CatalogSnapshot,
  matchedFeatures: string[] = []
): ProductCard {
  const features = [...matchedFeatures];
  if (variant.verified_features.remote === true && !features.includes("remote")) {
    features.push("remote");
  }
  if (variant.verified_features.clock === true && !features.includes("clock")) {
    features.push("clock");
  }
  return {
    product_id: product.product_id,
    variant_id: variant.variant_id,
    action_id: actionId,
    name: product.name,
    variant_label: variant.label,
    price_vnd: variant.price_vnd,
    stock_status: variant.stock_status,
    image_url: product.image_url,
    product_url: product.product_url,
    matched_features: features,
    reason,
    source_updated_at: snapshot.source_updated_at
  };
}
