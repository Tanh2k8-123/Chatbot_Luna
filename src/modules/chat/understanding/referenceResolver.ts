import type { TurnReader } from "../../conversation/index.js";
import { foldVi } from "./nlu.js";
import type { ReadOnlyToolExecutor } from "../tools/readOnly.js";
import type { TurnContext } from "../context/turnContext.js";
import type { ConversationState, Product, Variant } from "../../../contracts/index.js";

export type OrdinalReferenceParseResult =
  | { kind: "none" }
  | {
      kind: "ordinals";
      /** 0-based indices in the EXACT order spoken by the customer; -1 means "last item". */
      indices: number[];
      hasDuplicate: boolean;
      rawPhrase: string;
    };

const WORD_TO_INDEX: Record<string, number> = {
  "1": 0,
  nhat: 0,
  mot: 0,
  dau: 0,
  "dau tien": 0,
  "2": 1,
  hai: 1,
  nhi: 1,
  "3": 2,
  ba: 2,
  "4": 3,
  bon: 3,
  tu: 3,
  cuoi: -1,
  "cuoi cung": -1
};

const LIST_NOUN = "(?:mau|cai|con|san pham|ban|lua chon|chiec|so|den)";
const ORD_TOKEN = "(?:thu\\s*)?(?:dau tien|cuoi cung|nhat|nhi|dau|cuoi|mot|hai|ba|bon|1|2|3|4)";

/**
 * Parses ALL ordered list ordinal references from a Vietnamese message (with or without diacritics).
 * Examples:
 * - "So sánh mẫu thứ nhất và mẫu thứ hai" -> [0, 1]
 * - "So sánh mẫu thứ hai và mẫu thứ nhất" -> [1, 0]
 * - "So sánh mẫu 1 và 2" -> [0, 1]
 * - "So sánh 2 mẫu đầu" / "hai mẫu vừa nêu" -> [0, 1]
 * - "Mẫu thứ hai giá bao nhiêu?" -> [1]
 * - "So sánh mẫu thứ nhất và mẫu thứ nhất" -> [0, 0] (hasDuplicate: true)
 */
export function parseOrdinalReferences(rawText: string): OrdinalReferenceParseResult {
  const text = foldVi(rawText);

  // 1. Shorthand pair: "mau 1 va 2", "mau thu 1 voi 2", "san pham 2 va 3", "lua chon 1, 2"
  const pairShorthandRe = new RegExp(
    `\\b${LIST_NOUN}\\s+(${ORD_TOKEN})\\s*(?:va|voi|hay|,|&|\\/)\\s*(?:${LIST_NOUN}\\s+)?(${ORD_TOKEN})\\b`,
    "g"
  );
  const collected: Array<{ pos: number; idx: number; raw: string }> = [];
  const consumedRanges: Array<[number, number]> = [];

  let m: RegExpExecArray | null;
  while ((m = pairShorthandRe.exec(text)) !== null) {
    const t1 = m[1]!.replace(/^thu\s+/, "").trim();
    const t2 = m[2]!.replace(/^thu\s+/, "").trim();
    const i1 = WORD_TO_INDEX[t1];
    const i2 = WORD_TO_INDEX[t2];
    if (i1 !== undefined && i2 !== undefined) {
      collected.push({ pos: m.index, idx: i1, raw: m[0] });
      collected.push({ pos: m.index + 1, idx: i2, raw: m[0] });
      consumedRanges.push([m.index, m.index + m[0].length]);
    }
  }

  // Match collective phrases before "mẫu đầu" consumes the first item.
  // "2 mau dau", "hai mau dau", "hai mau vua neu", "2 mau vua roi", "hai lua chon dau", "2 mau tren"
  if (collected.length === 0) {
    const twoItemsRe =
      /\b(?:2|hai)\s+(?:mau|cai|con|san pham|lua chon|chiec|den)\s+(?:dau(?:\s+tien)?|vua\s+(?:neu|goi y|roi|hien|xem)|o\s+tren|tren|nay)\b/;
    const twoMatch = twoItemsRe.exec(text);
    if (twoMatch) {
      consumedRanges.push([twoMatch.index, twoMatch.index + twoMatch[0].length]);
      collected.push({ pos: twoMatch.index, idx: 0, raw: twoMatch[0] });
      collected.push({ pos: twoMatch.index + 1, idx: 1, raw: twoMatch[0] });
    }
  }

  // 2. Individual explicit ordinal mentions: "mau thu nhat", "mau thu hai", "mau 2", "cai dau tien"
  // Avoid matching "3 mau" (3 colors) or "3 che do" or "2 ban den A" (number BEFORE noun!)
  const singleOrdRe = new RegExp(`\\b${LIST_NOUN}\\s+(${ORD_TOKEN})\\b`, "g");
  while ((m = singleOrdRe.exec(text)) !== null) {
    const start = m.index;
    const end = m.index + m[0].length;
    const overlaps = consumedRanges.some(([s, e]) => start < e && end > s);
    if (overlaps) continue;

    // Exclude product model names like "ban A1" or "den 32cm" or "so 12 duong"
    const afterChar = text.slice(end, end + 6);
    if (/^(?:cm|mm|mah|k\b|d\b|vnd|w\b|do\b|ngay|thang|nam)/.test(afterChar.trim())) continue;

    // Require explicit ordinal cue OR noun in [mau, cai, con, san pham, lua chon, so]
    // For "ban" / "den", require "thu ..." or "dau tien" / "cuoi" so "den 1" doesn't over-trigger
    const fullMatch = m[0];
    const tok = m[1]!.replace(/^thu\s+/, "").trim();
    if (/^(?:den|ban)\s+\d+$/.test(fullMatch)) continue;

    const idx = WORD_TO_INDEX[tok];
    if (idx !== undefined) {
      collected.push({ pos: start, idx, raw: fullMatch });
      consumedRanges.push([start, end]);
    }
  }

  if (collected.length === 0) {
    return { kind: "none" };
  }

  collected.sort((a, b) => a.pos - b.pos);
  const indices = collected.map((c) => c.idx);
  const unique = new Set(indices);
  return {
    kind: "ordinals",
    indices,
    hasDuplicate: unique.size < indices.length,
    rawPhrase: [...new Set(collected.map((c) => c.raw))].join(", ")
  };
}

export type ResolvedReferenceOutcome =
  | { kind: "none" }
  | {
      kind: "resolved";
      items: Array<{ product: Product; variant: Variant }>;
      orderedVariantIds: string[];
      catalogVersion: string;
    }
  | {
      kind: "invalid";
      reason:
        | "invalid_list_turn"
        | "no_list_in_session"
        | "duplicate_reference"
        | "out_of_bounds"
        | "vanished_variant";
      message: string;
      existingItems?: Array<{ product: Product; variant: Variant }>;
      missingVariantIds?: string[];
      availableCount?: number;
    };

/**
 * Resolves customer ordinal list references strictly within the current session:
 * - Validates last_list_turn_id belongs to THIS conversation (never leaks cross-session!).
 * - Uses the exact displayed variant_id order from that turn.
 * - Re-fetches each referenced variant_id from the fresh snapshot via get_product_details.
 * - NEVER silently falls back to page_context, another list, or cheapest variant when invalid.
 */
export async function resolveOrderedListReferences(params: {
  rawText: string;
  conversationId: string;
  explicitLastListTurnId?: string | null;
  state: ConversationState;
  turns: TurnReader;
  toolExecutor: ReadOnlyToolExecutor;
  ctx: TurnContext;
}): Promise<ResolvedReferenceOutcome> {
  const parsed = parseOrdinalReferences(params.rawText);
  if (parsed.kind === "none") {
    return { kind: "none" };
  }

  if (parsed.hasDuplicate) {
    return {
      kind: "invalid",
      reason: "duplicate_reference",
      message:
        "Bạn đang nhắc trùng cùng một vị trí mẫu trong danh sách. Bạn muốn so sánh hai mẫu khác nhau nào trong danh sách vừa xem?"
    };
  }

  // Strictly resolve the session's displayed list order
  let orderedIds: string[] = [];
  if (params.explicitLastListTurnId) {
    const listTurn = await params.turns.getTurnForConversation(
      params.conversationId,
      params.explicitLastListTurnId
    );
    if (!listTurn || !Array.isArray(listTurn.recommended_variant_ids) || listTurn.recommended_variant_ids.length === 0) {
      return {
        kind: "invalid",
        reason: "invalid_list_turn",
        message:
          "Mình không tìm thấy danh sách gợi ý bạn đang nhắc tới trong phiên hiện tại. Bạn cho mình biết tên mẫu hoặc phiên bản cụ thể muốn xem/so sánh nhé."
      };
    }
    orderedIds = listTurn.recommended_variant_ids;
  } else if (params.state.last_list_turn_id) {
    const listTurn = await params.turns.getTurnForConversation(
      params.conversationId,
      params.state.last_list_turn_id
    );
    if (listTurn && Array.isArray(listTurn.recommended_variant_ids) && listTurn.recommended_variant_ids.length > 0) {
      orderedIds = listTurn.recommended_variant_ids;
    } else {
      orderedIds = params.state.last_recommended_variant_ids;
    }
  } else {
    orderedIds = params.state.last_recommended_variant_ids;
  }

  if (orderedIds.length === 0) {
    return {
      kind: "invalid",
      reason: "no_list_in_session",
      message:
        "Trong phiên hiện tại mình chưa hiển thị danh sách mẫu nào để đối chiếu theo số thứ tự. Bạn muốn xem hay so sánh mẫu đèn cụ thể nào?"
    };
  }

  // Map indices in exact customer order (resolve -1 -> last item)
  const resolvedIndices = parsed.indices.map((i) => (i === -1 ? orderedIds.length - 1 : i));
  if (new Set(resolvedIndices).size < resolvedIndices.length) {
    return {
      kind: "invalid",
      reason: "duplicate_reference",
      message:
        "Hai vị trí bạn chọn đang trỏ vào cùng một mẫu. Bạn chọn giúp mình hai mẫu khác nhau nhé."
    };
  }

  const outOfBounds = resolvedIndices.filter((i) => i < 0 || i >= orderedIds.length);
  if (outOfBounds.length > 0) {
    return {
      kind: "invalid",
      reason: "out_of_bounds",
      availableCount: orderedIds.length,
      message: orderedIds.length === 1
        ? "Mình mới hiển thị một mẫu. Bạn muốn so sánh với mẫu nào khác?"
        : `Danh sách vừa hiển thị chỉ có ${orderedIds.length} lựa chọn. Bạn muốn xem mẫu số mấy?`
    };
  }

  const requestedVariantIds = resolvedIndices.map((i) => orderedIds[i]!);

  // Re-fetch from fresh snapshot via shared read-only tool
  const detailsRes = await params.toolExecutor.executeGetProductDetails(
    { variant_ids: requestedVariantIds },
    params.ctx,
    { allowDuplicate: true }
  );

  if (!detailsRes.ok) {
    // Catalog error will be handled by caller's fail-closed 503 check
    return { kind: "none" };
  }

  // Reconstruct in EXACT customer-requested order (do not rely on catalog internal order)
  const byVariantId = new Map(detailsRes.data.items.map((it) => [it.variant.variant_id, it]));
  const orderedItems: Array<{ product: Product; variant: Variant }> = [];
  const missingIds: string[] = [];

  for (const vid of requestedVariantIds) {
    const found = byVariantId.get(vid);
    if (!found || !found.product.active) {
      missingIds.push(vid);
    } else {
      orderedItems.push(found);
    }
  }

  if (missingIds.length > 0) {
    const existingNames = orderedItems
      .map((it) => `${it.product.name} — ${it.variant.label}`)
      .join(", ");
    return {
      kind: "invalid",
      reason: "vanished_variant",
      existingItems: orderedItems,
      missingVariantIds: missingIds,
      message:
        existingNames
          ? `Một lựa chọn trong danh sách trước hiện không còn trong dữ liệu catalog mới nhất nên mình không thể so sánh đầy đủ (${existingNames} vẫn còn). Bạn muốn mình tìm lại danh sách mới hay xem chi tiết mẫu còn lại?`
          : "Các lựa chọn trong danh sách trước hiện không còn trong dữ liệu catalog mới nhất. Bạn muốn mình tìm lại theo nhu cầu hiện tại không?"
    };
  }

  return {
    kind: "resolved",
    items: orderedItems,
    orderedVariantIds: requestedVariantIds,
    catalogVersion: detailsRes.data.catalog_version
  };
}
