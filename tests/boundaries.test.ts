import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { checkBoundaries } from "../scripts/boundaries.js";

it("checks public entrypoints, re-exports, type imports, dynamic imports, SQL and cycles", () => {
  const root = mkdtempSync(path.join(tmpdir(), "luna-imports-"));
  try {
    const files = Object.entries({
      "modules/catalog/index.ts": 'export * from "./service.js";',
      "modules/catalog/service.ts": 'import type { X } from "../chat/index.js";',
      "modules/chat/index.ts": 'import "../catalog/index.js"; export * from "../catalog/service.js";',
      "modules/contact/index.ts": 'void import("../catalog/service.js");',
      "modules/knowledge/index.ts": 'type Bad = import("../../platform/db/index.js").Database;',
      "modules/interactions/repository.ts": 'const sql = "SELECT * FROM turns";',
      "platform/db/index.ts": "export interface Database {}"
    }).map(([name, content]) => {
      const file = path.join(root, "src", name);
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, content);
      return file;
    });
    const issues = checkBoundaries(root, files);
    expect(issues.filter((issue) => issue.includes("private module import"))).toHaveLength(2);
    expect(issues.join("\n")).toContain("forbidden module dependency");
    expect(issues.join("\n")).toContain("database access");
    expect(issues.join("\n")).toContain("foreign table turns");
    expect(issues.join("\n")).toContain("Cycle:");
    expect(issues.some((issue) => issue.includes("unresolved"))).toBe(false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
