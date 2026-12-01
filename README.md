# Header Profiles

A Manifest V3 Chrome extension for switchable request-header profiles. Everything is local: no remote code, no analytics, no page content is read.

> UI language: 中文（zh-CN）. This document stays in English so field names match the code and Chrome's API.

## Install (unpacked)

1. Open `chrome://extensions`.
2. Turn on **Developer mode** (top-right).
3. Click **Load unpacked** and select this repository folder.
4. Pin **Header Profiles** and click its icon.

Requires Chrome 102+ (uses `chrome.storage.session` for rule status).

## First run is safe by default

A fresh install ships **paused**: no request is modified and no header leaves the browser until you enable the extension.
The demo profile (`x-tt-env`) is pre-scoped to `||bytehouse` instead of `<all_urls>`.

- The dashboard shows an amber banner: **“All header rules are paused.”** → `Enable`.
- The toolbar badge shows `OFF` while paused, `ON` with the active rule count, and `!` when Chrome rejected a rule.

## Use

- Edit a header name/value; every change is written to storage immediately (no autosave timer to lose).
- Check/uncheck a row to include or exclude it.
- When no valid request or response rows are enabled in any active, always-on or auto-activated profile, the toolbar and floating button show off and Chrome has no rules to apply. Rechecking a valid row restores the enabled state unless you manually paused all rules. If another profile still contributes rules, the dashboard explains why the extension remains on.
- **Filter** limits the active profile to Chrome URL filters such as `||example.com`; filters are OR-ed.
- Numbered circles on the left switch profiles. Right-click a profile for always-on/clone/delete/move.
- The profile menu opens in its own space on the left. The popup widens from 600px to 800px while it is open, keeping the editor visible at its original width.
- A header row's kebab menu offers expand, duplicate, clear, comment, move, append, **remove**, and **“Keep only this value”**.
- **Remove instead of override** deletes a header Chrome (or the site) would send; the value field is ignored for those rows.
- **Test my headers** asks for a URL and shows exactly which headers would be sent (with the matching rules), plus every configuration issue.
- **Reload page** (overflow menu) refreshes the tab you opened the popup from, so changes apply without hunting for the tab.
- After changing rules, refresh the destination tab so requests pick up the new headers.

### Same-name rows

Chrome can only send one value per header name (`append` is limited to an allowlist such as `accept-language`). If two enabled rows share a name, the later one wins — the earlier row is underlined amber with a tooltip explaining it is shadowed, and “Keep only this value” disables the others.

### Auto-activate by URL

Right-click a profile → **Auto-activate on URL filters**. That profile then only applies to requests matching its URL filters, while the active profile keeps working everywhere else. Typical ppe/qa setup:

- Profile **ppe**: `x-tt-env: ppe_bytehouse`, URL filter `||ppe.bytehouse`, auto-activate on.
- Profile **qa**: `x-tt-env: qa_bytehouse`, URL filter `||qa.bytehouse`, auto-activate on.

Priority order is: active profile → auto-activated profiles (list order) → always-on profiles. An auto profile **without any URL filter is ignored and flagged** instead of silently applying everywhere, and “Always stay on” / “Auto-activate” are mutually exclusive.

### Request scope

**Scope** (next to Filter) narrows a profile beyond URL filters:

- **Excluded domains** — requests to those hosts (and their sub-domains) are never touched.
- **Request methods** — only the ticked methods are modified; empty means every method.
- **Resource types** — only the ticked types are modified; empty means every type.

These map directly to Chrome's `excludedRequestDomains`, `requestMethods` and `resourceTypes` condition fields, so they apply per request, not per page.

### This tab only

The **This tab only** toggle (available in the toolbar popup) restricts every rule to the tab the popup was opened from. Because Chrome only allows `condition.tabIds` on **session-scoped** rules, the whole set moves to `updateSessionRules` while the restriction is active and back to dynamic rules when it is cleared; the two rule sets are never live at the same time. The restriction lives in `chrome.storage.session` and is dropped automatically when that tab closes.

### Response headers and templates

A header row can target the **response** instead of the request (editor → 作用对象, or the row menu → 这是响应头); response rows are marked with a purple bar. Response headers support set/remove only — append is downgraded to set.

Values may contain templates that are resolved on every apply:

| Token | Result |
| --- | --- |
| `{{uuid}}` | fresh UUID |
| `{{timestamp}}` | epoch milliseconds |
| `{{date}}` | `YYYY-MM-DD` |
| `{{random}}` | random integer |

The stored value keeps the token, so the generated value changes on each rule update.

### Hiding values

菜单 → **隐藏请求头值** masks inline values and values in the test panel (inline values are revealed while the field has focus). The expanded editor currently displays plain text. **导出配置（值脱敏）** replaces every non-empty row value and comment with `***`, including disabled rows, response headers and values retained by remove operations. The live configuration is unchanged.

### Search and bulk actions

Every profile has a search box filtering by header name, value or comment. The menu also has 启用全部 / 停用全部 / 清空当前配置的请求头 (the last one asks for confirmation and backs up first).

### Stable numbers and renaming

Profile numbers are stored (`profile.number`) instead of being the list position, so sorting or deleting never renumbers the rail. Right-click a profile → 重命名配置 renames inactive profiles without switching to them.

### Shortcuts and the floating button

| Shortcut | Action |
| --- | --- |
| `Alt+Shift+P` | cycle to the next profile |
| `Alt+Shift+O` | pause / resume every rule |

The floating page button cycles profiles on click, pauses on Shift+click and opens the dashboard on right-click.

### Sync across devices

菜单 → **同步到其他设备** mirrors the configuration through `chrome.storage.sync`. Enabling sync compares the existing local content revision with the cloud before creating a revision for the switch; newer cloud content is loaded first. A device with sync disabled does not read or upload cloud configuration. Disabling sync cancels pending uploads; a write already dispatched to Chrome completes before the disable is saved.

Configuration saves, shortcut actions and cloud pulls share a serial writer in the service worker. Each editor save supplies the revision it last observed; a stale save loads the latest state and asks you to edit again instead of overwriting it. New local changes invalidate asynchronous sync reads. Sync still uses the latest revision rather than merging simultaneous edits on different devices.

Chrome limits a sync item to 8 KB. Uploads are capped at 7.5 KB including UTF-8 content and the storage key; oversized configurations are skipped with a service-worker console warning.

### Conflicts between profiles

When an always-on or auto-activated profile and the active profile set the same header, the higher-priority row wins and the losing row is flagged with a `cross-profile-conflict` warning in the banner.

### Bad rows never take everything down

Rows are validated before compilation. An invalid name, a protected header (`content-length`), or a value containing CR/LF is skipped and reported inline, while the rest of the configuration keeps working. If Chrome still rejects a batch, the service worker bisects it, keeps the valid rules and lists the rejected ones in the banner.

### Importing

**Import** (sidebar file icon or menu → Import profile) accepts:

- this extension's own export (JSON);
- a **ModHeader** export: profiles, header rows and `urlFilter` filters are mapped; ModHeader regex filters cannot be expressed as Chrome URL filters, so they are counted and skipped;
- a **curl** command: every `-H/--header` becomes a header row.

Imports always start paused, and the current configuration is backed up first.

### Backups

Deleting a profile, resetting, importing and restoring all write a snapshot first (`headerProfilesBackups`, last 5, in `chrome.storage.local`). Menu → **Restore last backup** rolls back; restoring backs up the current state too.

### Floating tools

Drawer → **Floating tools** adds a small page button: click to pause/resume, right-click to open the dashboard. The content script is injected on http(s) pages and does nothing until the setting is on.

## How it works

```
dashboard / popup ── GET_STATE / SAVE_STATE ──▶ service worker (serial configuration writer)
       ▲                                              │
       │ observes revisions                           ▼
       └──────────────────────────────────── chrome.storage.local
                                                      │ onChanged (debounced 120ms)
                                                      ▼
                         rule-compiler.compile() → declarativeNetRequest.updateDynamicRules()
                                                      │
                                                      └→ chrome.storage.session status → badge + banner
```

- `rule-compiler.js` is shared by the service worker, the dashboard and the unit tests; it owns the state shape, normalisation, validation and DNR compilation.
- Local edits bump `revision`; cloud pulls preserve the remote content revision to avoid sync echoes. Other surfaces adopt newer revisions and restore focus/caret.
- Rule updates are serialised and debounced; a failed batch is bisected so one bad rule cannot disable the rest.

## Limits

| Item | Limit |
| --- | --- |
| Profiles | 20 |
| Header rows per profile | 200 |
| URL filters per profile | 100 |
| Compiled rules | 900 (Chrome allows 5000; margin left for future features) |

Arrays are capped by `normalizeState`; imports and older payloads are upgraded to the current state version.

## Development

```bash
npm run check     # static checks: manifest/version sync, JS syntax, asset refs, CSS braces
npm test          # unit tests (node:test) for the shared compiler/normaliser
npm run smoke     # headless Chrome render check of dashboard.html (needs Chrome; CHROME_BIN to override)
npm run package   # dist/header-profiles-<version>.zip for the Web Store
```

No dependencies, no build step, no lockfile. `npm run check` runs in CI (`.github/workflows/ci.yml`).

## Troubleshooting

- **Header not applied** → refresh the tab; then check the banner/`Test my headers` for rejected rows.
- **Badge shows `!`** → Chrome rejected at least one rule; open the dashboard and click `Review`.
- **Nothing happens after clicking Enable** → some other profile has “Always stay on”, or the active profile has no enabled header rows.
- **Popup closed before a change landed** → changes are written synchronously on input; if you still see staleness, another window is newer (the banner shows a sync toast).

## Permissions

- `declarativeNetRequest` – modify request headers.
- `storage` – persist profiles and rule status locally.
- `<all_urls>` – lets rules apply to the hosts you configure; narrow it with URL filters.

No configuration data leaves the browser.
