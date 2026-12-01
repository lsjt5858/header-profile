import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.dirname(fileURLToPath(new URL("../package.json", import.meta.url)));
const TIMEOUT_MS = 25000;

function findChrome() {
  if (process.env.CHROME_BIN && existsSync(process.env.CHROME_BIN)) return process.env.CHROME_BIN;
  const candidates = [
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
    "/usr/bin/google-chrome",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser"
  ];
  return candidates.find((candidate) => existsSync(candidate)) || null;
}

const chrome = findChrome();
if (!chrome) {
  console.log("SKIP: no Chrome/Chromium binary found (set CHROME_BIN to enable the smoke test).");
  process.exit(0);
}

const profile = mkdtempSync(path.join(os.tmpdir(), "header-profiles-smoke-"));
const page = `file://${path.join(root, "dashboard.html")}`;

const child = spawn(chrome, [
  "--headless=new",
  "--no-sandbox",
  "--disable-gpu",
  "--disable-breakpad",
  "--disable-crash-reporter",
  "--disable-background-networking",
  "--disable-sync",
  "--disable-component-update",
  "--no-first-run",
  `--user-data-dir=${path.join(profile, "chrome")}`,
  "--virtual-time-budget=2500",
  "--enable-logging=stderr",
  "--log-level=0",
  "--dump-dom",
  page
], { stdio: ["ignore", "pipe", "pipe"] });

let stdout = "";
let stderr = "";
child.stdout.on("data", (chunk) => {
  stdout += chunk;
});
child.stderr.on("data", (chunk) => {
  stderr += chunk;
});

function shutdown() {
  if (!child.killed) child.kill("SIGTERM");
}

const timer = setTimeout(shutdown, TIMEOUT_MS);

child.on("close", () => {
  clearTimeout(timer);
  try {
    const dom = stdout;
    const problems = [];

    if (!dom) problems.push("dashboard.html produced no DOM (the page did not render)");
    const rows = (dom.match(/class="header-row/g) || []).length;
    if (rows === 0) problems.push("no header rows were rendered");
    if (!dom.includes('id="headersList"')) problems.push("headers list is missing from the DOM");
    if (!dom.includes('id="noticeText"')) problems.push("notice bar is missing from the DOM");
    if (/Uncaught|SyntaxError|ReferenceError|TypeError/i.test(stderr)) {
      problems.push("the page logged a JavaScript error");
    }

    if (problems.length > 0) {
      console.error("smoke test failed:");
      for (const problem of problems) console.error(`  ✗ ${problem}`);
      if (/Uncaught|SyntaxError|ReferenceError|TypeError/i.test(stderr)) {
        console.error(stderr.split("\n").filter((line) => /Uncaught|Error/.test(line)).slice(0, 5).join("\n"));
      }
      process.exitCode = 1;
      return;
    }

    console.log(`smoke passed · ${rows} rendered row marker(s) · ${chrome}`);
  } finally {
    rmSync(profile, { recursive: true, force: true });
  }
});
