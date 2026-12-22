import type {
  BudgetOperator,
  CatalogSnapshot,
  Product,
  ProductCategory,
  Variant
} from "./types.js";

export function foldVi(input: string): string {
  return input
    .toLowerCase()
    .replaceAll("đ", "d")
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .replace(/\s+/g, " ")
    .trim();
}

export interface ParsedBudget {
  budget_amount_vnd: number | null;
  budget_min_vnd: number | null;
  budget_operator: BudgetOperator | null;
  preferred_budget_vnd: number | null;
}

function parseMoneyToken(numRaw: string, unitRaw: string | undefined): number | null {
  const unit = foldVi(unitRaw ?? "");
  const cleaned = numRaw.trim();
  if (!cleaned) return null;

  if (unit === "tr" || unit === "trieu") {
    const val = Number.parseFloat(cleaned.replace(",", "."));
    return Number.isFinite(val) ? Math.round(val * 1_000_000) : null;
  }
  if (unit === "k" || unit === "nghin" || unit === "ngan" || unit === "canh") {
    const val = Number.parseFloat(cleaned.replace(",", "."));
    return Number.isFinite(val) ? Math.round(val * 1_000) : null;
  }
  // Full VND like 150.000đ or 200000
  const digits = cleaned.replace(/[.,\s]/g, "");
  const val = Number.parseInt(digits, 10);
  if (!Number.isFinite(val) || val < 1000) return null;
  return val;
}

export function parseBudget(rawText: string): ParsedBudget {
  const text = foldVi(rawText);

  // Range: "tu 100k den 200k" / "100k - 200k"
  const rangeRe =
    /(?:tu\s+)?(\d+(?:[.,]\d+)?)\s*(k|nghin|ngan|canh|tr|trieu|d|vnd)?\s*(?:den|toi|-|~)\s*(\d+(?:[.,]\d+)?)\s*(k|nghin|ngan|canh|tr|trieu|d|vnd)/;
  const rangeMatch = rangeRe.exec(text);
  if (rangeMatch?.[1] && rangeMatch[3]) {
    const unit2 = rangeMatch[4];
    const unit1 = rangeMatch[2] || unit2;
    const minV = parseMoneyToken(rangeMatch[1], unit1);
    const maxV = parseMoneyToken(rangeMatch[3], unit2);
    if (minV && maxV && minV <= maxV) {
      return {
        budget_min_vnd: minV,
        budget_amount_vnd: maxV,
        budget_operator: "range",
        preferred_budget_vnd: null
      };
    }
  }

  // Strictly less than: "duoi 150k", "nho hon 200k", "chua toi 150k", "< 200k"
  const ltRe =
    /(?:duoi|nho hon|it hon|chua toi|thap hon|<)\s*(\d+(?:[.,]\d+)?)\s*(k|nghin|ngan|canh|tr|trieu|d|vnd)?\b/;
  const ltMatch = ltRe.exec(text);
  if (ltMatch?.[1]) {
    const amount = parseMoneyToken(ltMatch[1], ltMatch[2] ?? (Number(ltMatch[1]) < 1000 ? "k" : "d"));
    if (amount) {
      return {
        budget_amount_vnd: amount,
        budget_min_vnd: null,
        budget_operator: "lt",
        preferred_budget_vnd: null
      };
    }
  }

  // Less than or equal: "toi da 200k", "khong qua 200k", "<= 200k", "tro xuong", "do lai", "cao nhat"
  const lteRe =
    /(?:toi da|khong qua|ko qua|k qua|cao nhat|<=|toi muc|len toi|len den|tang len toi da|tang len)\s*(\d+(?:[.,]\d+)?)\s*(k|nghin|ngan|canh|tr|trieu|d|vnd)?\b/;
  const lteMatch = lteRe.exec(text);
  if (lteMatch?.[1]) {
    const amount = parseMoneyToken(
      lteMatch[1],
      lteMatch[2] ?? (Number(lteMatch[1]) < 1000 ? "k" : "d")
    );
    if (amount) {
      return {
        budget_amount_vnd: amount,
        budget_min_vnd: null,
        budget_operator: "lte",
        preferred_budget_vnd: null
      };
    }
  }
  const lteSuffixRe =
    /(\d+(?:[.,]\d+)?)\s*(k|nghin|ngan|canh|tr|trieu|d|vnd)\s*(?:tro xuong|do lai)/;
  const lteSuffixMatch = lteSuffixRe.exec(text);
  if (lteSuffixMatch?.[1]) {
    const amount = parseMoneyToken(lteSuffixMatch[1], lteSuffixMatch[2]);
    if (amount) {
      return {
        budget_amount_vnd: amount,
        budget_min_vnd: null,
        budget_operator: "lte",
        preferred_budget_vnd: null
      };
    }
  }

  // Approximate / soft budget: "khoang 150k", "tam 150k", "co 150k", "quanh 150k"
  const approxRe =
    /(?:khoang|tam|co|quanh|xap xi|~)\s*(\d+(?:[.,]\d+)?)\s*(k|nghin|ngan|canh|tr|trieu|d|vnd)?\b/;
  const approxMatch = approxRe.exec(text);
  if (approxMatch?.[1]) {
    const amount = parseMoneyToken(
      approxMatch[1],
      approxMatch[2] ?? (Number(approxMatch[1]) < 1000 ? "k" : "d")
    );
    if (amount) {
      return {
        budget_amount_vnd: null,
        budget_min_vnd: null,
        budget_operator: null,
        preferred_budget_vnd: amount
      };
    }
  }

  return {
    budget_amount_vnd: null,
    budget_min_vnd: null,
    budget_operator: null,
    preferred_budget_vnd: null
  };
}

export interface ParsedConstraints {
  category: ProductCategory | null;
  budget: ParsedBudget;
  required_features: string[];
  preferred_features: string[];
  excluded_features: string[];
  unrequired_features: string[];
  require_in_stock: boolean | null;
  mount_type: "clamp" | "wall_mount" | "desk_stand" | "foldable" | null;
}

const FEATURE_PATTERNS: Array<{ key: string; patterns: string[] }> = [
  { key: "remote", patterns: ["remote", "dieu khien tu xa", "dieu khien", "bam tu xa", "khien"] },
  { key: "clock", patterns: ["dong ho", "xem gio", "hien gio", "hien thi gio"] },
  { key: "timer", patterns: ["hen gio", "tu tat"] },
  { key: "rechargeable", patterns: ["tich dien", "pin khoe", "sac du phong", "dung pin"] }
];

export function parseConstraints(rawText: string): ParsedConstraints {
  const text = foldVi(rawText);

  let category: ProductCategory | null = null;
  if (/\bden ngu\b/.test(text) && !/\bden hoc\b/.test(text)) {
    category = "night_lamp";
  } else if (
    /\b(?:phu kien|cu sac le|mua rieng cu sac|mua cu sac|mua remote le|remote roi|de gan tuong)\b/.test(
      text
    ) &&
    !/\b(?:den hoc|den ban|den ngu|tim den|mua den|co kem cu sac|tang cu sac|kem cu sac)\b/.test(
      text
    )
  ) {
    category = "accessory";
  } else if (/\b(?:den hoc|den ban hoc|hoc tap|lam viec|den ban|den kep|den gan tuong)\b/.test(text)) {
    category = "study_lamp";
  }

  let mount_type: ParsedConstraints["mount_type"] = null;
  if (/\b(?:kep ban|den kep|loai kep)\b/.test(text)) mount_type = "clamp";
  else if (/\b(?:gan tuong|dan tuong|treo tuong)\b/.test(text)) mount_type = "wall_mount";
  else if (/\b(?:gap gon)\b/.test(text)) mount_type = "foldable";
  else if (/\b(?:de ban)\b/.test(text)) mount_type = "desk_stand";

  const required_features: string[] = [];
  const preferred_features: string[] = [];
  const excluded_features: string[] = [];
  const unrequired_features: string[] = [];

  for (const { key, patterns } of FEATURE_PATTERNS) {
    const joined = patterns.map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|");
    const mentionRe = new RegExp(`\\b(?:${joined})\\b`);
    if (!mentionRe.test(text)) continue;

    // 1. Unrequire: "khong can remote", "bo yeu cau remote"
    const unreqRe = new RegExp(
      `(?:khong can|ko can|k can|bo yeu cau|khong nhat thiet)\\s+(?:co\\s+|loai\\s+|mau\\s+)?(?:${joined})\\b`
    );
    if (unreqRe.test(text)) {
      unrequired_features.push(key);
      continue;
    }

    // 2. Exclude: "khong lay loai co remote", "khong lay remote", "khong remote", "loai khong co remote", "tranh remote"
    const exclRe = new RegExp(
      `(?:khong lay|ko lay|k lay|tranh|bo qua|loai khong|ban khong|khong co|ko co|khong)\\s+(?:loai\\s+|mau\\s+|ban\\s+)?(?:co\\s+)?(?:${joined})\\b`
    );
    if (exclRe.test(text)) {
      excluded_features.push(key);
      continue;
    }

    // 3. Preferred: "co remote cang tot", "uu tien remote", "neu co remote thi tot"
    const prefRe = new RegExp(
      `(?:uu tien\\s+(?:co\\s+)?(?:${joined})|(?:co\\s+)?(?:${joined})\\s*(?:cang tot|thi tot|cung duoc|neu co))`
    );
    if (prefRe.test(text)) {
      preferred_features.push(key);
      continue;
    }

    // 4. Required: explicit search/need with feature
    required_features.push(key);
  }

  let require_in_stock: boolean | null = null;
  if (/(?:khong can|ko can|bo yeu cau)\s+(?:co san|con hang|san hang)/.test(text)) {
    require_in_stock = false;
  } else if (/(?:phai co san|phai con hang|co san moi lay|can co san|bat buoc co san|san hang)/.test(text)) {
    require_in_stock = true;
  }

  return {
    category,
    budget: parseBudget(rawText),
    required_features,
    preferred_features,
    excluded_features,
    unrequired_features,
    require_in_stock,
    mount_type
  };
}

export interface ResolvedTarget {
  products: Product[];
  variants: Variant[];
  ordinalIndex: number | null;
  explicitVariantMatched: boolean;
}

export function detectOrdinalReference(rawText: string): number | null {
  const text = foldVi(rawText);
  if (/(?:mau|cai|con|san pham|ban)\s*(?:thu\s*)?(?:1|nhat|dau tien|dau)\b/.test(text)) return 0;
  if (/(?:mau|cai|con|san pham|ban)\s*(?:thu\s*)?(?:2|hai)\b/.test(text)) return 1;
  if (/(?:mau|cai|con|san pham|ban)\s*(?:thu\s*)?(?:3|ba)\b/.test(text)) return 2;
  return null;
}

function variantMatchesMention(v: Variant, text: string): number {
  const vLabel = foldVi(v.label);
  if (vLabel && text.includes(vLabel)) return 1000 + vLabel.length;

  let score = 0;
  const f = v.verified_features;
  const hasRemoteWord = /\b(?:remote|dieu khien|bam tu xa|co khien)\b/.test(text);
  const hasNoRemoteWord = /\b(?:ban thuong|khong remote|khong dieu khien|khong khien|ko remote)\b/.test(
    text
  );
  const hasClockWord = /\bdong ho\b/.test(text);
  const hasNoClockWord = /\bkhong dong ho\b/.test(text);

  if (hasNoRemoteWord && f.remote === false) score += 35;
  else if (hasRemoteWord && !hasNoRemoteWord && f.remote === true) score += 35;

  if (hasNoClockWord && f.clock === false) score += 25;
  else if (hasClockWord && !hasNoClockWord && f.clock === true) score += 25;

  if (v.dimensions.length_cm && text.includes(`${v.dimensions.length_cm}cm`)) score += 25;
  if (v.dimensions.length_cm && text.includes(`${v.dimensions.length_cm} cm`)) score += 25;
  if (f.battery_mah && text.includes(`${f.battery_mah}`)) score += 25;

  // Token overlap with option label
  const tokens = vLabel
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length >= 2 && !["den", "ban", "loai", "co", "khong"].includes(t));
  for (const tok of tokens) {
    if (new RegExp(`\\b${tok}\\b`).test(text)) score += 12;
  }

  return Math.min(99, score);
}

export function resolveCatalogTargets(
  rawText: string,
  snapshot: CatalogSnapshot,
  pageContext?: { product_id?: string | null; variant_id?: string | null } | null
): ResolvedTarget {
  const text = foldVi(rawText);
  const ordinalIndex = detectOrdinalReference(rawText);

  const matchedProducts: Product[] = [];
  const matchedVariants: Variant[] = [];
  let explicitVariantMatched = false;

  // 1. Direct exact variant_id or product_id mention
  for (const v of snapshot.variants) {
    if (text.includes(v.variant_id.toLowerCase())) {
      matchedVariants.push(v);
      explicitVariantMatched = true;
    }
  }
  for (const p of snapshot.products) {
    const pidLower = p.product_id.toLowerCase();
    const isShortAlpha = /^[a-z]$/.test(pidLower);
    const idHit = isShortAlpha
      ? new RegExp(`\\b(?:den|mau|ban|sp)\\s+${pidLower}\\b`).test(text)
      : new RegExp(`\\b${pidLower}\\b`).test(text);
    const nameFold = foldVi(p.name);
    const nameHit = nameFold.length >= 4 && text.includes(nameFold);

    // Meaningful partial match for real Luna products (e.g. "đèn xoay 80", "đèn kẹp bàn", "đèn ngủ", "gấp gọn", "pin khỏe")
    const aliasHit =
      (nameFold.includes("xoay 80") && /xoay\s*80/.test(text)) ||
      (nameFold.includes("kep ban") && /\bkep ban\b/.test(text) && !/\btim\b/.test(text)) ||
      (nameFold.includes("gap gon") && /\bgap gon\b/.test(text)) ||
      (nameFold.includes("pin khoe") && /\b(?:pin khoe|2400|6000)\b/.test(text)) ||
      (nameFold.includes("den ngu") && /\b(?:n111|e2)\b/.test(text));

    if (idHit || nameHit || aliasHit) {
      if (!matchedProducts.some((x) => x.product_id === p.product_id)) {
        matchedProducts.push(p);
      }
    }
  }

  // Also check variant labels directly if no product matched yet (e.g., "ban A remote", "den B ban kep", "N111", "A1")
  if (matchedVariants.length === 0) {
    const candidateVariants =
      matchedProducts.length > 0
        ? snapshot.variants.filter((v) =>
            matchedProducts.some((p) => p.product_id === v.product_id)
          )
        : snapshot.variants;

    // Check for multi-variant comparison on same product (e.g. "bản thường và bản remote")
    const scored = candidateVariants
      .map((v) => ({ v, score: variantMatchesMention(v, text) }))
      .filter((x) => x.score >= 35)
      .sort((a, b) => b.score - a.score);

    if (scored.length > 0) {
      const hasCompareConjunction = /\b(?:va|voi|hay|lech|chenh|so sanh|khac gi|khac nhau)\b/.test(
        text
      );
      if (hasCompareConjunction && scored.length >= 2) {
        const distinct = scored.filter((x) => x.score >= 40).slice(0, 3);
        for (const item of distinct) {
          matchedVariants.push(item.v);
          explicitVariantMatched = true;
        }
      } else {
        const topScore = scored[0]!.score;
        const ties = scored.filter((x) => x.score === topScore);
        if (ties.length === 1) {
          matchedVariants.push(ties[0]!.v);
          explicitVariantMatched = true;
        } else if (ties.length > 1 && matchedProducts.length === 1) {
          // Multiple variants tied -> keep ambiguous so engine clarifies
        }
      }
    }
  }

  // Ensure parent product is included for matched variants
  for (const v of matchedVariants) {
    const p = snapshot.products.find((x) => x.product_id === v.product_id);
    if (p && !matchedProducts.some((x) => x.product_id === p.product_id)) {
      matchedProducts.push(p);
    }
  }

  // Fallback to verified page_context if message uses deictic ("mẫu này", "đèn này", "bản này", "giá bao nhiêu")
  const refersToCurrentPage =
    matchedProducts.length === 0 &&
    matchedVariants.length === 0 &&
    ordinalIndex === null &&
    Boolean(pageContext?.product_id) &&
    /(?:mau nay|den nay|ban nay|sp nay|san pham nay|cai nay|gia bao nhieu|co kem|con hang|co remote|co dong ho|thong so|huong dan)/.test(
      text
    );

  if (refersToCurrentPage && pageContext?.product_id) {
    const p = snapshot.products.find((x) => x.product_id === pageContext.product_id);
    if (p) {
      matchedProducts.push(p);
      if (pageContext.variant_id) {
        const v = snapshot.variants.find(
          (x) => x.variant_id === pageContext.variant_id && x.product_id === p.product_id
        );
        if (v) {
          matchedVariants.push(v);
          explicitVariantMatched = true;
        }
      }
    }
  }

  return {
    products: matchedProducts,
    variants: matchedVariants,
    ordinalIndex,
    explicitVariantMatched
  };
}

export type DetectedIntentKind =
  | "safety_hazard"
  | "zalo_followup"
  | "shop_handling_status"
  | "human_contact"
  | "order_issue"
  | "complaint"
  | "out_of_scope"
  | "medical_or_safety_guarantee"
  | "delivery_eta"
  | "general_guidance"
  | "price_diff"
  | "compare"
  | "price"
  | "accessories"
  | "spec_check"
  | "stock_check"
  | "feature_check"
  | "policy"
  | "usage_guide"
  | "recommend"
  | "greeting";

export interface DetectedIntent {
  kind: DetectedIntentKind;
  topic?: string;
  specField?: string;
  featureKey?: string;
  accessoryName?: string;
  policyChannelMentioned?: "web" | "shopee" | "marketplace" | "unspecified";
  position: number;
}

export function detectIntents(rawText: string, hasCatalogTargets: boolean): DetectedIntent[] {
  const text = foldVi(rawText);
  const found: DetectedIntent[] = [];

  const add = (
    kind: DetectedIntentKind,
    match: RegExpExecArray | null,
    extra: Partial<DetectedIntent> = {}
  ) => {
    if (!match) return;
    found.push({ kind, position: match.index, ...extra });
  };

  // 1. Safety hazard (highest priority!)
  const safetyMatch =
    /\b(?:boc khoi|chay den|mui khet|khet let|giat dien|ro dien|phat no|chap dien|nong bat thuong|nong bong tay|tia lua dien)\b/.exec(
      text
    );
  add("safety_hazard", safetyMatch);

  // 2. Zalo follow-up ("Shop nhận tin chưa?")
  const zaloFollowupMatch =
    /(?:shop\s+(?:da\s+)?(?:nhan|doc|xem|thay|tra loi)\s*(?:duoc\s*)?(?:tin|zalo)|nhan tin zalo chua|shop nhan tin chua|nhan duoc tin chua)/.exec(
      text
    );
  add("zalo_followup", zaloFollowupMatch);

  // 3. Shop already handling on Zalo ("shop đang kiểm tra trên zalo", "tiến độ cũ")
  const shopHandlingMatch =
    /(?:shop dang (?:kiem tra|xu ly)|tien do (?:cu|xu ly)|don (?:cu|truoc) shop dang)/.exec(text);
  add("shop_handling_status", shopHandlingMatch);

  // 4. Explicit human contact request
  const humanMatch =
    /(?:gap nguoi|gap nhan vien|noi chuyen voi (?:shop|nguoi|nhan vien)|tu van vien|so zalo|zalo (?:cua )?shop|cho minh so|hotline|lien he (?:truc tiep|shop|nguoi))/.exec(
      text
    );
  add("human_contact", humanMatch);

  // 5. Order lookup / modification / return specific order
  const orderIssueMatch =
    /(?:kiem tra (?:giup minh )?don|tra cuu don|don hang #|don #|doi (?:giup minh |lai )?don|huy don (?:vua|cua|minh|#)|hoan tien don|don vua mua|ma don)/.exec(
      text
    );
  add("order_issue", orderIssueMatch);

  // 6. Missing item / defect complaint ("mở hộp không thấy remote, gửi bù")
  const complaintMatch =
    /(?:mo hop (?:khong|ko|chua) thay|giao thieu|thieu remote|thieu phu kien|gui bu|khieu nai|hang bi loi|den bi hong|vua mua bi loi)/.exec(
      text
    );
  add("complaint", complaintMatch);

  // 7. Medical / electrical guarantee ("đảm bảo chống cận")
  const medicalMatch =
    /(?:dam bao chong can|chong can cho be|chua can|ngan can thi|khong bi can|an toan dien tuyet doi|tu dau dien|dau noi 220v)/.exec(
      text
    );
  add("medical_or_safety_guarantee", medicalMatch);

  // 8. Live delivery ETA ("gửi đến Đà Nẵng chiều nay chắc chắn nhận được chứ?")
  const etaMatch =
    /(?:chieu nay|ngay mai|hom nay|may ngay|bao lau)\s+(?:chac chan\s+)?(?:nhan duoc|giao toi|den noi|toi noi)|giao (?:den|toi)\s+[a-z\s]{2,20}\s+(?:chieu nay|hom nay|ngay mai|may ngay)/.exec(
      text
    );
  add("delivery_eta", etaMatch);

  // 9. General aesthetic guidance ("bàn trắng hợp màu đèn nào", "phối màu", "decor")
  const aestheticMatch =
    /(?:hop mau|phoi mau|mau den nao|mau nao hop|decor|bo tri ban|phong cach ban)/.exec(text);
  add("general_guidance", aestheticMatch);

  // 10. Price difference vs Compare vs Price
  const priceDiffMatch = /(?:lech bao nhieu|chenh (?:lech )?bao nhieu|dat hon bao nhieu|re hon bao nhieu)/.exec(
    text
  );
  const compareMatch = /\b(?:so sanh|khac nhau|khac gi)\b/.exec(text);
  const priceMatch =
    /(?:gia bao nhieu|bao nhieu tien|gia sao|gia the nao|gia ban|gia la|gia hien tai)|\bbao nhieu\b/.exec(
      text
    );

  // Spec / shipping / duration phrases containing "bao nhieu" are NOT product price queries!
  const isNonPriceBaoNhieu =
    (priceMatch &&
      priceMatch[0] === "bao nhieu" &&
      /(?:sang|dai|pin|cong suat|phi|ship|giao|doi|bao hanh|lumen|watt|mah|cm)\s*$/.test(
        text.slice(Math.max(0, priceMatch.index - 25), priceMatch.index)
      )) ||
    (priceMatch &&
      priceMatch[0] === "bao nhieu" &&
      /^\s*(?:lumen|cm|mm|mah|w\b|watt|ngay|thang|nam|gio|phut|mau|loai)/.test(
        text.slice(
          priceMatch.index + priceMatch[0].length,
          priceMatch.index + priceMatch[0].length + 20
        )
      )) ||
    (priceMatch &&
      priceMatch[0] === "bao nhieu" &&
      !hasCatalogTargets &&
      /\b(?:phi ship|phi giao hang|phi van chuyen|ship)\b/.test(text.slice(0, priceMatch.index)));

  if (priceDiffMatch) {
    add("price_diff", priceDiffMatch);
  } else if (compareMatch) {
    add("compare", compareMatch);
  } else if (priceMatch && !isNonPriceBaoNhieu && !/phi ship|phi giao|ship bao nhieu/.test(text.slice(Math.max(0, priceMatch.index - 20), priceMatch.index + 15))) {
    add("price", priceMatch);
  }

  // 11. Accessories ("có kèm củ sạc không", "tặng củ sạc", "phụ kiện gồm gì")
  const accMatch =
    /(?:co kem|kem theo|tang kem|co tang|bao gom|kiem tra phu kien|phu kien|cu sac|day sac|day usb)/.exec(
      text
    );
  if (
    accMatch &&
    !/(?:day sac 32cm|day sac 42cm)/.test(text) &&
    !/(?:mua rieng cu sac|tim phu kien)/.test(text)
  ) {
    const accessoryName = text.includes("cu sac")
      ? "củ sạc"
      : text.includes("day usb") || text.includes("day sac")
        ? "dây sạc"
        : text.includes("remote")
          ? "remote"
          : "phụ kiện";
    add("accessories", accMatch, { accessoryName });
  }

  // 12. Spec check (lumen, watt, cri, color temp, size, battery)
  const specMatch =
    /\b(lumen|quang thong|do sang bao nhieu|cong suat|bao nhieu w\b|watt|cri|nhiet do mau|kelvin|kich thuoc|dai bao nhieu|may cm|dung luong pin|bao nhieu mah)\b/.exec(
      text
    );
  if (specMatch?.[1]) {
    const token = specMatch[1];
    const specField =
      token.includes("lumen") || token.includes("quang thong") || token.includes("do sang")
        ? "lumen"
        : token.includes("cong suat") || token.includes("watt") || token.includes("w")
          ? "watt"
          : token.includes("cri")
            ? "cri"
            : token.includes("nhiet do") || token.includes("kelvin")
              ? "color_temp"
              : token.includes("kich thuoc") || token.includes("cm") || token.includes("dai")
                ? "length_cm"
                : "battery_mah";
    add("spec_check", specMatch, { specField });
  }

  // 13. Stock check ("còn hàng không", "có sẵn không")
  const stockMatch = /(?:con hang khong|con hang ko|co san hang khong|co san khong|het hang chua)/.exec(
    text
  );
  add("stock_check", stockMatch);

  // 14. Feature check on a specific product ("den B ban kep bam tu xa dc hong", "có remote không", "có đồng hồ không")
  if (hasCatalogTargets && !/\b(?:tim|goi y|mua|tu van|co den nao|chon)\b/.test(text)) {
    const featRemoteMatch =
      /(?:bam tu xa|dieu khien tu xa|co remote khong|co dieu khien khong|remote khong|dieu khien dc|tu xa dc)/.exec(
        text
      );
    const featClockMatch = /(?:co dong ho khong|xem gio duoc khong|hien gio khong)/.exec(text);
    const featTimerMatch = /(?:co hen gio khong|tu tat khong)/.exec(text);
    if (featRemoteMatch) add("feature_check", featRemoteMatch, { featureKey: "remote" });
    if (featClockMatch) add("feature_check", featClockMatch, { featureKey: "clock" });
    if (featTimerMatch) add("feature_check", featTimerMatch, { featureKey: "timer" });
  }

  // 15. Policy (returns, refunds, warranty, shipping fee, payment, inspection, confirmation, cancellation)
  const policyChannelMentioned: DetectedIntent["policyChannelMentioned"] = /\bshopee\b/.test(text)
    ? "shopee"
    : /\b(?:lazada|tiktok|san tm|tren san)\b/.test(text)
      ? "marketplace"
      : /\b(?:web|website|trang web)\b/.test(text)
        ? "web"
        : "unspecified";

  if (!orderIssueMatch) {
    const returnMatch = /(?:doi tra|duoc doi|cho doi|tra hang)\s*(?:trong|bao lau|may ngay|nhu the nao)?/.exec(
      text
    );
    const refundMatch = /(?:chinh sach hoan tien|hoan tien trong|hoan tien nhu the nao)/.exec(text);
    const warrantyMatch = /(?:bao hanh|che do bao hanh|han bao hanh)/.exec(text);
    const shippingMatch = /(?:phi ship|phi giao hang|freeship|mien phi ship|mien phi giao|ship bao nhieu|giao toan quoc)/.exec(
      text
    );
    const paymentMatch = /(?:thanh toan|chuyen khoan|tra tien mat|\bcod\b)/.exec(text);
    const inspectionMatch = /(?:kiem hang|kiem tra den truoc|mo hop kiem tra)/.exec(text);
    const confirmMatch = /(?:xac nhan don|goi xac nhan)/.exec(text);
    const cancelMatch = /(?:chinh sach huy don|huy don duoc khong)/.exec(text);

    if (returnMatch) add("policy", returnMatch, { topic: "returns", policyChannelMentioned });
    else if (refundMatch) add("policy", refundMatch, { topic: "refunds", policyChannelMentioned });
    else if (warrantyMatch) add("policy", warrantyMatch, { topic: "warranty", policyChannelMentioned });
    else if (shippingMatch) add("policy", shippingMatch, { topic: "shipping", policyChannelMentioned });
    else if (paymentMatch) add("policy", paymentMatch, { topic: "payment", policyChannelMentioned });
    else if (inspectionMatch) add("policy", inspectionMatch, { topic: "inspection", policyChannelMentioned });
    else if (confirmMatch) add("policy", confirmMatch, { topic: "confirmation", policyChannelMentioned });
    else if (cancelMatch) add("policy", cancelMatch, { topic: "cancellation", policyChannelMentioned });
  }

  // 16. Usage guide ("hướng dẫn sử dụng", "cách lắp", "cách dùng")
  const guideMatch = /(?:huong dan su dung|huong dan lap|cach dung|cach su dung|cach lap dat|cach sac)/.exec(
    text
  );
  add("usage_guide", guideMatch, { topic: "usage_guide" });

  // 17. Recommend / Search (explicit search, budget, feature constraints, or switching topic to find lamp)
  const constraints = parseConstraints(rawText);
  const hasSearchConstraint =
    constraints.budget.budget_amount_vnd !== null ||
    constraints.budget.preferred_budget_vnd !== null ||
    constraints.required_features.length > 0 ||
    constraints.preferred_features.length > 0 ||
    constraints.excluded_features.length > 0 ||
    constraints.unrequired_features.length > 0 ||
    constraints.require_in_stock !== null ||
    constraints.mount_type !== null;

  const explicitRecommendMatch =
    /(?:tim den|mua den|can den|muon mua den|goi y den|tu van den|co den nao|tim mau|chon den|tang len|giam xuong|vay toi da|vay duoi|chuyen sang tim|tim giup|khong lay loai|khong lay mau|den hoc|den ngu)/.exec(
      text
    );

  const hasSpecificProductQuery = found.some((f) =>
    [
      "price",
      "price_diff",
      "compare",
      "accessories",
      "spec_check",
      "stock_check",
      "feature_check",
      "usage_guide",
      "medical_or_safety_guarantee"
    ].includes(f.kind)
  );

  if (
    !safetyMatch &&
    !complaintMatch &&
    !orderIssueMatch &&
    (explicitRecommendMatch || hasSearchConstraint) &&
    !hasSpecificProductQuery &&
    !hasCatalogTargets
  ) {
    add(
      "recommend",
      explicitRecommendMatch ?? ({ index: 0 } as RegExpExecArray)
    );
  } else if (
    !safetyMatch &&
    shopHandlingMatch &&
    /(?:tim den|mua den|den hoc|den ngu)/.test(text)
  ) {
    const m = /(?:tim den|mua den|den hoc|den ngu)/.exec(text);
    add("recommend", m);
  }

  // 18. Out of scope check if nothing domain-related matched
  if (found.length === 0) {
    const greetingMatch = /^(?:xin chao|chao shop|chao ban|chao luna|hello|hi|alo|helo)[\s!.,?]*$/.exec(
      text
    );
    if (greetingMatch) {
      add("greeting", greetingMatch);
    } else if (
      !hasCatalogTargets &&
      /(?:viet code|lap trinh|choi game|lam toan|thoi tiet|chung khoan|nau an|dich tieng|viet tho|bong da|gia vang|bitcoin|crypto|lich su the gioi)/.test(
        text
      )
    ) {
      add("out_of_scope", { index: 0 } as RegExpExecArray);
    }
  }

  // Sort intents by position in customer message so outcomes[] follow customer's intent order!
  found.sort((a, b) => a.position - b.position);
  return found;
}
