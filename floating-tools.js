(function initializeFloatingTools() {
  const STORAGE_KEY = "headerProfilesState";
  const HOST_ID = "header-profiles-floating-tool";
  let currentState;

  function activeProfile() {
    return currentState?.profiles?.find((profile) => profile.id === currentState.activeProfileId)
      || currentState?.profiles?.[0];
  }

  function removeTool() {
    document.getElementById(HOST_ID)?.remove();
  }

  function renderTool() {
    if (!currentState?.settings?.floatingTools) {
      removeTool();
      return;
    }

    let host = document.getElementById(HOST_ID);
    if (!host) {
      host = document.createElement("div");
      host.id = HOST_ID;
      host.style.setProperty("all", "initial", "important");
      host.style.setProperty("position", "fixed", "important");
      host.style.setProperty("right", "18px", "important");
      host.style.setProperty("bottom", "82px", "important");
      host.style.setProperty("z-index", "2147483647", "important");
      const shadow = host.attachShadow({ mode: "open" });
      shadow.innerHTML = `
        <style>
          button { position: relative; display:grid; place-items:center; width:46px; height:46px; padding:0; border:3px solid #fff; border-radius:50%; background:#1478d4; color:#fff; box-shadow:0 5px 18px #0008; font:700 17px -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif; cursor:pointer; }
          button:hover { transform:scale(1.06); }
          button.off { background:#666b74; }
          i { position:absolute; right:-3px; bottom:-3px; width:12px; height:12px; border:2px solid white; border-radius:50%; background:#18a24b; }
          button.off i { background:#ef2632; }
        </style>
        <button type="button" title="Click: pause/resume headers · Right-click: open settings"><span>H</span><i></i></button>`;
      shadow.querySelector("button").addEventListener("click", async () => {
        const response = await chrome.runtime.sendMessage({ type: "TOGGLE_GLOBAL" });
        if (response?.state) {
          currentState = response.state;
          updateButton();
        }
      });
      shadow.querySelector("button").addEventListener("contextmenu", (event) => {
        event.preventDefault();
        void chrome.runtime.sendMessage({ type: "OPEN_DASHBOARD" });
      });
      document.documentElement.append(host);
    }

    updateButton();
  }

  function updateButton() {
    const host = document.getElementById(HOST_ID);
    const button = host?.shadowRoot?.querySelector("button");
    if (!button) return;
    const profile = activeProfile();
    const index = Math.max(0, currentState.profiles.findIndex((item) => item.id === profile?.id));
    button.querySelector("span").textContent = String(index + 1);
    button.classList.toggle("off", !currentState.globallyEnabled);
    button.title = `${profile?.name || "Header Profiles"} · ${currentState.globallyEnabled ? "ON" : "OFF"}\nClick: pause/resume · Right-click: open settings`;
  }

  chrome.storage.local.get(STORAGE_KEY).then((result) => {
    currentState = result[STORAGE_KEY];
    renderTool();
  });

  chrome.storage.onChanged.addListener((changes, areaName) => {
    if (areaName !== "local" || !changes[STORAGE_KEY]) return;
    currentState = changes[STORAGE_KEY].newValue;
    renderTool();
  });
})();
