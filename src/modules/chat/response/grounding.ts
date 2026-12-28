import type { LlmSynthesisOutput } from "../../../platform/llm/index.js";
import { formatVnd, type SearchCandidate } from "../../catalog/index.js";
import { foldVi } from "../understanding/nlu.js";
import type { CatalogSnapshot, Citation, Product, TurnOutcome, Variant } from "../../../contracts/index.js";
import type { KnowledgeDocument } from "../../knowledge/index.js";

export interface VerifiedFactRecord {
  id: string;
  kind: Citation["kind"];
  version: string;
  variant_id?: string;
  product_id?: string;
  field?: string;
  value?: unknown;
  document_id?: string;
  clause_id?: string;
  sales_channel?: string;
}

/**
 * Shared evidence registry for both M1 and M2.
 * Every catalog or knowledge claim must register an explicit verified fact bound to
 * (variant_id, field, value, version) or (document_id, clause_id, version, sales_channel).
 */
export class EvidenceRegistry {
  readonly citations: Citation[] = [];
  readonly facts = new Map<string, VerifiedFactRecord>();
  private nextIdx = 1;

  addCatalogFact(params: {
    version: string;
    variant_id: string;
    product_id?: string;
    field: string;
    value?: unknown;
  }): string {
    const existing = this.citations.find(
      (c) =>
        c.kind === "catalog" &&
        c.version === params.version &&
        c.variant_id === params.variant_id &&
        c.field === params.field
    );
    if (existing) return existing.id;

    const id = `e${this.nextIdx++}`;
    this.citations.push({
      id,
      kind: "catalog",
      version: params.version,
      variant_id: params.variant_id,
      field: params.field
    });
    this.facts.set(id, {
      id,
      kind: "catalog",
      version: params.version,
      variant_id: params.variant_id,
      product_id: params.product_id,
      field: params.field,
      value: params.value
    });
    return id;
  }

  addKnowledgeClauses(doc: KnowledgeDocument): string[] {
    if (!doc.clauses.length) return [this.addKnowledgeFact({ doc })];
    return doc.clauses.map(({ clause_id }) => this.addKnowledgeFact({ doc, clause_id }));
  }

  addKnowledgeFact(params: {
    doc: KnowledgeDocument;
    clause_id?: string;
  }): string {
    const clauseId = params.clause_id ?? params.doc.clauses[0]?.clause_id ?? params.doc.document_id;
    const existing = this.citations.find(
      (c) =>
        c.kind === params.doc.kind &&
        c.version === params.doc.version &&
        c.document_id === params.doc.document_id &&
        c.clause_id === clauseId
    );
    if (existing) return existing.id;

    const id = `e${this.nextIdx++}`;
    this.citations.push({
      id,
      kind: params.doc.kind,
      version: params.doc.version,
      document_id: params.doc.document_id,
      clause_id: clauseId,
      title: params.doc.title,
      source_url: params.doc.source_url
    });
    this.facts.set(id, {
      id,
      kind: params.doc.kind,
      version: params.doc.version,
      document_id: params.doc.document_id,
      clause_id: clauseId,
      sales_channel: params.doc.sales_channel
    });
    return id;
  }

  /**
   * Verifies that every cited_evidence_id exists in this turn's registry
   * and (if requiredFields specified) proves the claimed field(s).
   * A price_vnd citation NEVER proves stock_status, remote, or warranty.
   */
  verifyEvidenceIds(
    ids: string[],
    opts?: { allowedFields?: ReadonlySet<string> }
  ): { ok: true; matchedFacts: VerifiedFactRecord[] } | { ok: false; reason: string } {
    if (ids.length === 0) {
      return { ok: false, reason: "missing_evidence_ids" };
    }
    const matchedFacts: VerifiedFactRecord[] = [];
    for (const id of ids) {
      const fact = this.facts.get(id);
      if (!fact) {
        return { ok: false, reason: `unknown_evidence_id:${id}` };
      }
      if (opts?.allowedFields && fact.field && !opts.allowedFields.has(fact.field)) {
        return { ok: false, reason: `field_mismatch:${id}:${fact.field}` };
      }
      matchedFacts.push(fact);
    }
    return { ok: true, matchedFacts };
  }
}

/**
 * Approved general guidance template catalog (shop-safe aesthetic & ergonomic guidance).
 * Backend ALWAYS renders customer-facing Vietnamese text from this allowlist rather than
 * passing raw unverified LLM prose (`general_tip`) through a regex/banlist filter.
 */
export const APPROVED_GUIDANCE_TEMPLATES = {
  small_desk_space:
    "Với góc học nhỏ gọn, bạn có thể ưu tiên kiểu đèn kẹp bàn hoặc gắn tường/nam châm để đỡ chiếm mặt bàn, và chỉnh hướng ánh sáng tập trung vào khu vực sách vở.",
  reading_corner_layout:
    "Khi bố trí góc đọc sách, bạn nên đặt đèn lệch về phía tay không thuận để hạn chế đổ bóng lên trang sách, chỉnh góc chiếu nghiêng tránh rọi thẳng vào mắt và giữ ánh sáng nền trong phòng dịu nhẹ để đỡ mỏi mắt.",
  color_pairing_white_desk:
    "Bàn màu trắng thường dễ phối với đèn màu trắng để đồng bộ tối giản, hoặc màu đen/xám để tạo điểm nhấn tương phản nhẹ nhàng.",
  color_pairing_general:
    "Bạn có thể phối màu đèn đồng tông với mặt bàn để tạo cảm giác gọn gàng, hoặc chọn màu tương phản nhẹ (trắng, đen, trung tính) để tạo điểm nhấn cho góc học tập.",
  study_lighting_ergonomics:
    "Bạn nên chọn kiểu dáng gọn nhẹ phù hợp mặt bàn, đặt đèn lệch phía tay không thuận để tránh đổ bóng khi viết và ưu tiên ánh sáng dịu, không gây chói mắt.",
  night_lamp_placement:
    "Với đèn ngủ, bạn nên đặt ở vị trí thấp ngang hoặc thấp hơn tầm mắt gần đầu giường, chọn ánh sáng ấm dịu và tránh chiếu trực tiếp vào mặt để dễ thư giãn."
} as const;

export type ApprovedGuidanceCode = keyof typeof APPROVED_GUIDANCE_TEMPLATES;

export const ALLOWED_GUIDANCE_CODES = Object.keys(
  APPROVED_GUIDANCE_TEMPLATES
) as ApprovedGuidanceCode[];

export function selectApprovedGuidanceCode(
  rawMessage: string,
  proposedCode?: string | null
): ApprovedGuidanceCode {
  const q = foldVi(rawMessage);
  // A valid template identifier is not evidence of the customer's desk color.
  const asksColor = /\b(?:phoi mau|hop mau|mau sac|mau nao hop|decor|tham my)\b/.test(q) ||
    /\bmàu\b/iu.test(rawMessage.toLowerCase());
  const whiteDesk = /\b(?:ban(?: hoc)? (?:mau )?trang|mat ban trang)\b/.test(q);
  if (asksColor && whiteDesk) return "color_pairing_white_desk";
  if (/\b(?:goc hoc|goc lam viec|ban hoc|mat ban|ban|phong|khong gian)\b.{0,20}\b(?:nho|hep|chat|gon)\b/.test(q)) {
    return "small_desk_space";
  }
  if (proposedCode && ALLOWED_GUIDANCE_CODES.includes(proposedCode as ApprovedGuidanceCode)) {
    if (!proposedCode.startsWith("color_pairing_")) return proposedCode as ApprovedGuidanceCode;
    if (asksColor) return "color_pairing_general";
  }
  if (/(?:goc doc sach|doc sach|bo tri goc|bo tri ban|sap xep ban|dat den)/.test(q)) {
    return "reading_corner_layout";
  }
  if (/(?:chat|vuong|nho|gon|ky tuc|ktx|hep|tiet kiem)/.test(q)) {
    return "small_desk_space";
  }
  if (asksColor || /(?:phoi|tham my|decor|phong cach)/.test(q)) {
    return "color_pairing_general";
  }
  if (/(?:den ngu|phong ngu|dau giuong)/.test(q)) {
    return "night_lamp_placement";
  }
  return "study_lighting_ergonomics";
}

export function renderApprovedGeneralGuidance(
  rawMessage: string,
  proposedCode?: string | null
): {
  code: ApprovedGuidanceCode;
  text: string;
  label: "Gợi ý chung";
  outcome: TurnOutcome;
} {
  const code = selectApprovedGuidanceCode(rawMessage, proposedCode);
  const template = APPROVED_GUIDANCE_TEMPLATES[code];
  return {
    code,
    text: `Gợi ý chung — ${template}`,
    label: "Gợi ý chung",
    outcome: {
      intent: "general_guidance",
      result: "answered",
      reason: "general_guidance",
      evidence_ids: [],
      label: "Gợi ý chung"
    }
  };
}

/**
 * Evaluates an LLM synthesis payload strictly against the turn's EvidenceRegistry.
 * Policy (Phase 1 #7 & #8):
 * - All sales facts, prices, stock, warranty, features and commitments MUST be code-built.
 * - Free-form LLM prose (`summary`) is NEVER emitted verbatim to customers because
 *   validating cited_evidence_ids or regex alone cannot prove free-form prose has no
 *   fabricated claims (e.g., citing price_vnd IDs while asserting stock or 99-year warranty).
 */
export function auditSynthesisOutput(
  syn: LlmSynthesisOutput,
  registry: EvidenceRegistry
): { accepted: false; reason: string } {
  const evCheck = registry.verifyEvidenceIds(syn.cited_evidence_ids);
  if (!evCheck.ok) {
    return { accepted: false, reason: evCheck.reason };
  }
  // Free-form sales prose is structurally disallowed by grounded renderer policy:
  // backend always renders verified comparison text from structured catalog facts.
  return { accepted: false, reason: "freeform_sales_prose_disabled_use_code_renderer" };
}

export interface GroundedComparisonResult {
  text: string;
  evidenceIds: string[];
  perItemLines: string[];
  synthesisEvidence: Array<{ evidence_id: string; summary: string }>;
}

/**
 * Code-built comparison renderer used by both M1 and M2.
 * - Preserves exact requested item order.
 * - Binds every stated fact (price, remote, clock, accessories) to an explicit citation.
 * - Computes exact price difference in code when comparing 2 items with known prices.
 * - Never claims stock is available when unknown, and never claims desk-size fit from lamp length.
 */
export function renderGroundedComparison(params: {
  items: Array<{ product: Product; variant: Variant }>;
  rawQuestion: string;
  snapshot: CatalogSnapshot;
  registry: EvidenceRegistry;
}): GroundedComparisonResult {
  const { items, rawQuestion, snapshot, registry } = params;
  const q = foldVi(rawQuestion);
  const focusOnlyPriceAndRemote =
    /\b(?:theo gia va remote|gia va remote|gia va dieu khien)\b/.test(q) &&
    !/\b(?:phu kien|cu sac|day sac|ton kho)\b/.test(q);
  const asksAccessories = /\b(?:phu kien|cu sac|day sac|day usb)\b/.test(q);
  const asksClock = /\b(?:dong ho|xem gio)\b/.test(q);

  const evidenceIds: string[] = [];
  const perItemLines: string[] = [];
  const synthesisEvidence: Array<{ evidence_id: string; summary: string }> = [];

  for (const { product, variant } of items) {
    const itemParts: string[] = [];

    // Price fact
    let primaryEvId: string | null = null;
    if (variant.price_vnd !== null) {
      const ePrice = registry.addCatalogFact({
        version: snapshot.catalog_version,
        variant_id: variant.variant_id,
        product_id: product.product_id,
        field: "price_vnd",
        value: variant.price_vnd
      });
      primaryEvId = ePrice;
      evidenceIds.push(ePrice);
      itemParts.push(`giá ${formatVnd(variant.price_vnd)}`);
    } else {
      itemParts.push("chưa xác nhận giá");
    }

    // Remote fact (explicitly cited whenever verified boolean)
    if (variant.verified_features.remote === true || variant.verified_features.remote === false) {
      const eRemote = registry.addCatalogFact({
        version: snapshot.catalog_version,
        variant_id: variant.variant_id,
        product_id: product.product_id,
        field: "verified_features.remote",
        value: variant.verified_features.remote
      });
      evidenceIds.push(eRemote);
      itemParts.push(variant.verified_features.remote ? "có remote" : "không có remote");
    } else {
      itemParts.push("chưa rõ remote");
    }

    // Clock fact (when asked or when verified on variants being compared)
    if (
      asksClock ||
      (!focusOnlyPriceAndRemote &&
        (variant.verified_features.clock === true || variant.verified_features.clock === false))
    ) {
      if (variant.verified_features.clock === true || variant.verified_features.clock === false) {
        const eClock = registry.addCatalogFact({
          version: snapshot.catalog_version,
          variant_id: variant.variant_id,
          product_id: product.product_id,
          field: "verified_features.clock",
          value: variant.verified_features.clock
        });
        evidenceIds.push(eClock);
        itemParts.push(variant.verified_features.clock ? "có đồng hồ" : "không có đồng hồ");
      } else if (asksClock) {
        itemParts.push("chưa rõ đồng hồ");
      }
    }

    // Accessories (always include if asked or general compare, omit clutter if user asked strictly "theo giá và remote")
    if (!focusOnlyPriceAndRemote || asksAccessories) {
      if (variant.accessories_complete) {
        const eAcc = registry.addCatalogFact({
          version: snapshot.catalog_version,
          variant_id: variant.variant_id,
          product_id: product.product_id,
          field: "included_accessories",
          value: variant.included_accessories
        });
        evidenceIds.push(eAcc);
        itemParts.push(
          `phụ kiện gồm ${(variant.included_accessories ?? []).join(", ") || "không có"} (đầy đủ)`
        );
      } else if (variant.included_accessories?.length) {
        const eAcc = registry.addCatalogFact({
          version: snapshot.catalog_version,
          variant_id: variant.variant_id,
          product_id: product.product_id,
          field: "included_accessories",
          value: variant.included_accessories
        });
        evidenceIds.push(eAcc);
        itemParts.push(
          `đã ghi nhận ${variant.included_accessories.join(", ")}, chưa xác nhận đầy đủ các phụ kiện khác (như củ sạc)`
        );
      } else {
        itemParts.push("chưa xác nhận danh sách phụ kiện");
      }
    }

    const line = `${variant.label} (${product.name}): ${itemParts.join(", ")}.`;
    perItemLines.push(line);
    if (primaryEvId) {
      synthesisEvidence.push({ evidence_id: primaryEvId, summary: line });
    }
  }

  // Code-computed price difference when comparing exactly 2 items with verified prices
  const summaryParts = [...perItemLines];
  if (
    items.length === 2 &&
    items[0]!.variant.price_vnd !== null &&
    items[1]!.variant.price_vnd !== null
  ) {
    const p1 = items[0]!.variant.price_vnd!;
    const p2 = items[1]!.variant.price_vnd!;
    const diff = Math.abs(p1 - p2);
    if (diff === 0) {
      summaryParts.push("Hai mẫu hiện có cùng mức giá.");
    } else {
      const cheaper = p1 < p2 ? items[0]!.variant.label : items[1]!.variant.label;
      summaryParts.push(`Chênh lệch giá giữa hai mẫu là ${formatVnd(diff)} (${cheaper} thấp hơn).`);
    }
  }

  return {
    text: summaryParts.join(" "),
    evidenceIds: Array.from(new Set(evidenceIds)),
    perItemLines,
    synthesisEvidence
  };
}

/**
 * Code-built recommendation summary grounded in search_products output.
 * Registers citations for price_vnd and verified matched required features.
 */
export function renderGroundedRecommendation(params: {
  matches: SearchCandidate[];
  snapshot: CatalogSnapshot;
  registry: EvidenceRegistry;
  preferredBudgetVnd: number | null;
  hasHardBudget: boolean;
  requiredFeatures: string[];
  rawQuestion: string;
}): {
  text: string;
  evidenceIds: string[];
} {
  const { matches, snapshot, registry, preferredBudgetVnd, hasHardBudget, requiredFeatures, rawQuestion } =
    params;
  const evidenceIds: string[] = [];
  const summaryList: string[] = [];

  for (const cand of matches) {
    if (cand.variant.price_vnd !== null) {
      const ePrice = registry.addCatalogFact({
        version: snapshot.catalog_version,
        variant_id: cand.variant.variant_id,
        product_id: cand.product.product_id,
        field: "price_vnd",
        value: cand.variant.price_vnd
      });
      evidenceIds.push(ePrice);
    }
    for (const req of requiredFeatures) {
      if (req === "remote" || req === "clock" || req === "timer") {
        const val = cand.variant.verified_features[req];
        if (val === true) {
          const eFeat = registry.addCatalogFact({
            version: snapshot.catalog_version,
            variant_id: cand.variant.variant_id,
            product_id: cand.product.product_id,
            field: `verified_features.${req}`,
            value: true
          });
          evidenceIds.push(eFeat);
        }
      }
    }
    summaryList.push(
      `${cand.product.name} — ${cand.variant.label} (${cand.variant.price_vnd !== null ? formatVnd(cand.variant.price_vnd) : "chưa rõ giá"})`
    );
  }

  const hasUnknownStock = matches.some((m) => m.variant.stock_status === "unknown");
  const stockNote = hasUnknownStock
    ? " Lưu ý: trạng thái tồn kho hiện chưa có nguồn trực tiếp nên cần kiểm tra lại với shop."
    : "";

  const q = foldVi(rawQuestion);
  const asksSmallDesk = /\b(?:ban nho|ban hep|ban chat|goc nho)\b/.test(q);
  const deskNote = asksSmallDesk
    ? " Mình chưa có kích thước chân đế để xác nhận đèn có vừa mặt bàn của bạn hay không."
    : "";

  const approxNote =
    preferredBudgetVnd !== null
      ? hasHardBudget
        ? ` (giữ giới hạn giá và xếp ưu tiên gần mức khoảng ${formatVnd(preferredBudgetVnd)})`
        : ` (xếp ưu tiên gần mức khoảng ${formatVnd(preferredBudgetVnd)})`
      : "";

  return {
    text: `Mình tìm thấy ${matches.length} lựa chọn phù hợp${approxNote}: ${summaryList.join("; ")}.${stockNote}${deskNote}`,
    evidenceIds: Array.from(new Set(evidenceIds))
  };
}
