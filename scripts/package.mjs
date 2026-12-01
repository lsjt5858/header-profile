import { execFileSync } from "node:child_process";
import { mkdirSync, readdirSync, rmSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.dirname(fileURLToPath(new URL("../package.json", import.meta.url)));
const manifest = JSON.parse(execFileSync(process.execPath, ["-p", "JSON.stringify(require('./manifest.json'))"], {
  cwd: root,
  encoding: "utf8"
}));

const runtimeFiles = [
  "manifest.json",
  "background.js",
  "rule-compiler.js",
  "floating-tools.js",
  "dashboard.html",
  "dashboard.js",
  "styles.css",
  "popup.html",
  "popup.css",
  "popup.js",
  "icons"
];

const distDir = path.join(root, "dist");
const target = path.join(distDir, `header-profiles-${manifest.version}.zip`);

mkdirSync(distDir, { recursive: true });
rmSync(target, { force: true });

try {
  execFileSync("zip", ["-r", "-X", "-q", target, ...runtimeFiles], { cwd: root, stdio: "inherit" });
} catch (error) {
  console.error("Packaging failed. The `zip` command is required (macOS/Linux ship it).");
  console.error(error.message);
  process.exit(1);
}

const { size } = statSync(target);
console.log(`packaged ${path.relative(root, target)} · ${(size / 1024).toFixed(1)} KiB`);
console.log(`files: ${readdirSync(path.join(root, "icons")).length} icon asset(s) + ${runtimeFiles.length - 1} runtime file(s)`);
