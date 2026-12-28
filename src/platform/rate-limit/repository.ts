import type { Database } from "../../platform/db/index.js";

export class RateLimiter {
  constructor(private readonly db: Database) {}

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

  async cleanupWindows(now: Date): Promise<void> {
    await this.db.query(
      `DELETE FROM rate_limit_windows WHERE window_start < ($1::timestamptz - INTERVAL '1 hour')`,
      [now.toISOString()]
    );
  }
}
