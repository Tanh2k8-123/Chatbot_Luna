import type { Database } from "../db/index.js";
import { RateLimiter } from "./repository.js";

export function createRateLimiter(db: Database) {
  return new RateLimiter(db);
}
export type RateLimits = ReturnType<typeof createRateLimiter>;
