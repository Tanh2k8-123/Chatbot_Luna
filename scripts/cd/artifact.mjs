import { createHash } from "node:crypto";
import { appendFileSync, lstatSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { pathToFileURL } from "node:url";

const allowed = [
  "index.html", "site-b.css", "site-b.js", "version.json",
  "widget/luna-client.mjs", "widget/luna-widget.css", "widget/luna-widget.js"
];
const hash = bytes => createHash("sha256").update(bytes).digest("hex");

export function requireSha(sha) {
  if (!/^[a-f0-9]{40}$/.test(sha)) throw new Error("Invalid source revision");
  return sha;
}

function manifest(root, sha) {
  const dir = join(root, "public");
  const files = {};
  function visit(prefix = "") {
    const folder = join(dir, prefix);
    if (!lstatSync(folder).isDirectory()) throw new Error("Invalid public directory");
    for (const item of readdirSync(folder, { withFileTypes: true })) {
      const name = prefix + item.name;
      if (item.isDirectory() && name === "widget") {
        visit("widget/");
      } else {
        if (!item.isFile() || !allowed.includes(name)) throw new Error("Unexpected public asset");
        files[name] = hash(readFileSync(join(dir, name)));
      }
    }
  }
  visit();
  if (Object.keys(files).length !== allowed.length) throw new Error("Incomplete public bundle");
  if (JSON.parse(readFileSync(join(dir, "version.json"), "utf8")).sha !== sha) {
    throw new Error("Wrong artifact revision");
  }
  return { sha: requireSha(sha), files };
}

export function seal(root, sha) {
  writeFileSync(join(root, "public/version.json"), JSON.stringify({ sha: requireSha(sha) }) + "\n", { flag: "wx" });
  const bytes = JSON.stringify(manifest(root, sha), null, 2) + "\n";
  writeFileSync(join(root, "release-manifest.json"), bytes);
  return hash(bytes);
}

export function verify(root, sha, digest) {
  const bytes = readFileSync(join(root, "release-manifest.json"));
  if (hash(bytes) !== digest || !isDeepStrictEqual(JSON.parse(bytes), manifest(root, sha))) {
    throw new Error("Release checksum mismatch");
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const digest = seal(process.cwd(), process.env.GITHUB_SHA);
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, "digest=" + digest + "\n");
}
