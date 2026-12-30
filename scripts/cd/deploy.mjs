import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { requireSha, verify } from "./artifact.mjs";
import { SITE, smoke } from "../smoke-production.mjs";

const repo = "Tanh2k8-123/Chatbot_Luna";
const siteId = "9172f1db-e877-4348-9cfa-cb1eee4572ff";
const api = "https://api.netlify.com/api/v1";
const validId = id => typeof id === "string" && /^[a-f0-9]{24}$/.test(id);

function ensure(condition, message) {
  if (!condition) throw new Error(message);
}

export function checkSite(site) {
  ensure(site.id === siteId && site.ssl_url === SITE && site.name === "tanhchatbot", "Unexpected site");
  ensure(site.build_settings?.stop_builds === true, "Netlify Git builds must be stopped");
  ensure(!site.published_deploy?.locked, "Production locked");
  ensure(validId(site.published_deploy?.id), "Missing previous deploy");
  return site.published_deploy;
}

export async function release(env, io) {
  const sha = requireSha(env.GITHUB_SHA);
  ensure(env.GITHUB_REPOSITORY === repo && env.GITHUB_EVENT_NAME === "push" &&
    env.GITHUB_REF === "refs/heads/main" && env.CD_ENABLED === "true", "Invalid release trigger");
  ensure(env.NETLIFY_SITE_ID === siteId && env.NETLIFY_AUTH_TOKEN && env.GH_TOKEN, "Missing deployment credentials or wrong site");
  ensure(io.checkout() === sha, "Checkout mismatch");
  io.verify(sha, env.ARTIFACT_DIGEST);
  const previous = checkSite(await io.site());
  io.log("Previous deployment: " + previous.id);
  const current = await io.version();
  const head = await io.head();
  if (requireSha(head) !== sha) {
    io.log("Superseded by " + head + ". No upload.");
    return "superseded";
  }
  let id = previous.id;
  if (current !== sha) {
    io.log("Uploading revision " + sha);
    const upload = io.upload(sha);
    ensure(upload.site_id === siteId && validId(upload.deploy_id) && upload.url, "Unexpected or draft CLI result");
    id = upload.deploy_id;
  } else {
    io.log("Revision already live. Recheck only.");
  }
  io.log("Candidate: https://app.netlify.com/projects/tanhchatbot/deploys/" + id);
  const deadline = Date.now() + 180000;
  let confirmed = false;
  while (Date.now() < deadline) {
    const live = checkSite(await io.site());
    if (live.id === id) {
      ensure(live.context === "production" && live.state === "ready", "Not a ready production deploy");
      ensure(!live.commit_ref || live.commit_ref === sha, "Netlify commit mismatch");
      if (await io.version() === sha) {
        confirmed = true;
        break;
      }
    } else {
      ensure(live.id === previous.id, "Another deploy became live");
    }
    await io.wait(5000);
  }
  ensure(confirmed, "Publication not confirmed. Inspect site before retrying");
  const result = await io.smoke(sha);
  ensure(checkSite(await io.site()).id === id, "Live deploy changed during smoke");
  io.log("Verified production SHA: " + sha);
  io.log(result.degraded ? "Core smoke passed. Catalog degraded. Investigate before rollback." :
    "Known good deploy: " + id + " (smoke passed)");
  return result.degraded ? "degraded" : "verified";
}

async function main() {
  const env = process.env;
  const log = line => {
    console.log(line);
    if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, line + "\n\n");
  };
  async function get(url, token) {
    const r = await fetch(url, {
      headers: { Authorization: "Bearer " + token, "Cache-Control": "no-cache" },
      signal: AbortSignal.timeout(15000), redirect: "error"
    });
    ensure(r.ok, "Release API returned HTTP " + r.status);
    return r.json();
  }
  const io = {
    log,
    wait: sleep,
    checkout: () => execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim(),
    verify: (sha, digest) => verify(process.cwd(), sha, digest),
    site: () => get(api + "/sites/" + siteId, env.NETLIFY_AUTH_TOKEN),
    head: async () => (await get("https://api.github.com/repos/" + repo + "/git/ref/heads/main", env.GH_TOKEN)).object.sha,
    version: async () => {
      const r = await fetch(SITE + "/version.json?release=" + Date.now(), {
        signal: AbortSignal.timeout(15000), redirect: "error", cache: "no-store"
      });
      if (r.status === 404) return null; // Last release before version.json.
      ensure(r.ok, "Cannot check live version");
      return requireSha((await r.json()).sha);
    },
    upload: sha => {
      try {
        const args = [".github/netlify/node_modules/netlify-cli/bin/run.js", "deploy", "--no-build",
          "--prod-if-unlocked", "--site", siteId, "--dir", "public", "--functions", "netlify/functions",
          "--message", "Luna " + sha + " run " + env.GITHUB_RUN_ID, "--json"];
        const output = execFileSync(process.execPath, args, {
          encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 300000,
          env: { ...env, GH_TOKEN: "", NETLIFY_CLI_TELEMETRY_DISABLED: "1" }
        });
        return JSON.parse(output);
      } catch {
        throw new Error("CLI upload not confirmed. Inspect Netlify before rerunning");
      }
    },
    smoke: sha => smoke(sha, fetch, sleep, log)
  };
  log("## Luna production · run " + env.GITHUB_RUN_ID + " · " + requireSha(env.GITHUB_SHA));
  try {
    const outcome = await release(env, io);
    if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, "release_state=" + outcome + "\n");
    if (outcome === "superseded") log("No release for this run.");
  } catch (error) {
    // Never echo CLI stderr, response bodies, auth headers or malformed JSON.
    const safe = error.constructor === Error && !error.code && /^[a-zA-Z0-9_ :/.?-]+$/.test(error.message);
    log("Release failed. " + (safe ? error.message : "Inspect the current release and network status."));
    log("Rollback guide: docs/CD_RUNBOOK.md");
    process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
