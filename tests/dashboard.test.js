const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");

require("../rule-compiler.js");
const { normalizeState } = globalThis.HeaderRuleCompiler;
const source = fs.readFileSync(require.resolve("../dashboard.js"), "utf8");
const exportSource = source.slice(
  source.indexOf("function exportConfiguration("),
  source.indexOf("\nfunction undo(")
);
const globalStateSource = source.slice(
  source.indexOf("function renderGlobalState("),
  source.indexOf("\nfunction renderFilterDraft(")
);

function stateControl() {
  return {
    classes: new Set(),
    attributes: {},
    disabled: false,
    classList: {
      toggle(name, enabled) {
        if (enabled) this.owner.classes.add(name);
        else this.owner.classes.delete(name);
      }
    },
    setAttribute(name, value) { this.attributes[name] = value; }
  };
}

function renderStatus(state) {
  const topbar = stateControl();
  topbar.classList.owner = topbar;
  const globalToggleButton = stateControl();
  const visibilityButton = stateControl();
  const context = vm.createContext({
    state,
    compile: globalThis.HeaderRuleCompiler.compile,
    getRuleActivity: globalThis.HeaderRuleCompiler.getRuleActivity,
    elements: { topbar, globalToggleButton },
    document: { querySelector: () => visibilityButton }
  });
  vm.runInContext(globalStateSource, context);
  context.renderGlobalState();
  return { topbar, globalToggleButton, visibilityButton };
}

test("unchecked rows show the extension as off even when the global switch is enabled", () => {
  const state = normalizeState({
    globallyEnabled: true, activeProfileId: "p",
    profiles: [{
      id: "p", headers: [
        { name: "x-tt-env", value: "ppe", enabled: false },
        { name: "x-tt-env", value: "qa", enabled: false }
      ]
    }]
  });
  const { topbar, globalToggleButton } = renderStatus(state);
  assert.equal(topbar.classes.has("is-paused"), true);
  assert.match(globalToggleButton.title, /关闭|未勾选/);
  assert.equal(globalToggleButton.disabled, true);
  assert.equal(state.globallyEnabled, true, "empty rules must not discard the user's global preference");

  state.profiles[0].headers[0].enabled = true;
  const reenabled = renderStatus(state);
  assert.equal(reenabled.topbar.classes.has("is-paused"), false);
  assert.equal(reenabled.globalToggleButton.disabled, false);
  assert.equal(reenabled.globalToggleButton.title, "暂停全部修改");
});

test("other active profiles and response rows keep the effective state enabled", () => {
  const state = normalizeState({
    globallyEnabled: true, activeProfileId: "empty",
    profiles: [
      { id: "empty", headers: [{ name: "x-off", value: "1", enabled: false }] },
      {
        id: "always", alwaysOn: true,
        headers: [{ name: "x-response", value: "1", target: "response", enabled: true }]
      }
    ]
  });
  const { topbar, globalToggleButton } = renderStatus(state);
  assert.equal(topbar.classes.has("is-paused"), false);
  assert.equal(globalToggleButton.disabled, false);
});

test("invalid rows do not show as on and a manual pause remains in force", () => {
  const invalid = normalizeState({
    globallyEnabled: true,
    profiles: [{ headers: [{ name: "bad name", value: "1", enabled: true }] }]
  });
  assert.equal(renderStatus(invalid).topbar.classes.has("is-paused"), true);
  const paused = normalizeState({
    globallyEnabled: false,
    profiles: [{ headers: [{ name: "x-valid", value: "1", enabled: true }] }]
  });
  const { globalToggleButton, topbar } = renderStatus(paused);
  assert.equal(topbar.classes.has("is-paused"), true);
  assert.equal(globalToggleButton.disabled, false);
  assert.equal(globalToggleButton.title, "恢复全部修改");
});

test("redacted exports hide values on all targets, operations and disabled rows without changing state", async () => {
  const state = normalizeState({
    profiles: [{
      id: "p",
      headers: [
        { id: "set", name: "x-set", value: "set-value", operation: "set" },
        { id: "append", name: "accept", value: "append-value", operation: "append" },
        { id: "remove", name: "authorization", value: "old-token", operation: "remove" },
        { id: "response", name: "x-response", value: "response-value", target: "response" },
        { id: "off", name: "x-disabled", value: "disabled-value", enabled: false, comment: "private-note" },
        { id: "empty", name: "x-empty", value: "" }
      ]
    }]
  });
  const before = structuredClone(state);
  let blob;
  let filename;
  const context = vm.createContext({
    state, clone: structuredClone, Blob, showToast() {},
    URL: {
      createObjectURL(value) { blob = value; return "blob:test"; },
      revokeObjectURL() {}
    },
    document: {
      createElement() { return { click() { filename = this.download; } }; }
    }
  });
  vm.runInContext(exportSource, context);
  context.exportConfiguration({ redact: true });
  const exported = JSON.parse(await blob.text());

  assert.equal(filename, "header-profiles-redacted.json");
  assert.equal(exported.redacted, true);
  assert.deepEqual(exported.profiles[0].headers.map((header) => header.value),
    ["***", "***", "***", "***", "***", ""]);
  assert.equal(exported.profiles[0].headers[4].comment, "***");
  assert.deepEqual(state, before, "export must not change the live configuration");

  context.exportConfiguration();
  const full = JSON.parse(await blob.text());
  assert.equal(filename, "header-profiles.json");
  assert.deepEqual(full, before, "normal export must retain the values");
});
