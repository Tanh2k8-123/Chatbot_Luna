import ts from "typescript";
import { checkBoundaries } from "./boundaries.js";

const root = process.cwd();
const files = ts.sys.readDirectory(root, [".ts"], undefined, [
  "src/**/*",
  "netlify/functions/**/*",
  "scripts/**/*"
]);
const issues = checkBoundaries(root, files);
if (issues.length) {
  console.error(issues.join("\n"));
  process.exitCode = 1;
} else {
  console.log("Module boundaries OK (" + files.length + " files)");
}
