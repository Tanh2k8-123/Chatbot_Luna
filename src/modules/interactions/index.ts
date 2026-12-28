import type { Database } from "../../platform/db/index.js";
import type { GrantReader } from "../conversation/index.js";
import { Interactions } from "./repository.js";

export function createInteractions(db: Database, grants: GrantReader) {
  return new Interactions(db, grants);
}
export type InteractionApi = ReturnType<typeof createInteractions>;
