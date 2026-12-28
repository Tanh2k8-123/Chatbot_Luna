export type KnowledgeKind = "policy" | "faq" | "usage_guide" | "safety_notice";

export interface KnowledgeClause {
  clause_id: string;
  topic?: string;
  text?: string;
  value?: Record<string, unknown>;
}

export interface KnowledgeDocument {
  document_id: string;
  kind: KnowledgeKind;
  title: string;
  content?: string;
  sales_channel: "web" | "shopee" | "marketplace" | "unspecified";
  applicable_product_ids: string[];
  applicable_variant_ids: string[];
  effective_from: string | null;
  effective_to: string | null;
  version: string;
  source_url: string | null;
  approved_at: string | null;
  revoked_at: string | null;
  supersedes_id: string | null;
  topics?: string[];
  aliases?: string[];
  clauses: KnowledgeClause[];
}
