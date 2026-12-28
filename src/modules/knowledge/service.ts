import { readFileSync } from "node:fs";
import path from "node:path";
import type { KnowledgeDocument, KnowledgeKind } from "./types.js";

export interface KnowledgeStoreData {
  approved_documents: KnowledgeDocument[];
}

export interface SearchKnowledgeInput {
  kind: KnowledgeKind;
  topic: string;
  channel?: "web" | "shopee" | "marketplace" | "unspecified";
  product_id?: string | null;
  variant_id?: string | null;
  now?: Date;
}

export interface SearchKnowledgeResult {
  status: "matched" | "not_found" | "wrong_channel" | "expired" | "conflict" | "no_guide";
  documents: KnowledgeDocument[];
  conflict_documents?: KnowledgeDocument[];
}

const TOPIC_KEYWORDS: Record<string, string[]> = {
  returns: ["đổi trả", "đổi hàng", "trả hàng", "hoàn trả", "doi tra", "doi hang"],
  refunds: ["hoàn tiền", "hoan tien"],
  warranty: ["bảo hành", "bao hanh"],
  shipping: ["giao hàng", "vận chuyển", "phí ship", "miễn phí ship", "freeship", "giao hang"],
  payment: ["thanh toán", "cod", "chuyển khoản", "thanh toan"],
  inspection: ["kiểm hàng", "kiểm tra đèn", "mở hộp", "kiem hang"],
  confirmation: ["xác nhận đơn", "gọi xác nhận", "xac nhan don"],
  cancellation: ["hủy đơn", "huy don"],
  usage_guide: ["hướng dẫn", "cách dùng", "lắp đặt", "cách lắp", "cách sạc", "huong dan"],
  safety_notice: ["cháy", "khói", "giật điện", "nổ", "mùi khét", "nóng bất thường", "an toàn"]
};

function foldText(text: string): string {
  return text
    .toLowerCase()
    .replaceAll("đ", "d")
    .normalize("NFD")
    .replace(/\p{M}/gu, "");
}

function docMatchesTopic(doc: KnowledgeDocument, topic: string): boolean {
  if (doc.topics && doc.topics.includes(topic)) return true;
  if (doc.clauses.some((c) => c.topic === topic || c.clause_id === topic)) return true;
  if (doc.topics?.length || doc.clauses.some((c) => c.topic)) return false;

  const keywords = TOPIC_KEYWORDS[topic] ?? [topic];
  const haystack = foldText(
    [
      doc.title,
      doc.content ?? "",
      ...(doc.aliases ?? []),
      ...doc.clauses.map((c) => `${c.clause_id} ${c.topic ?? ""} ${c.text ?? ""}`)
    ].join(" ")
  );

  return keywords.some((kw) => haystack.includes(foldText(kw)));
}

function isWithinEffectiveWindow(doc: KnowledgeDocument, now: Date): "active" | "not_started" | "expired" {
  const nowMs = now.getTime();
  if (doc.effective_from) {
    const fromMs = Date.parse(doc.effective_from);
    if (!Number.isFinite(fromMs) || nowMs < fromMs) return "not_started";
  }
  if (doc.effective_to) {
    const toMs = Date.parse(doc.effective_to);
    // Strict half-open interval [effective_from, effective_to): now >= effective_to is EXPIRED!
    if (!Number.isFinite(toMs) || nowMs >= toMs) return "expired";
  }
  return "active";
}

function matchesProductScope(
  doc: KnowledgeDocument,
  productId?: string | null,
  variantId?: string | null
): boolean {
  const hasProductScope = doc.applicable_product_ids.length > 0;
  const hasVariantScope = doc.applicable_variant_ids.length > 0;

  if (!hasProductScope && !hasVariantScope) return true;
  if (hasVariantScope) {
    return Boolean(variantId && doc.applicable_variant_ids.includes(variantId));
  }
  return Boolean(productId && doc.applicable_product_ids.includes(productId));
}

function hasConflictingContent(docs: KnowledgeDocument[]): boolean {
  if (docs.length < 2) return false;
  const normalizedTexts = new Set(
    docs.map((d) =>
      foldText(
        d.clauses
          .map((c) => c.text ?? JSON.stringify(c.value ?? {}))
          .join("|")
          .trim()
      )
    )
  );
  return normalizedTexts.size > 1;
}

export class KnowledgeService {
  private readonly documents: KnowledgeDocument[];

  constructor(documents: KnowledgeDocument[]) {
    // Strictly load ONLY approved documents (never unapproved review drafts)
    this.documents = documents.filter((d) => Boolean(d.approved_at));
  }

  static fromFile(filePath: string): KnowledgeService {
    const fullPath = path.resolve(process.cwd(), filePath);
    const parsed = JSON.parse(readFileSync(fullPath, "utf8")) as KnowledgeStoreData;
    return new KnowledgeService(Array.isArray(parsed.approved_documents) ? parsed.approved_documents : []);
  }

  /**
   * Read-only Tool 3: search_knowledge
   * Strictly enforces:
   * - approved_at != null
   * - revoked_at == null (or > now)
   * - sales_channel === "web" for web queries
   * - effective interval [effective_from, effective_to)
   * - supersedes_id exclusion
   * - product_id / variant_id scope
   * - conflict detection across multiple active authoritative documents
   */
  search(input: SearchKnowledgeInput): SearchKnowledgeResult {
    const now = input.now ?? new Date();
    const targetChannel = input.channel ?? "web";

    // Filter to matching kind & topic first so we can report accurate reason (wrong_channel vs expired vs not_found)
    const kindTopicDocs = this.documents.filter((doc) => {
      if (doc.kind !== input.kind) return false;
      if (!doc.approved_at || !(Date.parse(doc.approved_at) <= now.getTime())) return false;
      if (doc.revoked_at && !(Date.parse(doc.revoked_at) > now.getTime())) return false;
      return docMatchesTopic(doc, input.topic);
    });

    if (kindTopicDocs.length === 0) {
      return {
        status: input.kind === "usage_guide" ? "no_guide" : "not_found",
        documents: []
      };
    }

    // Channel filter (web policy NEVER accepts shopee/marketplace docs)
    const channelDocs = kindTopicDocs.filter((doc) => {
      if (input.kind === "policy") {
        return doc.sales_channel === targetChannel;
      }
      return doc.sales_channel === targetChannel || doc.sales_channel === "web";
    });

    if (channelDocs.length === 0) {
      return { status: "wrong_channel", documents: [] };
    }

    // Effective window filter
    const activeTimeDocs = channelDocs.filter(
      (doc) => isWithinEffectiveWindow(doc, now) === "active"
    );

    if (activeTimeDocs.length === 0) {
      const anyExpired = channelDocs.some((doc) => isWithinEffectiveWindow(doc, now) === "expired");
      return { status: anyExpired ? "expired" : "not_found", documents: [] };
    }

    // Supersedes resolution: drop documents superseded by another active approved doc
    const supersededIds = new Set(
      activeTimeDocs.map((d) => d.supersedes_id).filter((id): id is string => Boolean(id))
    );
    const currentDocs = activeTimeDocs.filter((d) => !supersededIds.has(d.document_id));

    // Scope filter (product_id / variant_id)
    const scopedDocs = currentDocs.filter((doc) =>
      matchesProductScope(doc, input.product_id, input.variant_id)
    );

    if (scopedDocs.length === 0) {
      return {
        status: input.kind === "usage_guide" ? "no_guide" : "not_found",
        documents: []
      };
    }

    // Prefer variant-specific > product-specific > global if applicable
    const variantSpecific = scopedDocs.filter((d) => d.applicable_variant_ids.length > 0);
    const productSpecific = scopedDocs.filter(
      (d) => d.applicable_variant_ids.length === 0 && d.applicable_product_ids.length > 0
    );
    const bestTier =
      variantSpecific.length > 0
        ? variantSpecific
        : productSpecific.length > 0
          ? productSpecific
          : scopedDocs;

    // A policy can contain unrelated clauses. Restrict both the rendered text
    // and its citations to the requested topic before checking for conflicts.
    const relevant = bestTier.flatMap((doc) => {
      const clauses = doc.clauses.filter((c) => (c.topic ?? c.clause_id) === input.topic);
      if (clauses.length) return [{ ...doc, clauses, content: undefined }];
      if ((doc.topics?.length ?? 0) > 1 || doc.clauses.some((c) => c.topic)) return [];
      return [doc];
    });
    if (!relevant.length) return { status: "not_found", documents: [] };
    if (hasConflictingContent(relevant)) {
      return {
        status: "conflict",
        documents: [],
        conflict_documents: relevant
      };
    }

    return {
      status: "matched",
      documents: relevant
    };
  }
}
