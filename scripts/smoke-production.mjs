import { createHmac, randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { requireSha } from "./cd/artifact.mjs";

export const SITE = "https://tanhchatbot.netlify.app";
const origin = "https://denhocluna.netlify.app";
const prefix = "/.netlify/functions/";
const check = (ok, label) => {
  if (!ok) throw new Error("Smoke failed: " + label);
};

// Only synthetic traffic. Do not log response bodies, session IDs or Authorization.
export async function smoke(sha, request = fetch, wait = sleep, report = console.log) {
  requireSha(sha);
  let token;
  async function call(path, method = "GET", payload) {
    const headers = { Origin: origin, "Cache-Control": "no-cache" };
    const secret = process.env.OBS_PROBE_KEY;
    if (secret && secret.length >= 32 && method !== "OPTIONS" && path.startsWith(prefix)) {
      const at = Date.now();
      const signature = createHmac("sha256", secret)
        .update([at, method, path.slice(prefix.length)].join(":"))
        .digest("hex");
      headers["X-Luna-Probe"] = at + "." + signature;
    }
    if (token) headers.Authorization = "Bearer " + token;
    if (payload) headers["Content-Type"] = "application/json";
    if (method === "OPTIONS") {
      headers["Access-Control-Request-Method"] = "POST";
      headers["Access-Control-Request-Headers"] = "authorization, content-type";
    }
    const response = await request(SITE + path, {
      method, headers, body: JSON.stringify(payload), redirect: "error", signal: AbortSignal.timeout(20000)
    });
    if (path.startsWith(prefix)) {
      check(response.headers.get("access-control-allow-origin") === origin, "CORS " + method + " " + path);
      check(response.headers.get("cache-control")?.includes("no-store"), "cache policy " + path);
    }
    const body = response.status === 204 ? null : await response.json();
    return { status: response.status, body, headers: response.headers };
  }

  const version = await call("/version.json?run=" + randomUUID());
  check(version.status === 200 && version.body.sha === sha, "production version");
  const live = await call("/health/live");
  const ready = await call("/health/ready");
  check(live.status === 200 && live.body.status === "ok", "liveness");
  check(ready.status === 200 && ready.body.status === "ready" &&
    ready.body.dependencies?.database === "ok" && ready.body.dependencies?.chat_enabled === true, "readiness");

  const preflight = await call(prefix + "chat", "OPTIONS");
  const allowed = preflight.headers.get("access-control-allow-headers")?.toLowerCase().split(/,\s*/) ?? [];
  check(preflight.status === 204 && allowed.includes("authorization") && allowed.includes("content-type") &&
    preflight.headers.get("access-control-allow-methods")?.includes("POST"), "preflight");
  const session = await call(prefix + "sessions", "POST");
  token = session.body?.session_token;
  check(session.status === 201 && typeof token === "string" && token.length > 0, "session");
  let degraded = false;
  try {
    const greeting = { client_message_id: randomUUID(), message: "Xin chào" };
    const first = await call(prefix + "chat", "POST", greeting);
    check(first.status === 200 && first.body.turn_id && first.body.answer?.trim(), "greeting");
    const again = await call(prefix + "chat", "POST", greeting);
    check(again.status === 200 && again.body.turn_id === first.body.turn_id &&
      again.body.answer === first.body.answer && again.headers.get("server-timing")?.includes('desc="replay"'), "replay");

    for (let attempt = 1; attempt <= 3; attempt++) {
      const result = await call(prefix + "chat", "POST", {
        client_message_id: randomUUID(), message: "Tìm đèn học dưới 100k"
      });
      if (result.status === 503 && result.body?.code === "CATALOG_UNAVAILABLE") {
        report("::warning::CATALOG_UNAVAILABLE attempt " + attempt + "/3");
        if (attempt === 3) degraded = true;
        else await wait(3000);
        continue;
      }
      const products = result.body?.products;
      check(result.status === 200 && Array.isArray(products) &&
        (products.length > 0 || result.body.status === "no_match"), "catalog response");
      check(products.every(p => Number.isSafeInteger(p.price_vnd) && p.price_vnd >= 0 && p.price_vnd < 100000),
        "catalog price");
      break;
    }
  } finally {
    const end = await call(prefix + "sessions-current", "DELETE");
    check(end.status === 200 && end.body?.revoked === true, "revoke session");
  }
  report("Production version, health, CORS, session, chat, replay and revocation passed.");
  return { degraded };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  smoke(process.argv[2]).catch(error => {
    console.error(error.message.startsWith("Smoke failed:") ? error.message : "Smoke request failed");
    process.exitCode = 1;
  });
}
