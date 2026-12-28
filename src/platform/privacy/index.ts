import crypto from "node:crypto";

export interface RedactionResult {
  redacted: string;
  hadPii: boolean;
  categories: string[];
}

const EMAIL_RE = /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi;
const SECRET_RE =
  /\b(?:Bearer\s+[A-Za-z0-9._-]+|sk-[A-Za-z0-9_-]{8,}|luna_sess_[A-Za-z0-9_-]{10,}|(?:api[_-]?key|token|secret)\s*[:=]\s*[^\s,;]{6,})\b/gi;
const ORDER_ID_RE =
  /(?:(?:mã\s*đơn(?:\s*hàng)?|đơn(?:\s*hàng)?|order)\s*(?:số|#|:)?\s*#?[A-Z0-9][A-Z0-9_-]{1,24}|#[A-Z0-9][A-Z0-9_-]{1,24})\b/gi;
const VN_PHONE_RE =
  /(?<!\d)(?:\+?84[\s.-]?|0)(?:3|5|7|8|9|2\d)(?:[\s.-]?\d){7,9}(?!\d)/g;
const ADDRESS_RE =
  /\b(?:số\s+\d+[A-Za-z0-9/-]*\s+(?:ngõ|ngách|hẻm|đường|phố)|(?:ngõ|ngách|hẻm)\s+\d+[A-Za-z0-9/-]*\s+[^,.\n]{2,40}|(?:phường|xã|quận|huyện)\s+[A-Za-zÀ-ỹ0-9\s]{2,30})/gi;

/**
 * Redacts phone numbers, emails, order IDs, detailed addresses and secrets
 * while preserving valid Luna catalog IDs (e.g. 43159104220) and prices (e.g. 152.150đ).
 */
export function redactPii(
  input: string,
  preservedCatalogIds: ReadonlySet<string> = new Set()
): RedactionResult {
  let out = input;
  const categories = new Set<string>();

  out = out.replace(SECRET_RE, () => {
    categories.add("secret");
    return "[BÍ_MẬT]";
  });

  out = out.replace(EMAIL_RE, () => {
    categories.add("email");
    return "[EMAIL]";
  });

  out = out.replace(ORDER_ID_RE, (match) => {
    // Preserve `#sp/<product_id>` URL hashes
    if (/^#sp\/\d+$/i.test(match.trim())) return match;
    const digits = match.replace(/\D/g, "");
    if (digits && preservedCatalogIds.has(digits)) return match;
    categories.add("order_id");
    return "[MÃ_ĐƠN]";
  });

  out = out.replace(VN_PHONE_RE, (match) => {
    const digits = match.replace(/\D/g, "");
    if (preservedCatalogIds.has(digits)) return match;
    categories.add("phone");
    return "[SĐT]";
  });

  out = out.replace(ADDRESS_RE, () => {
    categories.add("address");
    return "[ĐỊA_CHỈ]";
  });

  return {
    redacted: out,
    hadPii: categories.size > 0,
    categories: Array.from(categories)
  };
}

/**
 * Computes deterministic HMAC-SHA256 fingerprint of a normalized chat request payload.
 * Never stores raw user message for duplicate detection.
 */
export function computePayloadFingerprint(
  payload: {
    message: string;
    last_list_turn_id?: string | null;
    retry_of?: { turn_id: string; action_id: string } | null;
    page_context?: { product_id?: string | null; variant_id?: string | null } | null;
  },
  hmacKey: string
): string {
  const canonical = JSON.stringify({
    message: payload.message.trim().replace(/\s+/g, " "),
    last_list_turn_id: payload.last_list_turn_id ?? null,
    retry_of: payload.retry_of
      ? {
          turn_id: payload.retry_of.turn_id,
          action_id: payload.retry_of.action_id
        }
      : null,
    page_context: {
      product_id: payload.page_context?.product_id ?? null,
      variant_id: payload.page_context?.variant_id ?? null
    }
  });
  return crypto.createHmac("sha256", hmacKey).update(canonical).digest("hex");
}

export function stripSensitiveFromLog(obj: Record<string, unknown>): Record<string, unknown> {
  const forbiddenKeys = new Set([
    "authorization",
    "session_token",
    "llm_api_key",
    "payload_hmac_key",
    "database_url",
    "raw_prompt",
    "raw_response",
    "reasoning",
    "reasoning_content",
    "phone",
    "email",
    "address"
  ]);
  const clean: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (forbiddenKeys.has(k.toLowerCase())) continue;
    if (typeof v === "string") {
      clean[k] = redactPii(v).redacted;
    } else if (v && typeof v === "object" && !Array.isArray(v)) {
      clean[k] = stripSensitiveFromLog(v as Record<string, unknown>);
    } else {
      clean[k] = v;
    }
  }
  return clean;
}
