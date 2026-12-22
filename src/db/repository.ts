import crypto from "node:crypto";
import type { Database } from "./database.js";
import {
  createInitialState,
  type CatalogSnapshot,
  type ChatResponseBody,
  type ConversationState,
  type TurnAction,
  type TurnOutcome
} from "../domain/types.js";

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

export interface QuotaReservationResult {
  allowed: boolean;
  leaseId?: string;
  reason?: "rpm" | "tpm" | "daily_requests" | "daily_budget" | "concurrency";
  retryAfterSeconds?: number;
}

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

export class LunaRepository {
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
  ): Promise<TurnRecord | null> {
    const res = await this.db.query<TurnRecord>(
      `SELECT * FROM turns WHERE id = $1 AND conversation_id = $2`,
      [turnId, conversationId]
    );
    return res.rows[0] ?? null;
  }

  async saveFeedback(params: {
    conversationId: string;
    turnId: string;
    rating: "helpful" | "not_helpful";
    redactedComment: string | null;
    now?: Date;
  }): Promise<{ ok: true; feedbackId: string } | { ok: false; reason: "turn_not_found" }> {
    const turn = await this.getTurnForConversation(params.conversationId, params.turnId);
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
    const turn = await this.getTurnForConversation(params.conversationId, params.turnId);
    if (!turn || turn.status !== "completed" || !turn.response_json) {
      return { ok: false, reason: "turn_not_found" };
    }

    const response = turn.response_json;
    const actions: TurnAction[] = Array.isArray(turn.granted_actions_json)
      ? turn.granted_actions_json
      : response.actions ?? [];

    // Validate event rules per v3 §9.2
    if (params.eventType === "contact_shown") {
      if (params.actionId !== null) return { ok: false, reason: "invalid_action" };
      if (!response.contact_version || params.configVersion !== response.contact_version) {
        return { ok: false, reason: "config_mismatch" };
      }
    } else if (params.eventType === "product_clicked") {
      if (params.configVersion !== null) return { ok: false, reason: "config_mismatch" };
      const matchProduct = (response.products ?? []).some((p) => p.action_id === params.actionId);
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
        (!response.contact_version || params.configVersion !== response.contact_version)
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

  async checkRateLimit(
    bucketKey: string,
    limitPerMinute: number,
    now: Date = new Date()
  ): Promise<{ allowed: boolean; retryAfterSeconds: number; count: number }> {
    const windowMs = 60_000;
    const windowStartMs = Math.floor(now.getTime() / windowMs) * windowMs;
    const windowStartIso = new Date(windowStartMs).toISOString();
    const retryAfterSeconds = Math.max(
      1,
      Math.ceil((windowStartMs + windowMs - now.getTime()) / 1000)
    );

    const res = await this.db.query<{ count: number }>(
      `INSERT INTO rate_limit_windows (bucket_key, window_start, count)
       VALUES ($1, $2::timestamptz, 1)
       ON CONFLICT (bucket_key, window_start)
       DO UPDATE SET count = rate_limit_windows.count + 1
       RETURNING count`,
      [bucketKey, windowStartIso]
    );
    const count = Number(res.rows[0]?.count ?? 1);
    return {
      allowed: count <= limitPerMinute,
      retryAfterSeconds,
      count
    };
  }

  async reserveLlmQuota(params: {
    estimatedInputTokens: number;
    maxOutputTokens: number;
    estimatedCostUsd: number;
    rpmBudget: number;
    tpmBudget: number;
    dailyRequestLimit: number;
    dailyBudgetUsd: number;
    maxConcurrency: number;
    leaseTtlSeconds: number;
    now?: Date;
  }): Promise<QuotaReservationResult> {
    const now = params.now ?? new Date();
    const nowIso = now.toISOString();
    const windowAgoIso = new Date(now.getTime() - 60_000).toISOString();
    const expiresAtIso = new Date(now.getTime() + params.leaseTtlSeconds * 1000).toISOString();
    const day = toIsoDate(now);
    const leaseId = "q_" + crypto.randomUUID();

    return this.db.transaction(async (tx) => {
      // Ensure today's usage_daily row exists and lock it for atomic multi-worker check
      await tx.query(
        `INSERT INTO usage_daily (day, updated_at)
         VALUES ($1::date, $2::timestamptz)
         ON CONFLICT (day) DO NOTHING`,
        [day, nowIso]
      );
      const dailyRes = await tx.query<{
        reserved_requests: number;
        reserved_cost_usd: number;
      }>(
        `SELECT reserved_requests, reserved_cost_usd
         FROM usage_daily WHERE day = $1::date FOR UPDATE`,
        [day]
      );
      const daily = dailyRes.rows[0] ?? { reserved_requests: 0, reserved_cost_usd: 0 };

      if (Number(daily.reserved_requests) + 1 > params.dailyRequestLimit) {
        return { allowed: false, reason: "daily_requests", retryAfterSeconds: 60 };
      }
      if (
        params.dailyBudgetUsd > 0 &&
        Number(daily.reserved_cost_usd) + params.estimatedCostUsd > params.dailyBudgetUsd
      ) {
        return { allowed: false, reason: "daily_budget", retryAfterSeconds: 60 };
      }

      // Check active concurrency
      const concRes = await tx.query<{ active: string | number }>(
        `SELECT COUNT(*)::int AS active
         FROM llm_quota_leases
         WHERE status = 'reserved' AND expires_at > $1::timestamptz`,
        [nowIso]
      );
      if (Number(concRes.rows[0]?.active ?? 0) >= params.maxConcurrency) {
        return { allowed: false, reason: "concurrency", retryAfterSeconds: 2 };
      }

      // Check 60s sliding RPM and TPM
      const winRes = await tx.query<{ reqs: string | number; tokens: string | number }>(
        `SELECT
           COUNT(*)::int AS reqs,
           COALESCE(SUM(
             CASE
               WHEN status = 'reconciled' THEN COALESCE(actual_input_tokens, 0) + COALESCE(actual_output_tokens, 0)
               ELSE reserved_input_tokens + reserved_output_tokens
             END
           ), 0)::bigint AS tokens
         FROM llm_quota_leases
         WHERE created_at >= $1::timestamptz AND status <> 'released'`,
        [windowAgoIso]
      );
      const usedReqs = Number(winRes.rows[0]?.reqs ?? 0);
      const usedTokens = Number(winRes.rows[0]?.tokens ?? 0);

      if (usedReqs + 1 > params.rpmBudget) {
        return { allowed: false, reason: "rpm", retryAfterSeconds: 10 };
      }
      if (usedTokens + params.estimatedInputTokens + params.maxOutputTokens > params.tpmBudget) {
        return { allowed: false, reason: "tpm", retryAfterSeconds: 10 };
      }

      await tx.query(
        `INSERT INTO llm_quota_leases (
           lease_id, created_at, expires_at, status,
           reserved_input_tokens, reserved_output_tokens, reserved_cost_usd
         ) VALUES ($1, $2::timestamptz, $3::timestamptz, 'reserved', $4, $5, $6)`,
        [
          leaseId,
          nowIso,
          expiresAtIso,
          params.estimatedInputTokens,
          params.maxOutputTokens,
          params.estimatedCostUsd
        ]
      );

      await tx.query(
        `UPDATE usage_daily
         SET reserved_requests = reserved_requests + 1,
             reserved_input_tokens = reserved_input_tokens + $2,
             reserved_output_tokens = reserved_output_tokens + $3,
             reserved_cost_usd = reserved_cost_usd + $4,
             updated_at = $5::timestamptz
         WHERE day = $1::date`,
        [
          day,
          params.estimatedInputTokens,
          params.maxOutputTokens,
          params.estimatedCostUsd,
          nowIso
        ]
      );

      return { allowed: true, leaseId };
    });
  }

  async reconcileLlmQuota(params: {
    leaseId: string;
    actualInputTokens: number | null;
    actualOutputTokens: number | null;
    actualCostUsd: number | null;
    wasPreSendAbort?: boolean;
    now?: Date;
  }): Promise<void> {
    const now = params.now ?? new Date();
    const nowIso = now.toISOString();
    const day = toIsoDate(now);

    await this.db.transaction(async (tx) => {
      const leaseRes = await tx.query<{
        status: string;
        reserved_input_tokens: number;
        reserved_output_tokens: number;
        reserved_cost_usd: number;
      }>(
        `SELECT status, reserved_input_tokens, reserved_output_tokens, reserved_cost_usd
         FROM llm_quota_leases WHERE lease_id = $1 FOR UPDATE`,
        [params.leaseId]
      );
      const lease = leaseRes.rows[0];
      if (!lease || lease.status !== "reserved") return;

      if (params.wasPreSendAbort) {
        await tx.query(`UPDATE llm_quota_leases SET status = 'released' WHERE lease_id = $1`, [
          params.leaseId
        ]);
        await tx.query(
          `UPDATE usage_daily
           SET reserved_requests = GREATEST(0, reserved_requests - 1),
               reserved_input_tokens = GREATEST(0, reserved_input_tokens - $2),
               reserved_output_tokens = GREATEST(0, reserved_output_tokens - $3),
               reserved_cost_usd = GREATEST(0, reserved_cost_usd - $4),
               updated_at = $5::timestamptz
           WHERE day = $1::date`,
          [
            day,
            lease.reserved_input_tokens,
            lease.reserved_output_tokens,
            lease.reserved_cost_usd,
            nowIso
          ]
        );
        return;
      }

      if (
        params.actualInputTokens === null ||
        params.actualOutputTokens === null ||
        params.actualCostUsd === null
      ) {
        // Missing usage: keep reserved estimate, mark unreconciled, NEVER write 0 cost!
        await tx.query(
          `UPDATE llm_quota_leases SET status = 'unreconciled' WHERE lease_id = $1`,
          [params.leaseId]
        );
        await tx.query(
          `UPDATE usage_daily
           SET actual_requests = actual_requests + 1,
               unreconciled_count = unreconciled_count + 1,
               updated_at = $2::timestamptz
           WHERE day = $1::date`,
          [day, nowIso]
        );
        return;
      }

      const deltaInput = params.actualInputTokens - Number(lease.reserved_input_tokens);
      const deltaOutput = params.actualOutputTokens - Number(lease.reserved_output_tokens);
      const deltaCost = params.actualCostUsd - Number(lease.reserved_cost_usd);

      await tx.query(
        `UPDATE llm_quota_leases
         SET status = 'reconciled',
             actual_input_tokens = $2,
             actual_output_tokens = $3,
             actual_cost_usd = $4
         WHERE lease_id = $1`,
        [params.leaseId, params.actualInputTokens, params.actualOutputTokens, params.actualCostUsd]
      );

      await tx.query(
        `UPDATE usage_daily
         SET actual_requests = actual_requests + 1,
             actual_input_tokens = actual_input_tokens + $2,
             actual_output_tokens = actual_output_tokens + $3,
             actual_cost_usd = actual_cost_usd + $4,
             reserved_input_tokens = GREATEST(0, reserved_input_tokens + $5),
             reserved_output_tokens = GREATEST(0, reserved_output_tokens + $6),
             reserved_cost_usd = GREATEST(0, reserved_cost_usd + $7),
             updated_at = $8::timestamptz
         WHERE day = $1::date`,
        [
          day,
          params.actualInputTokens,
          params.actualOutputTokens,
          params.actualCostUsd,
          deltaInput,
          deltaOutput,
          deltaCost,
          nowIso
        ]
      );
    });
  }

  async saveCatalogSnapshotAtomic(snapshot: CatalogSnapshot): Promise<void> {
    await this.db.transaction(async (tx) => {
      await tx.query(`UPDATE catalog_snapshots SET is_active = false WHERE is_active = true`);
      await tx.query(
        `INSERT INTO catalog_snapshots (
           catalog_version, source_id, source_updated_at, retrieved_at, payload_json, is_active
         ) VALUES ($1, $2, $3::timestamptz, $4::timestamptz, $5::jsonb, true)
         ON CONFLICT (catalog_version)
         DO UPDATE SET
           retrieved_at = EXCLUDED.retrieved_at,
           source_updated_at = EXCLUDED.source_updated_at,
           payload_json = EXCLUDED.payload_json,
           is_active = true`,
        [
          snapshot.catalog_version,
          snapshot.source_id,
          snapshot.source_updated_at,
          snapshot.retrieved_at,
          JSON.stringify(snapshot)
        ]
      );
    });
  }

  async getActiveCatalogSnapshot(): Promise<CatalogSnapshot | null> {
    const res = await this.db.query<{ payload_json: CatalogSnapshot }>(
      `SELECT payload_json FROM catalog_snapshots WHERE is_active = true LIMIT 1`
    );
    return res.rows[0]?.payload_json ?? null;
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
    await this.db.query(
      `DELETE FROM rate_limit_windows WHERE window_start < ($1::timestamptz - INTERVAL '1 hour')`,
      [now.toISOString()]
    );
    return res.rowCount;
  }
}
