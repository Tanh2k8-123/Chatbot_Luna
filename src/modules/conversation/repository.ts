import crypto from "node:crypto";
import type { Database } from "../../platform/db/index.js";
import {
  createInitialState,
  type ChatResponseBody,
  type ConversationState,
  type TurnAction,
  type TurnOutcome
} from "../../contracts/index.js";

export interface ConversationRecord {
  id: string;
  state: ConversationState;
  state_version: number;
  created_at: string;
  expires_at: string;
  revoked_at: string | null;
}

export interface TurnRecord {
  id: string;
  conversation_id: string;
  client_message_id: string;
  payload_fingerprint: string;
  redacted_input: string;
  response_json: ChatResponseBody | null;
  status: "pending" | "completed" | "failed";
  http_status: number | null;
  catalog_version: string | null;
  recommended_variant_ids: string[];
  granted_actions_json: TurnAction[];
  outcomes_json: TurnOutcome[];
  lease_until: string | null;
  attempt_id: string | null;
  base_state_version: number;
  started_at: string;
  completed_at: string | null;
}

export type ClaimTurnResult =
  | { kind: "claimed"; turnId: string; attemptId: string; conversation: ConversationRecord; isRecovery: boolean }
  | { kind: "replay"; turn: TurnRecord }
  | { kind: "conflict" }
  | { kind: "in_progress"; retryAfterSeconds: number }
  | { kind: "stale_turn" }
  | { kind: "session_expired" };

export function generateSessionToken(): string {
  return "luna_sess_" + crypto.randomBytes(32).toString("base64url");
}

export function hashSessionToken(token: string, hmacKey: string): string {
  return crypto.createHmac("sha256", hmacKey).update(token).digest("hex");
}

function normalizeState(raw: unknown): ConversationState {
  const base = createInitialState();
  if (!raw || typeof raw !== "object") return base;
  return { ...base, ...(raw as Partial<ConversationState>) };
}

function toIsoDate(date: Date): string {
  return date.toISOString().slice(0, 10);
}

export class ConversationStore {
  constructor(private readonly db: Database) {}

  async createConversation(
    tokenHash: string,
    ttlHours: number,
    now: Date = new Date()
  ): Promise<{ id: string; expiresAt: string }> {
    const id = "conv_" + crypto.randomUUID();
    const expiresAt = new Date(now.getTime() + ttlHours * 3600 * 1000).toISOString();
    const initialState = createInitialState();
    await this.db.query(
      `INSERT INTO conversations (id, session_token_hash, state_json, state_version, created_at, expires_at, updated_at)
       VALUES ($1, $2, $3::jsonb, 1, $4::timestamptz, $5::timestamptz, $4::timestamptz)`,
      [id, tokenHash, JSON.stringify(initialState), now.toISOString(), expiresAt]
    );
    return { id, expiresAt };
  }

  async getActiveConversation(
    tokenHash: string,
    now: Date = new Date()
  ): Promise<ConversationRecord | null> {
    const res = await this.db.query<{
      id: string;
      state_json: unknown;
      state_version: number;
      created_at: string;
      expires_at: string;
      revoked_at: string | null;
    }>(
      `SELECT id, state_json, state_version, created_at, expires_at, revoked_at
       FROM conversations
       WHERE session_token_hash = $1`,
      [tokenHash]
    );
    const row = res.rows[0];
    if (!row) return null;
    if (row.revoked_at) return null;
    if (new Date(row.expires_at).getTime() <= now.getTime()) return null;
    return {
      id: row.id,
      state: normalizeState(row.state_json),
      state_version: Number(row.state_version),
      created_at: new Date(row.created_at).toISOString(),
      expires_at: new Date(row.expires_at).toISOString(),
      revoked_at: row.revoked_at
    };
  }

  async revokeConversation(tokenHash: string, now: Date = new Date()): Promise<boolean> {
    const res = await this.db.query(
      `UPDATE conversations
       SET revoked_at = $2::timestamptz, updated_at = $2::timestamptz
       WHERE session_token_hash = $1 AND revoked_at IS NULL`,
      [tokenHash, now.toISOString()]
    );
    return res.rowCount > 0;
  }

  async claimTurn(params: {
    tokenHash: string;
    clientMessageId: string;
    payloadFingerprint: string;
    redactedInput: string;
    leaseSeconds: number;
    now?: Date;
  }): Promise<ClaimTurnResult> {
    const now = params.now ?? new Date();
    const nowIso = now.toISOString();
    const leaseUntilIso = new Date(now.getTime() + params.leaseSeconds * 1000).toISOString();
    const attemptId = "att_" + crypto.randomUUID();

    return this.db.transaction(async (tx) => {
      const convRes = await tx.query<{
        id: string;
        state_json: unknown;
        state_version: number;
        created_at: string;
        expires_at: string;
        revoked_at: string | null;
      }>(
        `SELECT id, state_json, state_version, created_at, expires_at, revoked_at
         FROM conversations
         WHERE session_token_hash = $1
         FOR UPDATE`,
        [params.tokenHash]
      );

      const convRow = convRes.rows[0];
      if (!convRow || convRow.revoked_at || new Date(convRow.expires_at).getTime() <= now.getTime()) {
        return { kind: "session_expired" };
      }

      const conversation: ConversationRecord = {
        id: convRow.id,
        state: normalizeState(convRow.state_json),
        state_version: Number(convRow.state_version),
        created_at: new Date(convRow.created_at).toISOString(),
        expires_at: new Date(convRow.expires_at).toISOString(),
        revoked_at: convRow.revoked_at
      };

      const existingRes = await tx.query<TurnRecord>(
        `SELECT * FROM turns WHERE conversation_id = $1 AND client_message_id = $2`,
        [conversation.id, params.clientMessageId]
      );

      const existing = existingRes.rows[0];
      if (existing) {
        if (existing.payload_fingerprint !== params.payloadFingerprint) {
          return { kind: "conflict" };
        }
        if (existing.status === "completed" && existing.response_json) {
          return { kind: "replay", turn: existing };
        }
        if (
          existing.status === "pending" &&
          existing.lease_until &&
          new Date(existing.lease_until).getTime() > now.getTime()
        ) {
          const remaining = Math.max(
            1,
            Math.ceil((new Date(existing.lease_until).getTime() - now.getTime()) / 1000)
          );
          return { kind: "in_progress", retryAfterSeconds: remaining };
        }
        // Check whether a newer turn has already advanced state_version
        if (Number(existing.base_state_version) !== conversation.state_version) {
          return { kind: "stale_turn" };
        }
        // Recover expired pending or failed turn on the same record
        await tx.query(
          `UPDATE turns
           SET status = 'pending',
               lease_until = $2::timestamptz,
               attempt_id = $3,
               base_state_version = $4
           WHERE id = $1`,
          [existing.id, leaseUntilIso, attemptId, conversation.state_version]
        );
        return {
          kind: "claimed",
          turnId: existing.id,
          attemptId,
          conversation,
          isRecovery: true
        };
      }

      // Enforce single in-flight turn per conversation
      const inFlightRes = await tx.query<{ id: string; lease_until: string }>(
        `SELECT id, lease_until FROM turns
         WHERE conversation_id = $1
           AND status = 'pending'
           AND lease_until > $2::timestamptz
         LIMIT 1`,
        [conversation.id, nowIso]
      );
      if (inFlightRes.rows.length > 0) {
        const until = inFlightRes.rows[0]!.lease_until;
        const remaining = Math.max(1, Math.ceil((new Date(until).getTime() - now.getTime()) / 1000));
        return { kind: "in_progress", retryAfterSeconds: remaining };
      }

      const turnId = "turn_" + crypto.randomUUID();
      await tx.query(
        `INSERT INTO turns (
           id, conversation_id, client_message_id, payload_fingerprint, redacted_input,
           status, started_at, lease_until, attempt_id, base_state_version
         ) VALUES ($1, $2, $3, $4, $5, 'pending', $6::timestamptz, $7::timestamptz, $8, $9)`,
        [
          turnId,
          conversation.id,
          params.clientMessageId,
          params.payloadFingerprint,
          params.redactedInput,
          nowIso,
          leaseUntilIso,
          attemptId,
          conversation.state_version
        ]
      );

      return {
        kind: "claimed",
        turnId,
        attemptId,
        conversation,
        isRecovery: false
      };
    });
  }

  async completeTurn(params: {
    conversationId: string;
    turnId: string;
    attemptId: string;
    expectedStateVersion: number;
    newState: ConversationState;
    response: ChatResponseBody;
    httpStatus: number;
    catalogVersion: string | null;
    knowledgeVersions: string[];
    promptVersion: string;
    attempts: unknown[];
    usage: Record<string, unknown>;
    route: string;
    recommendedVariantIds: string[];
    knowledgeGaps: Array<{
      intent: string;
      variant_id: string;
      field: string;
      reason: string;
      source_version: string;
    }>;
    now?: Date;
  }): Promise<{ committed: boolean }> {
    const now = params.now ?? new Date();
    const nowIso = now.toISOString();
    const day = toIsoDate(now);

    return this.db.transaction(async (tx) => {
      const convRes = await tx.query<{ state_version: number }>(
        `SELECT state_version FROM conversations WHERE id = $1 FOR UPDATE`,
        [params.conversationId]
      );
      const currentVersion = Number(convRes.rows[0]?.state_version ?? -1);
      if (currentVersion !== params.expectedStateVersion) {
        return { committed: false };
      }

      const turnRes = await tx.query<{ attempt_id: string | null; status: string }>(
        `SELECT attempt_id, status FROM turns WHERE id = $1 FOR UPDATE`,
        [params.turnId]
      );
      const turnRow = turnRes.rows[0];
      if (!turnRow || turnRow.attempt_id !== params.attemptId || turnRow.status !== "pending") {
        return { committed: false };
      }

      await tx.query(
        `UPDATE turns
         SET status = 'completed',
             http_status = $2,
             response_json = $3::jsonb,
             completed_at = $4::timestamptz,
             catalog_version = $5,
             knowledge_versions = $6::jsonb,
             prompt_version = $7,
             attempts_json = $8::jsonb,
             usage_json = $9::jsonb,
             route = $10,
             outcomes_json = $11::jsonb,
             recommended_variant_ids = $12::jsonb,
             granted_actions_json = $13::jsonb,
             lease_until = NULL
         WHERE id = $1`,
        [
          params.turnId,
          params.httpStatus,
          JSON.stringify(params.response),
          nowIso,
          params.catalogVersion,
          JSON.stringify(params.knowledgeVersions),
          params.promptVersion,
          JSON.stringify(params.attempts),
          JSON.stringify(params.usage),
          params.route,
          JSON.stringify(params.response.outcomes),
          JSON.stringify(params.recommendedVariantIds),
          JSON.stringify(params.response.actions)
        ]
      );

      await tx.query(
        `UPDATE conversations
         SET state_json = $2::jsonb,
             state_version = state_version + 1,
             updated_at = $3::timestamptz
         WHERE id = $1`,
        [params.conversationId, JSON.stringify(params.newState), nowIso]
      );

      for (const gap of params.knowledgeGaps) {
        await tx.query(
          `INSERT INTO knowledge_gaps_daily (day, intent, variant_id, field, reason, source_version, count)
           VALUES ($1::date, $2, $3, $4, $5, $6, 1)
           ON CONFLICT (day, intent, variant_id, field, reason, source_version)
           DO UPDATE SET count = knowledge_gaps_daily.count + 1`,
          [day, gap.intent, gap.variant_id, gap.field, gap.reason, gap.source_version]
        );
      }

      return { committed: true };
    });
  }

  async failTurn(params: {
    turnId: string;
    attemptId: string;
    httpStatus: number;
    attempts: unknown[];
    usage: Record<string, unknown>;
    route: string;
    now?: Date;
  }): Promise<void> {
    const nowIso = (params.now ?? new Date()).toISOString();
    await this.db.query(
      `UPDATE turns
       SET status = 'failed',
           http_status = $3,
           completed_at = $4::timestamptz,
           attempts_json = $5::jsonb,
           usage_json = $6::jsonb,
           route = $7,
           lease_until = NULL
       WHERE id = $1 AND attempt_id = $2`,
      [
        params.turnId,
        params.attemptId,
        params.httpStatus,
        nowIso,
        JSON.stringify(params.attempts),
        JSON.stringify(params.usage),
        params.route
      ]
    );
  }

  async getTurnForConversation(
    conversationId: string,
    turnId: string
  ) {
    const res = await this.db.query<Pick<TurnRecord, "recommended_variant_ids" | "granted_actions_json">>(
      `SELECT recommended_variant_ids, granted_actions_json FROM turns WHERE id = $1 AND conversation_id = $2`,
      [turnId, conversationId]
    );
    return res.rows[0] ?? null;
  }

  async getKnowledgeGapsSummary(): Promise<
    Array<{
      day: string;
      intent: string;
      variant_id: string;
      field: string;
      reason: string;
      source_version: string;
      count: number;
    }>
  > {
    const res = await this.db.query<{
      day: string;
      intent: string;
      variant_id: string;
      field: string;
      reason: string;
      source_version: string;
      count: number;
    }>(`SELECT day::text, intent, variant_id, field, reason, source_version, count FROM knowledge_gaps_daily ORDER BY count DESC`);
    return res.rows;
  }

  async cleanupExpiredDetailRecords(
    detailRetentionDays: number,
    now: Date = new Date()
  ): Promise<number> {
    const cutoffIso = new Date(
      now.getTime() - detailRetentionDays * 24 * 3600 * 1000
    ).toISOString();
    const res = await this.db.query(
      `DELETE FROM conversations WHERE expires_at < $1::timestamptz`,
      [cutoffIso]
    );
    return res.rowCount;
  }

  async getInteractionGrant(conversationId: string, turnId: string) {
    const res = await this.db.query<Pick<TurnRecord, "status" | "granted_actions_json" | "response_json">>(
      "SELECT status, granted_actions_json, response_json FROM turns WHERE id = $1 AND conversation_id = $2",
      [turnId, conversationId]
    );
    const turn = res.rows[0];
    if (!turn) return null;
    const response = turn.response_json;
    return {
      completed: turn.status === "completed" && response !== null,
      actions: (Array.isArray(turn.granted_actions_json)
        ? turn.granted_actions_json : response?.actions ?? []).map(({ id, type }) => ({ id, type })),
      productActionIds: (response?.products ?? []).map((card) => card.action_id),
      contactVersion: response?.contact_version
    };
  }
}
