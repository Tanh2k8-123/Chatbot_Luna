import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadConfig } from "../src/platform/config/index.js";
import { createPGliteDatabase, getDatabase, resetCachedDatabase, type Database } from "../src/platform/db/index.js";
import { createAppRuntime, resetDefaultRuntime, type AppRuntime } from "../src/server/runtime.js";
import healthLiveFn from "../netlify/functions/health-live.js";
import healthReadyFn from "../netlify/functions/health-ready.js";
import {
  createChatHandler,
  createEventsHandler,
  createFeedbackHandler,
  createHealthLiveHandler,
  createHealthReadyHandler,
  createSessionsCurrentHandler,
  createSessionsHandler
} from "../src/server/http/index.js";
import type { CatalogSnapshot } from "../src/contracts/index.js";

const G0_CATALOG = JSON.parse(
  readFileSync(path.resolve(process.cwd(), "backend/data/review/catalog.json"), "utf8")
) as CatalogSnapshot;

const STORE_ORIGIN = "https://denhocluna.netlify.app";

describe("Site B API, CORS, PostgreSQL storage, idempotency & session isolation", () => {
  let db: Database;
  let runtime: AppRuntime;

  beforeEach(async () => {
    db = await createPGliteDatabase(":memory:");
    const config = loadConfig({
      APP_ENV: "production",
      DATABASE_URL: "postgres://unused-because-injected",
      PAYLOAD_HMAC_KEY: "test-hmac-secret-key-at-least-32-chars",
      ALLOWED_ORIGINS: STORE_ORIGIN,
      DEV_ALLOWED_ORIGINS: "http://127.0.0.1:4173",
      LLM_ENABLED: "false",
      CHAT_RATE_LIMIT_PER_SESSION_PER_MIN: "5",
      SESSION_RATE_LIMIT_PER_MIN: "10"
    });
    runtime = await createAppRuntime({
      config,
      db,
      fixtureSnapshot: G0_CATALOG,
      knowledgeDocs: [],
      contactConfig: null
    });
  });

  afterEach(async () => {
    await db.close();
  });

  it("enforces strict CORS for production origin, separates dev origins, and sends CORS + no-store on errors", async () => {
    const sessionsHandler = createSessionsHandler(runtime);
    const chatHandler = createChatHandler(runtime);

    // Preflight from Site A succeeds
    const preflight = await sessionsHandler(
      new Request("https://site-b.netlify.app/.netlify/functions/sessions", {
        method: "OPTIONS",
        headers: { Origin: STORE_ORIGIN }
      })
    );
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get("Access-Control-Allow-Origin")).toBe(STORE_ORIGIN);
    expect(preflight.headers.get("Access-Control-Allow-Headers")).toContain("Authorization");
    expect(preflight.headers.get("Cache-Control")).toBe("private, no-store");

    // Dev origin MUST be rejected when APP_ENV=production!
    const devRejected = await sessionsHandler(
      new Request("https://site-b.netlify.app/.netlify/functions/sessions", {
        method: "POST",
        headers: { Origin: "http://127.0.0.1:4173" }
      })
    );
    expect(devRejected.status).toBe(403);

    // Unknown origin rejected
    const evilRejected = await chatHandler(
      new Request("https://site-b.netlify.app/.netlify/functions/chat", {
        method: "POST",
        headers: { Origin: "https://evil.invalid" }
      })
    );
    expect(evilRejected.status).toBe(403);

    // Error response (401 missing token) STILL includes CORS + private, no-store
    const unauth = await chatHandler(
      new Request("https://site-b.netlify.app/.netlify/functions/chat", {
        method: "POST",
        headers: { Origin: STORE_ORIGIN, "Content-Type": "application/json" },
        body: JSON.stringify({ client_message_id: "msg-1", message: "Xin chào" })
      })
    );
    expect(unauth.status).toBe(401);
    expect(unauth.headers.get("Access-Control-Allow-Origin")).toBe(STORE_ORIGIN);
    expect(unauth.headers.get("Cache-Control")).toBe("private, no-store");
  });

  it("handles idempotent replay, payload conflict (409), body limit (413), session revocation & cross-session isolation", async () => {
    const sessionsHandler = createSessionsHandler(runtime);
    const revokeHandler = createSessionsCurrentHandler(runtime);
    const chatHandler = createChatHandler(runtime);
    const feedbackHandler = createFeedbackHandler(runtime);
    const eventsHandler = createEventsHandler(runtime);

    // Create Session A & Session B
    const sA = await (
      await sessionsHandler(
        new Request("https://site-b.netlify.app/.netlify/functions/sessions", {
          method: "POST",
          headers: { Origin: STORE_ORIGIN }
        })
      )
    ).json();
    const sB = await (
      await sessionsHandler(
        new Request("https://site-b.netlify.app/.netlify/functions/sessions", {
          method: "POST",
          headers: { Origin: STORE_ORIGIN }
        })
      )
    ).json();

    expect(sA.session_token).toMatch(/^luna_sess_/);
    // Verify plaintext session token is NEVER stored in DB!
    const dbConv = await db.query<{ session_token_hash: string }>(
      "SELECT session_token_hash FROM conversations"
    );
    expect(dbConv.rows.every((r) => r.session_token_hash !== sA.session_token)).toBe(true);

    // Oversized body > 16 KB -> 413
    const hugeRes = await chatHandler(
      new Request("https://site-b.netlify.app/.netlify/functions/chat", {
        method: "POST",
        headers: {
          Origin: STORE_ORIGIN,
          Authorization: `Bearer ${sA.session_token}`,
          "Content-Type": "application/json"
        },
        body: JSON.stringify({ client_message_id: "huge-1", message: "a".repeat(20_000) })
      })
    );
    expect(hugeRes.status).toBe(413);

    // Valid turn on Session A
    const turnBody = {
      client_message_id: "cid-dup-1",
      message: "Tìm đèn học dưới 100k"
    };
    const r1 = await chatHandler(
      new Request("https://site-b.netlify.app/.netlify/functions/chat", {
        method: "POST",
        headers: {
          Origin: STORE_ORIGIN,
          Authorization: `Bearer ${sA.session_token}`,
          "Content-Type": "application/json"
        },
        body: JSON.stringify(turnBody)
      })
    );
    expect(r1.status).toBe(200);
    const d1 = await r1.json();
    expect(d1.status).toBe("answered");
    expect(d1.products.length).toBeGreaterThan(0);

    // Exact replay returns same turn_id
    const r2 = await chatHandler(
      new Request("https://site-b.netlify.app/.netlify/functions/chat", {
        method: "POST",
        headers: {
          Origin: STORE_ORIGIN,
          Authorization: `Bearer ${sA.session_token}`,
          "Content-Type": "application/json"
        },
        body: JSON.stringify(turnBody)
      })
    );
    expect(r2.status).toBe(200);
    const d2 = await r2.json();
    expect(d2.turn_id).toBe(d1.turn_id);

    // Same client_message_id with DIFFERENT payload -> 409 MESSAGE_ID_CONFLICT
    const conflict = await chatHandler(
      new Request("https://site-b.netlify.app/.netlify/functions/chat", {
        method: "POST",
        headers: {
          Origin: STORE_ORIGIN,
          Authorization: `Bearer ${sA.session_token}`,
          "Content-Type": "application/json"
        },
        body: JSON.stringify({
          client_message_id: "cid-dup-1",
          message: "Nội dung đã bị sửa"
        })
      })
    );
    expect(conflict.status).toBe(409);
    expect((await conflict.json()).code).toBe("MESSAGE_ID_CONFLICT");

    // Cross-session isolation: Session B CANNOT submit feedback or events for Session A's turn!
    const crossFb = await feedbackHandler(
      new Request("https://site-b.netlify.app/.netlify/functions/feedback", {
        method: "POST",
        headers: {
          Origin: STORE_ORIGIN,
          Authorization: `Bearer ${sB.session_token}`,
          "Content-Type": "application/json"
        },
        body: JSON.stringify({ turn_id: d1.turn_id, rating: "helpful" })
      })
    );
    expect(crossFb.status).toBe(404);

    const crossEv = await eventsHandler(
      new Request("https://site-b.netlify.app/.netlify/functions/events", {
        method: "POST",
        headers: {
          Origin: STORE_ORIGIN,
          Authorization: `Bearer ${sB.session_token}`,
          "Content-Type": "application/json"
        },
        body: JSON.stringify({
          event_id: "evt-cross-1",
          turn_id: d1.turn_id,
          event_type: "product_clicked",
          action_id: d1.products[0].action_id,
          config_version: null
        })
      })
    );
    expect(crossEv.status).toBe(404);

    // Session A valid product_clicked event + deduplication
    const okEv1 = await eventsHandler(
      new Request("https://site-b.netlify.app/.netlify/functions/events", {
        method: "POST",
        headers: {
          Origin: STORE_ORIGIN,
          Authorization: `Bearer ${sA.session_token}`,
          "Content-Type": "application/json"
        },
        body: JSON.stringify({
          event_id: "evt-ok-1",
          turn_id: d1.turn_id,
          event_type: "product_clicked",
          action_id: d1.products[0].action_id,
          config_version: null
        })
      })
    );
    expect(okEv1.status).toBe(200);
    expect((await okEv1.json()).deduplicated).toBe(false);

    const okEv2 = await eventsHandler(
      new Request("https://site-b.netlify.app/.netlify/functions/events", {
        method: "POST",
        headers: {
          Origin: STORE_ORIGIN,
          Authorization: `Bearer ${sA.session_token}`,
          "Content-Type": "application/json"
        },
        body: JSON.stringify({
          event_id: "evt-ok-1",
          turn_id: d1.turn_id,
          event_type: "product_clicked",
          action_id: d1.products[0].action_id,
          config_version: null
        })
      })
    );
    expect(okEv2.status).toBe(200);
    expect((await okEv2.json()).deduplicated).toBe(true);

    // Revoke Session A -> subsequent call returns 401
    const rev = await revokeHandler(
      new Request("https://site-b.netlify.app/.netlify/functions/sessions-current", {
        method: "DELETE",
        headers: { Origin: STORE_ORIGIN, Authorization: `Bearer ${sA.session_token}` }
      })
    );
    expect(rev.status).toBe(200);

    const afterRevoke = await chatHandler(
      new Request("https://site-b.netlify.app/.netlify/functions/chat", {
        method: "POST",
        headers: {
          Origin: STORE_ORIGIN,
          Authorization: `Bearer ${sA.session_token}`,
          "Content-Type": "application/json"
        },
        body: JSON.stringify({ client_message_id: "after-rev-1", message: "Xin chào" })
      })
    );
    expect(afterRevoke.status).toBe(401);
  });

  it("enforces per-session rate limit (429) and keeps health endpoints clean", async () => {
    const sessionsHandler = createSessionsHandler(runtime);
    const chatHandler = createChatHandler(runtime);
    const liveHandler = createHealthLiveHandler(runtime);
    const readyHandler = createHealthReadyHandler(runtime);

    const live = await liveHandler(
      new Request("https://site-b.netlify.app/.netlify/functions/health-live")
    );
    expect(live.status).toBe(200);
    expect(await live.json()).toEqual({ status: "ok" });

    const ready = await readyHandler(
      new Request("https://site-b.netlify.app/.netlify/functions/health-ready")
    );
    expect(ready.status).toBe(200);
    const readyBody = await ready.json();
    expect(readyBody.status).toBe("ready");
    expect(JSON.stringify(readyBody)).not.toContain("hmac");

    const { session_token } = await (
      await sessionsHandler(
        new Request("https://site-b.netlify.app/.netlify/functions/sessions", {
          method: "POST",
          headers: { Origin: STORE_ORIGIN }
        })
      )
    ).json();

    // Limit is 5/min -> 6th request gets 429 RATE_LIMITED
    let lastStatus = 200;
    for (let i = 1; i <= 6; i++) {
      const r = await chatHandler(
        new Request("https://site-b.netlify.app/.netlify/functions/chat", {
          method: "POST",
          headers: {
            Origin: STORE_ORIGIN,
            Authorization: `Bearer ${session_token}`,
            "Content-Type": "application/json"
          },
          body: JSON.stringify({ client_message_id: `rl-${i}`, message: "Xin chào" })
        })
      );
      lastStatus = r.status;
    }
    expect(lastStatus).toBe(429);
  });

  it("keeps health-live 200 and health-ready 503 degraded without stack trace when DATABASE_URL is missing in production/staging", async () => {
    const prevEnv = {
      APP_ENV: process.env.APP_ENV,
      DATABASE_URL: process.env.DATABASE_URL,
      PAYLOAD_HMAC_KEY: process.env.PAYLOAD_HMAC_KEY
    };
    try {
      await resetCachedDatabase();
      resetDefaultRuntime();

      await expect(
        getDatabase(loadConfig({ APP_ENV: "staging", DATABASE_URL: "" }))
      ).rejects.toThrow("DATABASE_URL_REQUIRED_IN_STAGING");

      process.env.APP_ENV = "production";
      process.env.DATABASE_URL = "";
      process.env.PAYLOAD_HMAC_KEY = "";
      resetDefaultRuntime();

      const liveRes = await healthLiveFn(
        new Request("https://tanhchatbot.netlify.app/.netlify/functions/health-live")
      );
      expect(liveRes.status).toBe(200);
      expect(await liveRes.json()).toEqual({ status: "ok" });

      const readyRes = await healthReadyFn(
        new Request("https://tanhchatbot.netlify.app/.netlify/functions/health-ready", {
          headers: { Origin: STORE_ORIGIN }
        })
      );
      expect(readyRes.status).toBe(503);
      expect(readyRes.headers.get("Access-Control-Allow-Origin")).toBe(STORE_ORIGIN);
      expect(await readyRes.json()).toEqual({
        status: "degraded",
        dependencies: { database: "unavailable", chat_enabled: true }
      });
    } finally {
      for (const [k, v] of Object.entries(prevEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      resetDefaultRuntime();
      await resetCachedDatabase();
    }
  });
});
