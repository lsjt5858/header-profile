const dashboardFrame = document.querySelector("iframe");
const dashboardOrigin = location.protocol === "file:" ? "null" : location.origin;

window.addEventListener("message", (event) => {
  if (event.source !== dashboardFrame.contentWindow || event.origin !== dashboardOrigin) return;
  if (event.data?.type !== "profile-drawer" || typeof event.data.open !== "boolean") return;

  // Chrome anchors the popup's right edge, so the extra space opens to the left.
  document.documentElement.classList.toggle("drawer-open", event.data.open);
});
