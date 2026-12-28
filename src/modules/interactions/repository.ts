import type { Database } from "../../platform/db/index.js";
import crypto from "node:crypto";
import type { GrantReader } from "../conversation/index.js";

export class Interactions {
  constructor(private readonly db: Database, private readonly grants: GrantReader) {}

  async saveFeedback(params: {
    conversationId: string;
    turnId: string;
    rating: "helpful" | "not_helpful";
    redactedComment: string | null;
    now?: Date;
  }): Promise<{ ok: true; feedbackId: string } | { ok: false; reason: "turn_not_found" }> {
    const turn = await this.grants.getInteractionGrant(params.conversationId, params.turnId);
    if (!turn) return { ok: false, reason: "turn_not_found" };

    const feedbackId = "fb_" + crypto.randomUUID();
    const nowIso = (params.now ?? new Date()).toISOString();
    const res = await this.db.query<{ id: string }>(
      `INSERT INTO feedback (id, turn_id, conversation_id, rating, redacted_comment, created_at)
       VALUES ($1, $2, $3, $4, $5, $6::timestamptz)
       ON CONFLICT (conversation_id, turn_id)
       DO UPDATE SET rating = EXCLUDED.rating, redacted_comment = EXCLUDED.redacted_comment
       RETURNING id`,
      [
        feedbackId,
        params.turnId,
        params.conversationId,
        params.rating,
        params.redactedComment,
        nowIso
      ]
    );
    return { ok: true, feedbackId: res.rows[0]?.id ?? feedbackId };
  }

  async recordEvent(params: {
    conversationId: string;
    eventId: string;
    turnId: string;
    eventType:
      | "contact_shown"
      | "zalo_open_clicked"
      | "number_copied"
      | "question_copied"
      | "product_clicked";
    actionId: string | null;
    configVersion: string | null;
    now?: Date;
  }): Promise<
    | { ok: true; deduplicated: boolean }
    | { ok: false; reason: "turn_not_found" | "invalid_action" | "config_mismatch" }
  > {
    const turn = await this.grants.getInteractionGrant(params.conversationId, params.turnId);
    if (!turn || !turn.completed) {
      return { ok: false, reason: "turn_not_found" };
    }

    const actions = turn.actions;

    // Validate event rules per v3 §9.2
    if (params.eventType === "contact_shown") {
      if (params.actionId !== null) return { ok: false, reason: "invalid_action" };
      if (!turn.contactVersion || params.configVersion !== turn.contactVersion) {
        return { ok: false, reason: "config_mismatch" };
      }
    } else if (params.eventType === "product_clicked") {
      if (params.configVersion !== null) return { ok: false, reason: "config_mismatch" };
      const matchProduct = turn.productActionIds.some((id) => id === params.actionId);
      const matchAction = actions.some(
        (a) => a.id === params.actionId && a.type === "open_product"
      );
      if (!params.actionId || (!matchProduct && !matchAction)) {
        return { ok: false, reason: "invalid_action" };
      }
    } else {
      const expectedActionType: Record<string, string> = {
        zalo_open_clicked: "open_zalo",
        number_copied: "copy_number",
        question_copied: "copy_question"
      };
      const expected = expectedActionType[params.eventType];
      const matchAction = actions.some(
        (a) => a.id === params.actionId && a.type === expected
      );
      if (!params.actionId || !matchAction) {
        return { ok: false, reason: "invalid_action" };
      }
      if (
        (params.eventType === "zalo_open_clicked" || params.eventType === "number_copied") &&
        (!turn.contactVersion || params.configVersion !== turn.contactVersion)
      ) {
        return { ok: false, reason: "config_mismatch" };
      }
    }

    const nowIso = (params.now ?? new Date()).toISOString();
    const res = await this.db.query(
      `INSERT INTO events (event_id, turn_id, conversation_id, event_type, action_id, config_version, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7::timestamptz)
       ON CONFLICT (event_id) DO NOTHING`,
      [
        params.eventId,
        params.turnId,
        params.conversationId,
        params.eventType,
        params.actionId,
        params.configVersion,
        nowIso
      ]
    );
    return { ok: true, deduplicated: res.rowCount === 0 };
  }
}
