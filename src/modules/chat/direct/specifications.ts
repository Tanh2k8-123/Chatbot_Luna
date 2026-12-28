import type { CatalogSnapshot } from "../../../contracts/index.js";
import { describeStockStatus } from "../../catalog/index.js";
import type { DetectedIntent } from "../understanding/nlu.js";
import type { DirectInput } from "./input.js";
import { resolveSingleVariantOrClarify } from "./variant.js";

export async function answerSpecifications(
  input: DirectInput,
  intent: DetectedIntent,
  snapshot: CatalogSnapshot
): Promise<void> {
  const { draft, targetProducts, targetVariants } = input;
  const { state, registry, outcomes, knowledgeGaps, answerParts, addContactActionsOnce } = draft;
  if (intent.kind === "feature_check") {
    const featureKey = intent.featureKey ?? "remote";
    const target = resolveSingleVariantOrClarify(targetProducts, targetVariants, snapshot, state);
    if (target.kind === "clarify") {
      const opts = target.variants.map((v) => v.label);
      const q = `Bạn đang hỏi phiên bản nào của ${target.product.name}?`;
      answerParts.push(q);
      draft.followUp = { question: q, options: opts };
      state.pending_question = {
        intent: "feature_check",
        field: "variant",
        ask_count: 1,
        product_id: target.product.product_id,
        variant_ids: target.variants.map((v) => v.variant_id),
        topic: featureKey
      };
      outcomes.push({
        intent: "feature_check",
        result: "clarify",
        reason: "ambiguous_variant",
        evidence_ids: []
      });
    } else if (target.kind === "none") {
      answerParts.push("Bạn đang hỏi tính năng của mẫu đèn nào?");
      outcomes.push({
        intent: "feature_check",
        result: "clarify",
        reason: "missing_product",
        evidence_ids: []
      });
    } else {
      const { product, variant } = target;
      state.current_product_id = product.product_id;
      state.current_variant_id = variant.variant_id;
      const val = variant.verified_features[featureKey];
      const labelVi =
        featureKey === "remote"
          ? "remote (điều khiển từ xa)"
          : featureKey === "clock"
            ? "đồng hồ"
            : featureKey === "timer"
              ? "hẹn giờ"
              : featureKey;
      if (val === true || val === false) {
        const evId = registry.addCatalogFact({
          version: snapshot.catalog_version,
          variant_id: variant.variant_id,
          product_id: product.product_id,
          field: `verified_features.${featureKey}`,
          value: val
        });
        answerParts.push(
          val
            ? `${variant.label} (${product.name}) có ${labelVi}.`
            : `${variant.label} (${product.name}) không có ${labelVi}.`
        );
        outcomes.push({
          intent: "feature_check",
          result: "answered",
          reason: "verified",
          evidence_ids: [evId],
          variant_id: variant.variant_id
        });
      } else {
        answerParts.push(
          `Mình chưa có dữ liệu xác nhận ${variant.label} có ${labelVi} hay không. Bạn có thể sao chép câu hỏi để hỏi trực tiếp shop nhé.`
        );
        outcomes.push({
          intent: "feature_check",
          result: "unknown",
          reason: "missing_field",
          evidence_ids: [],
          variant_id: variant.variant_id,
          field: featureKey
        });
        knowledgeGaps.push({
          intent: "feature_check",
          variant_id: variant.variant_id,
          field: featureKey,
          reason: "missing_field",
          source_version: snapshot.catalog_version
        });
        addContactActionsOnce(`${variant.label} có ${labelVi} không?`, product, variant);
      }
    }
    return;
  }

  if (intent.kind === "spec_check") {
    const specField = intent.specField ?? "lumen";
    const target = resolveSingleVariantOrClarify(targetProducts, targetVariants, snapshot, state);
    const variant = target.kind === "resolved" ? target.variant : undefined;
    const product = target.kind === "resolved" ? target.product : targetProducts[0];

    if (specField === "length_cm" && variant?.dimensions.length_cm) {
      const evId = registry.addCatalogFact({
        version: snapshot.catalog_version,
        variant_id: variant.variant_id,
        product_id: product?.product_id,
        field: "dimensions.length_cm",
        value: variant.dimensions.length_cm
      });
      answerParts.push(
        `Theo nhãn phiên bản ${variant.label}, chiều dài ghi nhận là ${variant.dimensions.length_cm}cm.`
      );
      outcomes.push({
        intent: "spec_check",
        result: "answered",
        reason: "verified",
        evidence_ids: [evId],
        variant_id: variant.variant_id
      });
    } else if (specField === "battery_mah" && variant?.verified_features.battery_mah) {
      const evId = registry.addCatalogFact({
        version: snapshot.catalog_version,
        variant_id: variant.variant_id,
        product_id: product?.product_id,
        field: "verified_features.battery_mah",
        value: variant.verified_features.battery_mah
      });
      answerParts.push(
        `Phiên bản ${variant.label} ghi nhận dung lượng pin ${variant.verified_features.battery_mah}mAh.`
      );
      outcomes.push({
        intent: "spec_check",
        result: "answered",
        reason: "verified",
        evidence_ids: [evId],
        variant_id: variant.variant_id
      });
    } else {
      const specLabel =
        specField === "lumen"
          ? "quang thông (lumen)"
          : specField === "watt"
            ? "công suất (W)"
            : specField === "cri"
              ? "chỉ số hoàn màu (CRI)"
              : specField === "color_temp"
                ? "nhiệt độ màu"
                : specField === "length_cm"
                  ? "kích thước chiều dài"
                  : "dung lượng pin";
      const targetName = variant?.label ?? product?.name ?? "mẫu đèn này";
      answerParts.push(
        `Mình chưa có thông số ${specLabel} đã xác minh cho ${targetName}. Bạn có thể sao chép câu hỏi để nhờ shop xác nhận nhé.`
      );
      outcomes.push({
        intent: "spec_check",
        result: "unknown",
        reason: "missing_field",
        evidence_ids: [],
        variant_id: variant?.variant_id,
        field: specField
      });
      knowledgeGaps.push({
        intent: "spec_check",
        variant_id: variant?.variant_id ?? "",
        field: specField,
        reason: "missing_field",
        source_version: snapshot.catalog_version
      });
      addContactActionsOnce(`Thông số ${specLabel} của ${targetName} là bao nhiêu?`, product, variant);
    }
    return;
  }

  if (intent.kind === "stock_check") {
    const target = resolveSingleVariantOrClarify(targetProducts, targetVariants, snapshot, state);
    if (target.kind === "clarify") {
      const opts = target.variants.map((v) => v.label);
      const q = `Bạn muốn kiểm tra tồn kho của phiên bản nào thuộc ${target.product.name}?`;
      answerParts.push(q);
      draft.followUp = { question: q, options: opts };
      state.pending_question = {
        intent: "stock_check",
        field: "variant",
        ask_count: 1,
        product_id: target.product.product_id,
        variant_ids: target.variants.map((v) => v.variant_id)
      };
      outcomes.push({
        intent: "stock_check",
        result: "clarify",
        reason: "ambiguous_variant",
        evidence_ids: []
      });
    } else if (target.kind === "none") {
      answerParts.push("Bạn muốn kiểm tra tồn kho mẫu đèn nào?");
      outcomes.push({
        intent: "stock_check",
        result: "clarify",
        reason: "missing_product",
        evidence_ids: []
      });
    } else {
      const { product, variant } = target;
      state.current_product_id = product.product_id;
      state.current_variant_id = variant.variant_id;
      if (variant.stock_status === "unknown") {
        answerParts.push(
          `Hiện tại mình chưa có dữ liệu tồn kho trực tiếp cho ${variant.label} (trạng thái cần kiểm tra tồn kho với shop). Bạn có thể sao chép câu hỏi để hỏi shop nhé.`
        );
        outcomes.push({
          intent: "stock_check",
          result: "unknown",
          reason: "missing_field",
          evidence_ids: [],
          variant_id: variant.variant_id,
          field: "stock_status"
        });
        knowledgeGaps.push({
          intent: "stock_check",
          variant_id: variant.variant_id,
          field: "stock_status",
          reason: "missing_field",
          source_version: snapshot.catalog_version
        });
        addContactActionsOnce(`${variant.label} hiện còn hàng không?`, product, variant);
      } else {
        const evId = registry.addCatalogFact({
          version: snapshot.catalog_version,
          variant_id: variant.variant_id,
          product_id: product.product_id,
          field: "stock_status",
          value: variant.stock_status
        });
        answerParts.push(`${variant.label} hiện đang ${describeStockStatus(variant.stock_status)}.`);
        outcomes.push({
          intent: "stock_check",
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
