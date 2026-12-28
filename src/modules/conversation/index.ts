import type { Database } from "../../platform/db/index.js";
import { ConversationStore } from "./repository.js";

export { generateSessionToken, hashSessionToken } from "./repository.js";
export type { ClaimTurnResult, ConversationRecord } from "./repository.js";

export function createConversations(db: Database) {
  return new ConversationStore(db);
}

export type Conversations = ReturnType<typeof createConversations>;
export type TurnReader = Pick<Conversations, "getTurnForConversation">;
export type TurnLifecycle = TurnReader & Pick<Conversations, "claimTurn" | "completeTurn" | "failTurn">;
export type GrantReader = Pick<Conversations, "getInteractionGrant">;
