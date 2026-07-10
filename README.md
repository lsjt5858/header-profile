# Header Profiles Chrome extension

A Manifest V3 Chrome extension for creating switchable request-header profiles. The interface mirrors the supplied ModHeader-style reference while keeping the implementation self-contained and free of remote dependencies.

## Install locally

1. Open `chrome://extensions` in Google Chrome.
2. Turn on **Developer mode** in the top-right corner.
3. Click **Load unpacked**.
4. Select this project folder: `/Users/bytedance/Documents/bytehouse_header`.
5. Pin **Header Profiles** to the toolbar and click its icon.

The toolbar icon opens a compact 600 × 500 popup matching the reference. Use the expand icon in its top bar to open the full-size configuration page. Chrome shows an `ON`, `OFF`, or `!` badge to indicate whether rules are active, inactive, or invalid.

## Use

- Edit a header name and value; changes save automatically.
- Check or uncheck a row to enable or disable it.
- Click **Filter** to limit a profile to URL filters such as `||example.com`.
- Use the numbered profile buttons on the left to switch the active configuration.
- Right-click a profile to keep it always on, clone/delete it, or move it up and down.
- Use a header row's three-dot menu to expand, duplicate, clear, comment, reorder, or append supported headers.
- Open the left drawer to search and sort profiles; use the top-right menu to test active rules and view shortcuts.
- Enable **Floating tools** to show an opt-in page button; click it to pause/resume headers and right-click it to open settings.
- Use the pause button in the top bar to temporarily disable every rule.
- Refresh the destination page after changing rules so its requests use the new headers.

The initial Profile 2 matches the reference image:

- `x-tt-env: ppe_bytehouse` (enabled)
- `x-tt-env: qa_bytehouse` (disabled)

## Permissions

- `declarativeNetRequest`: modifies request headers using Manifest V3 rules.
- `storage`: persists profiles locally.
- `<all_urls>` host access: lets enabled rules apply to requested hosts. Use URL filters to narrow the scope.

No page content is read and no configuration data leaves the browser.
