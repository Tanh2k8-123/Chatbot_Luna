"""Build the actual Netlify archives offline and verify their data files."""

import json
import subprocess
import tempfile
import tomllib
from pathlib import Path
from zipfile import ZipFile

ROOT = Path(__file__).resolve().parents[1]
EXPECTED = {
    "chat", "contact-config", "events", "feedback", "health-live", "health-ready",
    "sessions", "sessions-current",
}
BUNDLE = """
import { zipFunctions } from "@netlify/zip-it-and-ship-it";
import { readFileSync } from "node:fs";
const { source, destination, config } = JSON.parse(readFileSync(0, "utf8"));
await zipFunctions(source, destination, {
  basePath: process.cwd(), repositoryRoot: process.cwd(), parallelLimit: 2,
  archiveFormat: "zip", config: { "*": { ...config, includedFilesBasePath: process.cwd() } }
});
"""


def check_bundles():
    settings = tomllib.loads((ROOT / "netlify.toml").read_text(encoding="utf-8"))
    functions = settings["functions"]
    required = {"backend/data/freshness.json", "data/approved/knowledge.json"}
    required.update(path.relative_to(ROOT).as_posix() for path in (ROOT / "data/approved").glob("*.json"))
    with tempfile.TemporaryDirectory(prefix="luna-pack-") as out:
        options = {
            "source": settings["build"]["functions"],
            "destination": out,
            "config": {
                "nodeBundler": functions["node_bundler"],
                "includedFiles": functions["included_files"],
            },
        }
        subprocess.run(
            ["node", "--input-type=module", "-e", BUNDLE],
            cwd=ROOT, input=json.dumps(options).encode("utf-8"), check=True,
        )
        actual = {file.stem for file in Path(out).glob("*.zip")}
        if actual != EXPECTED:
            raise ValueError(f"Unexpected function set: {actual ^ EXPECTED}")
        for name in sorted(actual):
            with ZipFile(Path(out) / f"{name}.zip") as archive:
                names = set(archive.namelist())
                if not required <= names:
                    raise ValueError(f"{name} missing {required - names}")
                if any(Path(p).name.startswith(".env") or p.startswith("backend/data/review/") for p in names):
                    raise ValueError(f"{name} includes a private configuration or review file")
                for path in required:
                    if archive.read(path) != (ROOT / path).read_bytes():
                        raise ValueError(f"{name} contains stale data for {path}")
        print(f"Verified {len(actual)} Netlify bundles with {len(required)} data files each.")


if __name__ == "__main__":
    check_bundles()
