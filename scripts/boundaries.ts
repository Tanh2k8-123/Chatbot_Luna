import path from "node:path";
import ts from "typescript";

const dependencies: Record<string, string[]> = {
  chat: ["conversation", "catalog", "knowledge", "contact"],
  interactions: ["conversation"],
  conversation: [],
  catalog: [],
  knowledge: [],
  contact: []
};

// SQL literals are an extra check on top of import rules, not a SQL parser.
const tableOwners: Record<string, string> = {
  conversations: "modules/conversation",
  turns: "modules/conversation",
  knowledge_gaps_daily: "modules/conversation",
  feedback: "modules/interactions",
  events: "modules/interactions",
  catalog_snapshots: "modules/catalog",
  usage_daily: "platform/llm",
  llm_quota_leases: "platform/llm",
  rate_limit_windows: "platform/rate-limit"
};

function violation(from: string, to: string): string | undefined {
  const [, layer, owner] = from.split("/");
  const [, targetLayer, target] = to.split("/");
  if (!to.startsWith("src/")) return from.startsWith("src/") ? "outside src" : undefined;
  if (from.startsWith("tests/")) return;
  const sourceModule = layer === "modules" && from.startsWith("src/");
  if (layer === "contracts" && targetLayer !== "contracts") return "contracts must be independent";
  if (layer === "platform" && !["platform", "contracts"].includes(targetLayer!))
    return "platform imports application";
  if (sourceModule && targetLayer === "server") return "module imports server";
  if (targetLayer === "modules") {
    if (sourceModule && owner === target) return;
    if (to !== "src/modules/" + target + "/index.ts") return "private module import";
    if (sourceModule && !dependencies[owner!]?.includes(target!)) return "forbidden module dependency";
  }
  if (targetLayer === "platform") {
    if (layer === "platform" && owner === target) return;
    if (to !== "src/platform/" + target + "/index.ts") return "private platform import";
    if (
      target === "db" &&
      ![
        "src/server/runtime.ts",
        "scripts/migrate.ts",
        "scripts/run-evals.ts",
        "scripts/sync-catalog.ts",
        "scripts/benchmark-m1-m2.ts"
      ].includes(from) &&
      !/^src\/(?:modules\/(?:catalog|conversation|interactions)|platform\/(?:llm|rate-limit))\/(?:index|repository)\.ts$/.test(
        from
      )
    ) {
      return "database access";
    }
    if (target === "llm" && !from.startsWith("src/modules/chat/") && from !== "src/server/runtime.ts") {
      return "LLM access";
    }
  }
}

export function checkBoundaries(root: string, files: string[]): string[] {
  const issues: string[] = [];
  const graph = new Map<string, Set<string>>();
  const relative = (file: string) => path.relative(root, file).split(path.sep).join("/");
  const options: ts.CompilerOptions = {
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    module: ts.ModuleKind.ESNext
  };
  const cache = ts.createModuleResolutionCache(root, (name) => name, options);
  for (const file of files) {
    const from = relative(file);
    if (from.startsWith("src/")) {
      const [, layer, owner] = from.split("/");
      if (
        !["server", "contracts", "platform", "modules"].includes(layer!) ||
        (layer === "modules" && !Object.hasOwn(dependencies, owner!))
      )
        issues.push("Unknown owner: " + from);
    }
    const edges = new Set<string>();
    graph.set(from, edges);
    function inspect(specifier: ts.Node) {
      if (!ts.isStringLiteralLike(specifier)) {
        if (from.startsWith("src/")) issues.push(from + ": nonliteral module path");
        return;
      }
      const name = specifier.text;
      if (
        ["pg", "@electric-sql/pglite"].includes(name) &&
        !from.startsWith("src/platform/db/") &&
        !from.startsWith("tests/")
      ) {
        issues.push(from + ": direct database driver");
      }
      if (!name.startsWith(".")) return;
      const resolved = ts.resolveModuleName(name, file, options, ts.sys, cache).resolvedModule;
      if (!resolved) {
        issues.push(from + ": unresolved " + name);
        return;
      }
      const to = relative(resolved.resolvedFileName);
      const problem = violation(from, to);
      if (problem) issues.push(from + " -> " + to + ": " + problem);
      edges.add(to);
    }
    function walk(node: ts.Node) {
      if (from.startsWith("src/") && (ts.isStringLiteralLike(node) || ts.isTemplateHead(node))) {
        const tables =
          /\b(?:from|join|insert\s+into|update|delete\s+from)\s+(?:public\.)?"?([a-z_]+)"?/gi;
        for (const match of node.text.matchAll(tables)) {
          const table = match[1]!.toLowerCase();
          if (
            Object.hasOwn(tableOwners, table) &&
            from !== "src/" + tableOwners[table] + "/repository.ts"
          ) {
            issues.push(from + ": foreign table " + table);
          }
        }
      }
      if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
        if (node.moduleSpecifier) inspect(node.moduleSpecifier);
      } else if (
        ts.isCallExpression(node) &&
        (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
          (ts.isIdentifier(node.expression) && node.expression.text === "require")) &&
        node.arguments[0]
      ) {
        inspect(node.arguments[0]);
      } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) {
        inspect(node.argument.literal);
      } else if (
        ts.isImportEqualsDeclaration(node) &&
        ts.isExternalModuleReference(node.moduleReference)
      ) {
        inspect(node.moduleReference.expression);
      }
      ts.forEachChild(node, walk);
    }
    walk(ts.createSourceFile(file, ts.sys.readFile(file)!, ts.ScriptTarget.Latest));
  }
  const done = new Set<string>();
  const active = new Set<string>();
  function visit(file: string) {
    if (done.has(file)) return;
    if (active.has(file)) {
      issues.push("Cycle: " + [...active, file].join(" -> "));
      return;
    }
    active.add(file);
    for (const next of graph.get(file) ?? []) visit(next);
    active.delete(file);
    done.add(file);
  }
  for (const file of graph.keys()) visit(file);
  return issues;
}
