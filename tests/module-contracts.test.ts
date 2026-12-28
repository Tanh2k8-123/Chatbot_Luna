import { readFileSync } from "node:fs";
import { afterAll, beforeAll, expect, it } from "vitest";
import { loadConfig } from "../src/platform/config/index.js";
import { createPGliteDatabase, type Database } from "../src/platform/db/index.js";
import { createAppRuntime, type AppRuntime } from "../src/server/runtime.js";
import {
  createChatHandler,
  createSessionsHandler,
  createSessionsCurrentHandler,
  createContactConfigHandler,
  createEventsHandler,
  createFeedbackHandler,
  createHealthLiveHandler,
  createHealthReadyHandler
} from "../src/server/http/index.js";
import type { ChatResponseBody } from "../src/contracts/index.js";

const origin = "https://denhocluna.netlify.app";
let db: Database;
let app: AppRuntime;

beforeAll(async () => {
  db = await createPGliteDatabase(":memory:");
  app = await createAppRuntime({
    db,
    config: loadConfig({ APP_ENV: "test", ALLOWED_ORIGINS: origin, LLM_ENABLED: "false" }),
    fixtureSnapshot: JSON.parse(readFileSync("backend/data/review/catalog.json", "utf8")),
    knowledgeDocs: [],
    contactConfig: null
  });
});
afterAll(async () => db.close());

it("preserves the eight HTTP contracts, issued actions, replay and feedback updates", async () => {
  let token = "";
  async function call(
    handler: (req: Request) => Promise<Response>,
    method: string,
    status: number,
    body?: object,
    route?: string
  ) {
    const response = await handler(
      new Request("https://site-b.invalid/", {
        method,
        headers: {
          Origin: origin,
          Authorization: "Bearer " + token,
          "Content-Type": "application/json"
        },
        body: JSON.stringify(body)
      })
    );
    expect(response.status).toBe(status);
    expect(response.headers.get("access-control-allow-origin")).toBe(origin);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    if (route) expect(response.headers.get("server-timing")).toContain('desc="' + route + '"');
    return response.json();
  }
  expect(await call(createHealthLiveHandler(app), "GET", 200)).toEqual({ status: "ok" });
  expect(await call(createHealthReadyHandler(app), "GET", 200)).toMatchObject({
    status: "ready",
    dependencies: { database: "ok", chat_enabled: true }
  });
  expect(await call(createContactConfigHandler(app), "GET", 200)).toEqual({
    enabled: false,
    version: null,
    contact: null
  });
  const session = await call(createSessionsHandler(app), "POST", 201);
  token = session.session_token;
  expect(token).toMatch(/^luna_sess_/);
  const chat = createChatHandler(app);
  const body = { client_message_id: "migration-01", message: "Tìm đèn học dưới 100k có remote" };
  const first = await call(chat, "POST", 200, body, "m1");
  expect(first.conversation_id).toBe(session.conversation_id);
  const replay = await call(chat, "POST", 200, body, "replay");
  expect(replay).toMatchObject({
    turn_id: first.turn_id,
    products: first.products,
    answer: first.answer
  });
  const events = createEventsHandler(app);
  const event = {
    event_id: "event-1",
    event_type: "product_clicked",
    turn_id: first.turn_id,
    action_id: first.products[0].action_id,
    config_version: null
  };
  expect(await call(events, "POST", 422, { ...event, action_id: "not-issued" })).toMatchObject({
    code: "INVALID_REQUEST"
  });
  await call(events, "POST", 422, { ...event, config_version: "wrong" });
  expect(await call(events, "POST", 200, event)).toMatchObject({ recorded: true, deduplicated: false });
  expect(await call(events, "POST", 200, event)).toMatchObject({ recorded: true, deduplicated: true });
  const feedback = createFeedbackHandler(app);
  const saved = await call(feedback, "POST", 200, { turn_id: first.turn_id, rating: "helpful" });
  expect(
    await call(feedback, "POST", 200, { turn_id: first.turn_id, rating: "not_helpful" })
  ).toMatchObject({ saved: true, feedback_id: saved.feedback_id });
  expect(await call(createSessionsCurrentHandler(app), "DELETE", 200)).toMatchObject({ revoked: true });
  await call(feedback, "POST", 401, { turn_id: first.turn_id, rating: "helpful" });
});

it("rolls back the response and state if the final knowledge gap write fails", async () => {
  const store = app.conversations;
  const tokenHash = "synthetic-rollback-test";
  const session = await store.createConversation(tokenHash, 24);
  const claim = await store.claimTurn({
    tokenHash,
    clientMessageId: "atomic-01",
    payloadFingerprint: "test",
    redactedInput: "test",
    leaseSeconds: 15
  });
  if (claim.kind !== "claimed") throw new Error(claim.kind);
  const result: ChatResponseBody = {
    request_id: "test",
    conversation_id: session.id,
    turn_id: claim.turnId,
    answer: "test",
    status: "unknown",
    products: [],
    citations: [],
    follow_up: null,
    catalog_version: null,
    contact_version: null,
    outcomes: [],
    actions: []
  };
  const args = {
    conversationId: session.id,
    turnId: claim.turnId,
    attemptId: claim.attemptId,
    expectedStateVersion: claim.conversation.state_version,
    newState: { ...claim.conversation.state, require_in_stock: true },
    response: result,
    httpStatus: 200,
    catalogVersion: null,
    knowledgeVersions: [],
    promptVersion: "test",
    attempts: [],
    usage: {},
    route: "direct",
    recommendedVariantIds: [],
    knowledgeGaps: [
      { intent: "test", variant_id: "", field: "stock", reason: "unknown", source_version: "test" }
    ]
  };
  await db.query(
    "ALTER TABLE knowledge_gaps_daily ADD CONSTRAINT forced_failure CHECK (intent <> 'test')"
  );
  try {
    await expect(store.completeTurn(args)).rejects.toThrow(/forced_failure/);
    const stored = await db.query("SELECT status, response_json FROM turns WHERE id = $1", [
      claim.turnId
    ]);
    expect(stored.rows).toEqual([{ status: "pending", response_json: null }]);
    expect(await store.getActiveConversation(tokenHash)).toMatchObject({
      state_version: claim.conversation.state_version,
      state: { require_in_stock: false }
    });
  } finally {
    await db.query("ALTER TABLE knowledge_gaps_daily DROP CONSTRAINT forced_failure");
  }
  expect(await store.completeTurn(args)).toEqual({ committed: true });
  expect(await store.completeTurn(args)).toEqual({ committed: false });
  expect(await store.getKnowledgeGapsSummary()).toContainEqual(
    expect.objectContaining({ intent: "test", count: 1 })
  );
});
