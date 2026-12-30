import { pathToFileURL } from "node:url";
import { appendFileSync } from "node:fs";
import { createLokiSink } from "../src/platform/observability/index.js";

export async function notify(env = process.env, send = fetch) {
  if (
    env.GITHUB_EVENT_NAME !== "push" ||
    env.GITHUB_REF !== "refs/heads/main" ||
    env.GITHUB_REPOSITORY !== "Tanh2k8-123/Chatbot_Luna"
  )
    return;
  const sink = createLokiSink(env, send);
  const sha = env.GITHUB_SHA ?? "";
  const run = env.GITHUB_RUN_ID ?? "";
  if (!sink || !/^[a-f0-9]{40}$/.test(sha) || !/^\d+$/.test(run)) throw new Error();
  const checks = [env.OFFLINE_RESULT, env.E2E_RESULT];
  const passed = checks.every((v) => v === "success");
  const deploy = env.DEPLOY_RESULT;
  const state = env.RELEASE_STATE ?? "";
  const outcome =
    !passed || deploy === "failure" || deploy === "cancelled"
      ? "failed"
      : deploy === "skipped"
        ? "skipped"
        : deploy === "success" && ["verified", "degraded", "superseded"].includes(state)
          ? state
          : "failed";
  await sink("ci", [{ event: "release", fields: { sha, run, passed, outcome } }]);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  notify().catch(() => {
    const message = "Release telemetry unavailable. Check monitoring credentials and Loki status.";
    console.warn("::warning::" + message);
    if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, message + "\n");
  });
