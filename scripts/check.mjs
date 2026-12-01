import { readFileSync, readdirSync, existsSync, statSync } from "node:fs";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.dirname(fileURLToPath(new URL("../package.json", import.meta.url)));
const failures = [];
const notes = [];

function fail(message) {
  failures.push(message);
}

function check(condition, message) {
  if (!condition) fail(message);
}

function readJson(relative) {
  try {
    return JSON.parse(readFileSync(path.join(root, relative), "utf8"));
  } catch (error) {
    fail(`${relative} is not valid JSON: ${error.message}`);
    return null;
  }
}

const manifest = readJson("manifest.json");
const pkg = readJson("package.json");

if (manifest && pkg) {
  check(manifest.manifest_version === 3, "manifest_version must be 3");
  check(typeof manifest.name === "string" && manifest.name.length > 0, "manifest.name is required");
  check(typeof manifest.version === "string" && /^\d+\.\d+\.\d+$/.test(manifest.version), "manifest.version must be x.y.z");
  check(
    manifest.version === pkg.version,
    `manifest.version (${manifest.version}) must match package.json version (${pkg.version})`
  );

  const permissions = manifest.permissions || [];
  for (const permission of ["declarativeNetRequest", "storage"]) {
    check(permissions.includes(permission), `manifest.permissions must include "${permission}"`);
  }

  const referenced = [];
  if (manifest.background?.service_worker) referenced.push(manifest.background.service_worker);
  if (manifest.action?.default_popup) referenced.push(manifest.action.default_popup);
  for (const script of manifest.content_scripts || []) {
    for (const js of script.js || []) referenced.push(js);
    for (const css of script.css || []) referenced.push(css);
  }
  for (const size of Object.values(manifest.icons || {})) referenced.push(size);
  for (const size of Object.values(manifest.action?.default_icon || {})) referenced.push(size);
  if (manifest.options_page) referenced.push(manifest.options_page);

  for (const relative of referenced) {
    check(existsSync(path.join(root, relative)), `manifest references a missing file: ${relative}`);
  }
}

// 1. JavaScript syntax (the extension has no build step).
const jsFiles = readdirSync(root).filter((file) => file.endsWith(".js"));
for (const file of jsFiles) {
  const result = spawnSync(process.execPath, ["--check", path.join(root, file)], { encoding: "utf8" });
  check(result.status === 0, `${file} has a syntax error: ${(result.stderr || "").trim()}`);
}

for (const file of readdirSync(path.join(root, "scripts"))) {
  if (!file.endsWith(".mjs")) continue;
  const result = spawnSync(process.execPath, ["--check", path.join(root, "scripts", file)], { encoding: "utf8" });
  check(result.status === 0, `scripts/${file} has a syntax error: ${(result.stderr || "").trim()}`);
}

// 2. Every local asset referenced from HTML exists.
for (const html of ["dashboard.html", "popup.html"]) {
  const source = readFileSync(path.join(root, html), "utf8");
  const references = [...source.matchAll(/(?:src|href)="([^"]+)"/g)]
    .map((match) => match[1])
    .filter((value) => !/^(https?:|data:|#|mailto:)/.test(value));

  for (const value of references) {
    const file = value.split(/[?#]/)[0];
    check(existsSync(path.join(root, file)), `${html} references a missing file: ${value}`);
  }
}

// 3. Stylesheet braces must balance; a stray brace silently kills later rules.
const css = readFileSync(path.join(root, "styles.css"), "utf8");
const open = (css.match(/\{/g) || []).length;
const close = (css.match(/\}/g) || []).length;
check(open === close, `styles.css has unbalanced braces (${open} open vs ${close} close)`);

// 4. Tests must exist and the shared compiler must be loadable.
const tests = readdirSync(path.join(root, "tests")).filter((file) => file.endsWith(".test.js"));
check(tests.length > 0, "tests/ must contain at least one *.test.js file");

const compiler = spawnSync(
  process.execPath,
  [
    "-e",
    "require('./rule-compiler.js'); const c = globalThis.HeaderRuleCompiler; " +
      "if (!c || typeof c.compile !== 'function') process.exit(1); " +
      "const out = c.compile(c.normalizeState(c.DEFAULT_STATE)); " +
      "if (!Array.isArray(out.rules) || !Array.isArray(out.warnings)) process.exit(2);"
  ],
  { cwd: root, encoding: "utf8" }
);
check(compiler.status === 0, `rule-compiler.js failed a load/compile smoke check: ${(compiler.stderr || "").trim()}`);

// 5. Packaging inputs must be present.
for (const file of ["README.md", "FIXLOG.md", "icons/icon-128.png"]) {
  check(existsSync(path.join(root, file)), `missing required project file: ${file}`);
}

if (existsSync(path.join(root, "dist"))) {
  const dist = statSync(path.join(root, "dist"));
  if (!dist.isDirectory()) fail("dist exists but is not a directory");
  else notes.push("dist/ exists (build output, ignored by git)");
}

if (failures.length > 0) {
  console.error(`check failed with ${failures.length} problem(s):`);
  for (const message of failures) console.error(`  ✗ ${message}`);
  process.exit(1);
}

console.log(`check passed · ${jsFiles.length} scripts · ${tests.length} test file(s) · manifest ${manifest?.version}`);
for (const note of notes) console.log(`  · ${note}`);
