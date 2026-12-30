import type { Database } from "../../platform/db/index.js";
import crypto from "node:crypto";

export interface QuotaReservationResult {
  allowed: boolean;
  leaseId?: string;
  reason?: "rpm" | "tpm" | "daily_requests" | "daily_budget" | "concurrency";
  retryAfterSeconds?: number;
}
function toIsoDate(date: Date): string {
  return date.toISOString().slice(0, 10);
}


export class QuotaLedger {
  constructor(private readonly db: Database) {}

  async dailySnapshot(now = new Date()) {
    const day = toIsoDate(now);
    const { rows } = await this.db.query<{
      reserved_requests: number; actual_requests: number; reserved_cost_usd: number;
      actual_cost_usd: number; actual_input_tokens: number; actual_output_tokens: number;
      unreconciled_count: number;
    }>(
      "SELECT reserved_requests, actual_requests, reserved_cost_usd, actual_cost_usd, " +
      "actual_input_tokens, actual_output_tokens, unreconciled_count FROM usage_daily WHERE day = $1::date",
      [day]
    );
    return rows[0] ? { day, ...rows[0] } : null;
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
}
