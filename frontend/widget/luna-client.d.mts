export function resolveApiBase(doc?: Document): string;
export function slugifyOptionLabel(label: string | null | undefined): string;
export function readPageContext(
  loc?: Location,
  doc?: Document
): {
  product_id: string | null;
  variant_id: string | null;
  variant_label: string | null;
};
export function createLunaClient(customApiBase?: string): {
  apiBase: string;
  storageKeys: { sessionKey: string; listKey: string; uiKey: string };
  getSessionToken(): string | null;
  newTurn(
    message: string,
    retryOf?: { turn_id: string; action_id: string } | null
  ): {
    client_message_id: string;
    message: string;
    last_list_turn_id: string | null;
    retry_of: { turn_id: string; action_id: string } | null;
    page_context: { product_id: string | null; variant_id: string | null };
  };
  rememberList(reply: { turn_id?: string; products?: unknown[] }): void;
  sendTurn(turn: Record<string, unknown>): Promise<Record<string, unknown>>;
  sendFeedback(
    turnId: string,
    rating: "helpful" | "not_helpful",
    comment?: string | null
  ): Promise<unknown>;
  sendEvent(params: {
    turn_id: string;
    event_type: string;
    action_id?: string | null;
    config_version?: string | null;
  }): Promise<unknown>;
  revokeSession(): Promise<void>;
  loadUiSnapshot(): unknown;
  saveUiSnapshot(snapshot: unknown): void;
};
