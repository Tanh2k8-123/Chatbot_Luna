import { createHmac } from "node:crypto";
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { seal, verify } from "../scripts/cd/artifact.mjs";
import { release } from "../scripts/cd/deploy.mjs";
import { smoke, SITE } from "../scripts/smoke-production.mjs";

const sha = "a".repeat(40);
const other = "b".repeat(40);
const siteId = "9172f1db-e877-4348-9cfa-cb1eee4572ff";
const env = {
  GITHUB_SHA: sha, GITHUB_REF: "refs/heads/main", GITHUB_EVENT_NAME: "push",
  GITHUB_REPOSITORY: "Tanh2k8-123/Chatbot_Luna", CD_ENABLED: "true",
  NETLIFY_SITE_ID: siteId, NETLIFY_AUTH_TOKEN: "fake", GH_TOKEN: "fake"
};

test("only exact assets, SHA and checksum from the verified job are accepted", t => {
  const root = mkdtempSync(join(tmpdir(), "luna-release-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "public/widget"), { recursive: true });
  for (const name of ["index.html", "site-b.js", "site-b.css", "widget/luna-client.mjs",
    "widget/luna-widget.js", "widget/luna-widget.css"]) writeFileSync(join(root, "public", name), name);
  const digest = seal(root, sha);
  verify(root, sha, digest);
  assert.throws(() => verify(root, other, digest), /revision/);
  assert.throws(() => verify(root, sha, "bad"), /checksum/);
  writeFileSync(join(root, "public/index.html"), "changed");
  assert.throws(() => verify(root, sha, digest), /checksum/);
  writeFileSync(join(root, "public/.env"), "not allowed");
  assert.throws(() => verify(root, sha, digest), /Unexpected/);
});

function fake() {
  const live = { id: "1".repeat(24), context: "production", state: "ready" };
  const site = { id: siteId, name: "tanhchatbot", ssl_url: SITE, published_deploy: live,
    build_settings: { stop_builds: true } };
  const io = {
    count: 0, checks: 0, live, meta: site, log() {}, verify() {}, checkout: () => sha,
    site: async () => site, head: async () => sha, version: async () => io.count ? sha : other,
    wait: async () => { throw new Error("unexpected wait"); },
    smoke: async () => { io.checks++; return { degraded: false }; },
    upload() {
      io.count++;
      site.published_deploy = { ...live, id: "2".repeat(24), commit_ref: sha };
      return { site_id: siteId, deploy_id: site.published_deploy.id, url: SITE };
    }
  };
  return io;
}

test("fork, PR, feature branch, disabled CD, wrong credentials or SHA never upload", async () => {
  for (const invalid of [{ GITHUB_REPOSITORY: "fork/repo" }, { GITHUB_EVENT_NAME: "pull_request" },
    { GITHUB_REF: "refs/heads/feat/test" }, { CD_ENABLED: "false" }, { NETLIFY_SITE_ID: "bad" },
    { NETLIFY_AUTH_TOKEN: "" }, { GITHUB_SHA: other }]) {
    const io = fake();
    await assert.rejects(release({ ...env, ...invalid }, io));
    assert.equal(io.count, 0);
  }
});

test("wrong site, automatic Git builds or publication lock close the gate", async () => {
  for (const update of [io => io.meta.id = "other", io => io.live.locked = true,
    io => io.meta.build_settings.stop_builds = false]) {
    const io = fake();
    update(io);
    await assert.rejects(release(env, io));
    assert.equal(io.count, 0);
  }
});

test("out-of-order CI and rerun of the same SHA cannot overwrite production", async () => {
  const io = fake();
  io.head = async () => other;
  assert.equal(await release(env, io), "superseded");
  assert.equal(io.count, 0);
  io.head = async () => sha;
  assert.equal(await release(env, io), "verified");
  assert.equal(await release(env, io), "verified");
  assert.equal(io.count, 1);
  assert.equal(io.checks, 2);
});

test("a draft, an unexpected revision or an intervening deploy cannot be recorded as good", async () => {
  for (const override of [{ context: "draft" }, { commit_ref: other }, { id: "3".repeat(24) }]) {
    const io = fake();
    const upload = io.upload;
    io.upload = () => {
      const answer = upload();
      Object.assign(io.meta.published_deploy, override);
      return answer;
    };
    await assert.rejects(release(env, io));
    assert.equal(io.checks, 0);
  }
});

function mockApi({ price = 85000, failures = 0, replayId = "one", version = sha } = {}) {
  const data = { revoked: 0, lookups: 0, greetings: [] };
  data.fetch = async (url, options) => {
    const path = new URL(url).pathname;
    const headers = { "access-control-allow-origin": "https://denhocluna.netlify.app",
      "cache-control": "private, no-store", "access-control-allow-headers": "Authorization, Content-Type",
      "access-control-allow-methods": "POST, OPTIONS" };
    const json = (body, status = 200) => Response.json(body, { headers, status });
    if (path === "/version.json") return json({ sha: version });
    if (path === "/health/live") return json({ status: "ok" });
    if (path === "/health/ready") return json({ status: "ready", dependencies: { database: "ok", chat_enabled: true } });
    if (options.method === "OPTIONS") return new Response(null, { status: 204, headers });
    if (path.endsWith("/sessions")) return json({ session_token: "synthetic" }, 201);
    assert.equal(options.headers.Authorization, "Bearer synthetic");
    if (options.method === "DELETE") {
      data.revoked++;
      return json({ revoked: true });
    }
    const body = JSON.parse(options.body);
    if (body.message === "Xin chào") {
      data.greetings.push(body.client_message_id);
      const again = data.greetings.length > 1;
      if (again) headers["server-timing"] = 'luna;desc="replay";dur=1';
      return json({ turn_id: again ? replayId : "one", answer: "ok" });
    }
    if (++data.lookups <= failures) return json({ code: "CATALOG_UNAVAILABLE" }, 503);
    return json({ products: [{ price_vnd: price }] });
  };
  return data;
}

test("catalog retries are bounded, warnings do not suppress revocation", async () => {
  for (const failures of [0, 1, 3]) {
    const api = mockApi({ failures });
    const logs = [];
    const result = await smoke(sha, api.fetch, async () => {}, line => logs.push(line));
    assert.equal(result.degraded, failures === 3);
    assert.equal(logs.filter(l => l.startsWith("::warning")).length, failures);
    assert.equal(api.lookups, Math.min(failures + 1, 3));
    assert.equal(api.revoked, 1);
    assert.equal(api.greetings[0], api.greetings[1]);
  }
});

test("wrong version fails before session creation, bad prices or replay always revoke", async () => {
  for (const bad of [{ version: other }, { price: 100000 }, { replayId: "two" }]) {
    const api = mockApi(bad);
    await assert.rejects(smoke(sha, api.fetch), /Smoke failed/);
    assert.equal(api.revoked, bad.version ? 0 : 1);
  }
});

test("smoke request markers are short-lived, endpoint-bound and never send the shared key", async () => {
  const api = mockApi();
  const key = "local-only-test-marker".repeat(2);
  const prior = process.env.OBS_PROBE_KEY;
  process.env.OBS_PROBE_KEY = key;
  try {
    await smoke(sha, async (url, options) => {
      const path = new URL(url).pathname;
      const marker = options.headers["X-Luna-Probe"];
      assert.equal(JSON.stringify(options).includes(key), false);
      if (path.startsWith("/.netlify/functions/") && options.method !== "OPTIONS") {
        const [at, signature] = marker.split(".");
        assert.ok(Math.abs(Date.now() - Number(at)) < 60000);
        assert.equal(signature, createHmac("sha256", key)
          .update([at, options.method, path.split("/").at(-1)].join(":")).digest("hex"));
      } else {
        assert.equal(marker, undefined);
      }
      return api.fetch(url, options);
    }, async () => {}, () => {});
  } finally {
    if (prior === undefined) delete process.env.OBS_PROBE_KEY;
    else process.env.OBS_PROBE_KEY = prior;
  }
});
