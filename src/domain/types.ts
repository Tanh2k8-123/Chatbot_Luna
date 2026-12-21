export type ProductCategory = "study_lamp" | "night_lamp" | "accessory";
export type StockStatus = "in_stock" | "out_of_stock" | "unknown";
export type BudgetOperator = "lt" | "lte" | "range";

export interface VerifiedFeatures {
  remote?: boolean | null;
  clock?: boolean | null;
  timer?: boolean | null;
  battery_mah?: number | null;
  mount_type?: "clamp" | "wall_mount" | "desk_stand" | "foldable" | null;
  [key: string]: boolean | number | string | null | undefined;
}

export interface Product {
  product_id: string;
  name: string;
  category: ProductCategory;
  active: boolean;
  product_url: string;
  image_url: string | null;
  listing_price_vnd: number;
  description?: string;
}

export interface Variant {
  variant_id: string;
  product_id: string;
  category: ProductCategory;
  label: string;
  source_option: string;
  price_vnd: number | null;
  stock_status: StockStatus;
  verified_features: VerifiedFeatures;
  dimensions: { length_cm?: number };
  included_accessories: string[] | null;
  accessories_complete: boolean;
  evidence: string;
}

export interface CatalogSnapshot {
  source_id: string;
  source_updated_at: string | null;
  retrieved_at: string;
  catalog_version: string;
  currency: "VND";
  products: Product[];
  variants: Variant[];
  synthetic?: boolean;
}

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

export interface ApprovedContactConfig {
  version: string | null;
  approved: boolean;
  phone: string | null;
  url: string | null;
  hours?: string | null;
  valid_until: string | null;
  revoked_at?: string | null;
}

export interface FreshnessConfig {
  price_vnd: {
    mode: "refresh_per_turn" | "ttl_cache" | "fixture_fresh";
    max_age_seconds?: number;
    if_refresh_fails: null | "allow_stale";
  };
  stock_status: {
    mode: "no_source" | "live" | "fixture";
    default: StockStatus;
  };
  policies: {
    mode: "approved_web_only";
  };
  contact: {
    mode: "disabled" | "approved_config";
  };
}

export interface PendingQuestion {
  intent: string;
  field: string;
  ask_count: number;
  product_id: string | null;
  variant_ids: string[];
  topic?: string | null;
}

export interface ConversationState {
  category: ProductCategory | null;
  budget_amount_vnd: number | null;
  budget_min_vnd: number | null;
  budget_operator: BudgetOperator | null;
  preferred_budget_vnd: number | null;
  required_features: string[];
  preferred_features: string[];
  excluded_features: string[];
  require_in_stock: boolean;
  mount_type: "clamp" | "wall_mount" | "desk_stand" | "foldable" | null;
  current_product_id: string | null;
  current_variant_id: string | null;
  last_recommended_variant_ids: string[];
  last_catalog_version: string | null;
  pending_question: PendingQuestion | null;
  last_list_turn_id: string | null;
  shop_handling_zalo_issue: boolean;
  recent_turns: Array<{ role: "user" | "assistant"; text: string }>;
}

export function createInitialState(): ConversationState {
  return {
    category: null,
    budget_amount_vnd: null,
    budget_min_vnd: null,
    budget_operator: null,
    preferred_budget_vnd: null,
    required_features: [],
    preferred_features: [],
    excluded_features: [],
    require_in_stock: false,
    mount_type: null,
    current_product_id: null,
    current_variant_id: null,
    last_recommended_variant_ids: [],
    last_catalog_version: null,
    pending_question: null,
    last_list_turn_id: null,
    shop_handling_zalo_issue: false,
    recent_turns: []
  };
}

export type OutcomeResult =
  | "answered"
  | "clarify"
  | "no_match"
  | "unknown"
  | "out_of_scope"
  | "contact_offered"
  | "unavailable";

export type ChatStatus =
  | "answered"
  | "partial"
  | "needs_clarification"
  | "no_match"
  | "unknown"
  | "out_of_scope"
  | "contact_offered";

export interface TurnOutcome {
  intent: string;
  result: OutcomeResult;
  reason: string;
  evidence_ids: string[];
  variant_id?: string;
  field?: string;
  retry_action_id?: string;
  label?: string;
}

export interface Citation {
  id: string;
  kind: "catalog" | "policy" | "faq" | "usage_guide" | "safety_notice";
  version: string;
  variant_id?: string;
  field?: string;
  document_id?: string;
  clause_id?: string;
  title?: string;
  source_url?: string | null;
}

export interface ProductCard {
  product_id: string;
  variant_id: string;
  action_id: string;
  name: string;
  variant_label: string;
  price_vnd: number | null;
  stock_status: StockStatus;
  image_url: string | null;
  product_url: string;
  matched_features: string[];
  reason: string;
  source_updated_at: string | null;
}

export type ActionType =
  | "open_zalo"
  | "copy_number"
  | "copy_question"
  | "open_product"
  | "retry"
  | "browse_catalog";

export interface TurnAction {
  id: string;
  type: ActionType;
  text?: string;
  phone?: string;
  url?: string;
  hours?: string | null;
  product_id?: string;
  variant_id?: string;
  retry_intent?: string;
  retry_payload?: Record<string, unknown>;
}

export interface FollowUp {
  question: string;
  options: string[];
}

export interface ChatRequestBody {
  client_message_id: string;
  message: string;
  last_list_turn_id?: string | null;
  retry_of?: {
    turn_id: string;
    action_id: string;
  } | null;
  page_context?: {
    product_id?: string | null;
    variant_id?: string | null;
  } | null;
}

export interface ChatResponseBody {
  request_id: string;
  turn_id: string;
  conversation_id: string;
  status: ChatStatus;
  answer: string;
  products: ProductCard[];
  citations: Citation[];
  follow_up: FollowUp | null;
  catalog_version: string | null;
  contact_version: string | null;
  outcomes: TurnOutcome[];
  actions: TurnAction[];
  general_guidance_label?: string | null;
}

export interface ApiErrorBody {
  request_id: string;
  code: string;
  message: string;
  retryable: boolean;
  retry_after_seconds?: number;
}
