let comfyScreen = null;
let comfyWebSocket = null;
let comfyReconnectTimer = null;
let comfyActive = false;
let previewEnabled = true;
let imageCount = 0;
let lastGeneratedImage = null;
let comfyPort = null;
let comfyProtected = false;
let comfyStatusFailures = 0;
const COMFY_STATUS_FAILURE_THRESHOLD = 3;
const COMFY_PREVIEW_PANEL_STORAGE_KEY = "controlpilot_comfy_preview_collapsed";
// ComfyPilot's web/comparison.js refuses a larger fragment; it reads the same three parameters.
const COMFY_HANDOFF_LIMIT = 1000000;

// A Gallery image opens like a Generate image.
const isImageHandoff = handoff => handoff.kind === 'generate' || handoff.kind === 'gallery';

function comfyHandoffFragment(handoff) {
  return String(new URLSearchParams({'controlpilot-workflow': JSON.stringify(handoff.workflow),
    'controlpilot-kind': isImageHandoff(handoff) ? 'generate' : 'comparison', 'controlpilot-token': handoff.token}));
}

function isComfyViewMounted() {
  return !!document.getElementById("comfy-iframe");
}

function isDesktopComfyLayout() {
  return window.matchMedia("(min-width: 1025px)").matches;
}

function isPreviewPanelCollapsed() {
  try {
    return localStorage.getItem(COMFY_PREVIEW_PANEL_STORAGE_KEY) === "1";
  } catch (e) {
    return false;
  }
}

function setPreviewPanelCollapsed(collapsed) {
  const shell = document.getElementById("comfy-shell");
  const toggle = document.getElementById("comfy-preview-toggle");
  const effectiveCollapsed = !!collapsed && isDesktopComfyLayout();
  if (shell) shell.classList.toggle("panel-collapsed", effectiveCollapsed);
  if (toggle) {
    const label = effectiveCollapsed ? "Expand preview panel" : "Collapse preview panel";
    toggle.setAttribute("aria-expanded", effectiveCollapsed ? "false" : "true");
    toggle.setAttribute("aria-label", label);
    toggle.title = label;
  }
}

function persistPreviewPanelCollapsed(collapsed) {
  try {
    localStorage.setItem(COMFY_PREVIEW_PANEL_STORAGE_KEY, collapsed ? "1" : "0");
  } catch (e) {}
}

function clearComfyTimers() {
  if (comfyReconnectTimer) {
    clearTimeout(comfyReconnectTimer);
    comfyReconnectTimer = null;
  }
}

window.stopComfyUI = function () {
  comfyScreen?.dispose();
  comfyActive = false;
  clearComfyTimers();
  comfyStatusFailures = 0;
  if (comfyWebSocket) {
    try {
      comfyWebSocket.onclose = null;
      comfyWebSocket.onerror = null;
      comfyWebSocket.close();
    } catch (e) {}
    comfyWebSocket = null;
  }
  const iframeEl = document.getElementById("comfy-iframe");
  if (iframeEl) {
    try {
      iframeEl.src = "about:blank";
    } catch (e) {}
  }
  window.removeEventListener("resize", handleComfyUILayoutChange);
};

window.initComfyUI = function (screen = window.createScreenLifecycle()) {
  comfyScreen = screen;
  const iframeEl = document.getElementById("comfy-iframe");
  if (!iframeEl) return;
  comfyActive = true;
  const handoff = window.pendingComfyWorkflow;
  const handoffEl = document.getElementById('comfy-workflow-status');
  if (handoff) {
    handoffEl.hidden = false;
    const message = document.getElementById('comfy-workflow-message');
    const name = isImageHandoff(handoff) ? 'image workflow' : 'comparison workflow';
    message.textContent = `Opening your prepared ${name}…`;
    // The download link stays as the fallback when ComfyUI cannot load the workflow by itself.
    const download = document.getElementById('comfy-workflow-download');
    if (handoff.download) download.href = handoff.download;
    else {
      download.href = URL.createObjectURL(new Blob([JSON.stringify(handoff.workflow, null, 2)], {type: 'application/json'}));
      screen.onCleanup(() => URL.revokeObjectURL(download.href));
    }
    download.download = isImageHandoff(handoff) ? 'controlpilot-image.json' : 'lora-comparison.json';
    let acknowledged = false;
    const receive = event => {
      if (event.source !== iframeEl.contentWindow || event.origin !== new URL(iframeEl.src).origin
          || event.data?.type !== 'controlpilot-workflow' || event.data.token !== handoff.token) return;
      acknowledged = true;
      message.textContent = event.data.error ? `Workflow could not open: ${event.data.error}. Download it and open it in ComfyUI.` : `The ${name} is loaded. Review it in ComfyUI before you run it.`;
      if (!event.data.error && window.pendingComfyWorkflow === handoff) window.pendingComfyWorkflow = null;
    };
    window.addEventListener('message', receive);
    screen.onCleanup(() => window.removeEventListener('message', receive));
    if (comfyHandoffFragment(handoff).length > COMFY_HANDOFF_LIMIT) {
      acknowledged = true;
      message.textContent = 'This workflow is too large to open automatically. Download it and open it in ComfyUI.';
      window.pendingComfyWorkflow = null;
    }
    screen.timeout(() => {
      if (!acknowledged) message.textContent = 'ComfyUI has not confirmed loading the workflow. Download it and open it manually, or restart ComfyUI to load the updated integration.';
    }, 45000);
  }
  const toggleBtn = document.getElementById("preview-toggle");
  const clearBtn = document.getElementById("clear-preview");
  const panelToggleBtn = document.getElementById("comfy-preview-toggle");
  if (toggleBtn) toggleBtn.onclick = togglePreview;
  if (clearBtn) clearBtn.onclick = clearPreview;
  if (panelToggleBtn) {
    panelToggleBtn.onclick = function () {
      const nextCollapsed = !document.getElementById("comfy-shell")?.classList.contains("panel-collapsed");
      persistPreviewPanelCollapsed(nextCollapsed);
      setPreviewPanelCollapsed(nextCollapsed);
    };
  }

  previewEnabled = true;
  imageCount = 0;
  lastGeneratedImage = null;
  comfyStatusFailures = 0;
  updateImageCount();
  setPreviewPanelCollapsed(isPreviewPanelCollapsed());
  window.removeEventListener("resize", handleComfyUILayoutChange);
  window.addEventListener("resize", handleComfyUILayoutChange);

  updateConnectionStatus("connecting", "Connecting to ComfyUI...");
  screen.poll(checkComfyUIStatus, 10000);
  connectWebSocket();

  clearComfyTimers();


  screen.timeout(loadLastGeneratedImage, 2000);
};

function handleComfyUILayoutChange() {
  setPreviewPanelCollapsed(isPreviewPanelCollapsed());
}

function updateImageCount() {
  const countEl = document.getElementById("image-count");
  if (countEl) countEl.textContent = String(imageCount);
}

async function checkComfyUIStatus() {
  const screen = comfyScreen;
  if (!screen?.active) return;
  try {
    const status = await screen.json("/api/comfy/status");

    const statusEl = document.getElementById("comfy-status");
    const portEl = document.getElementById("comfy-port");
    const iframeEl = document.getElementById("comfy-iframe");

    if (status.status === "running") {
      comfyStatusFailures = 0;
      comfyPort = status.port || null;
      comfyProtected = !!status.protected;
      if (statusEl) {
        statusEl.className = "status-indicator status-connected";
        statusEl.textContent = "Running";
      }
      if (portEl) portEl.textContent = comfyPort;
      if (iframeEl && (!iframeEl.src || iframeEl.src === "about:blank")) {
        let target = getComfyUIUrl(comfyPort);
        if (window.pendingComfyWorkflow) {
          target += '#' + comfyHandoffFragment(window.pendingComfyWorkflow);
        }
        iframeEl.src = target;
      }
    } else {
      comfyStatusFailures += 1;
      const stillRetrying = comfyStatusFailures < COMFY_STATUS_FAILURE_THRESHOLD;
      if (statusEl) {
        statusEl.className = stillRetrying ? "status-indicator status-connecting" : "status-indicator status-disconnected";
        statusEl.textContent = stillRetrying ? `Checking... (${comfyStatusFailures}/${COMFY_STATUS_FAILURE_THRESHOLD})` : "Stopped";
      }
      if (portEl) portEl.textContent = status.port || comfyPort || "Unavailable";
      if (!stillRetrying && iframeEl) iframeEl.src = "about:blank";
    }
  } catch (error) {
    if (!screen.active) return;
    comfyStatusFailures += 1;
    const stillRetrying = comfyStatusFailures < COMFY_STATUS_FAILURE_THRESHOLD;
    const statusEl = document.getElementById("comfy-status");
    const iframeEl = document.getElementById("comfy-iframe");
    if (statusEl) {
      statusEl.className = stillRetrying ? "status-indicator status-connecting" : "status-indicator status-disconnected";
      statusEl.textContent = stillRetrying ? `Retrying... (${comfyStatusFailures}/${COMFY_STATUS_FAILURE_THRESHOLD})` : "Error";
    }
    if (!stillRetrying && iframeEl) iframeEl.src = "about:blank";
  }
}

function getComfyUIUrl(port) {
  return comfyProtected ? new URL("/comfy/", location.origin).href : (window.buildPortUrl(port) || "about:blank");
}

function sanitizePreviewImageUrl(rawUrl) {
  return window.sanitizeHttpUrl(rawUrl, {
    sameOrigin: true,
    allowedPathPrefixes: ["/proxy/comfy/", "/comfy/", "/output/", "/thumbs/", "/invoke/"],
  });
}

function renderPlaceholder(container, message) {
  if (!container) return;
  const placeholder = document.createElement("div");
  placeholder.className = "preview-placeholder";
  placeholder.textContent = message;
  container.replaceChildren(placeholder);
}

async function loadLastGeneratedImage() {
  const screen = comfyScreen;
  if (!screen?.active) return;
  try {
    const data = await screen.json("/api/comfy/latest-image");
    if (typeof data.image_count === "number") {
      imageCount = data.image_count;
      updateImageCount();
    }
    if (data.image) {
      displayLastImage(data.image);
    }
  } catch (error) {
    if (!screen.active) return;
    if (!lastGeneratedImage) {
      showPlaceholder("No images generated yet");
    }
  }
}

function displayLastImage(imageInfo) {
  const container = document.getElementById("preview-container");
  const infoEl = document.getElementById("preview-info");
  const dimensionsEl = document.getElementById("preview-dimensions");
  const timeEl = document.getElementById("preview-time");

  if (!container || !infoEl || !dimensionsEl || !timeEl) return;

  lastGeneratedImage = imageInfo;

  const img = document.createElement("img");
  img.className = "preview-image";

  if (imageInfo.url && imageInfo.url.startsWith("/proxy/comfy/view")) {
    const parsed = new URL(imageInfo.url, window.location.origin);
    const filename = parsed.searchParams.get("filename");
    const subfolder = parsed.searchParams.get("subfolder") || imageInfo.subfolder || "";
    if (filename) {
      img.src = getComfyUIImageUrl(filename, subfolder, comfyPort);
    }
  } else if (imageInfo.url) {
    const safeUrl = sanitizePreviewImageUrl(imageInfo.url);
    if (!safeUrl) {
      showPlaceholder("Preview unavailable");
      return;
    }
    img.src = safeUrl;
  }

  dimensionsEl.textContent = imageInfo.dimensions || "-";
  timeEl.textContent = imageInfo.generated_at ? new Date(imageInfo.generated_at).toLocaleTimeString() : "-";

  container.replaceChildren(img);
  infoEl.classList.remove("is-hidden");
}

function showPlaceholder(message) {
  const container = document.getElementById("preview-container");
  const infoEl = document.getElementById("preview-info");
  renderPlaceholder(container, message);
  if (infoEl) infoEl.classList.add("is-hidden");
}

function connectWebSocket() {
  const screen = comfyScreen;
  if (!screen?.active) return;
  if (!comfyActive || !isComfyViewMounted()) return;
  const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
  const wsUrl = `${protocol}//${window.location.host}/ws/comfy`;

  if (comfyWebSocket) {
    try {
      comfyWebSocket.close();
    } catch (e) {}
    comfyWebSocket = null;
  }

  try {
    comfyWebSocket = new WebSocket(wsUrl);
    const socket = comfyWebSocket;

    comfyWebSocket.onopen = function () {
      if (!screen.active || socket !== comfyWebSocket) return;
      updateConnectionStatus("connected", "Connected to ComfyUI");
    };

    comfyWebSocket.onmessage = function (event) {
      if (!screen.active || socket !== comfyWebSocket) return;
      if (!previewEnabled) return;

      try {
        const data = JSON.parse(event.data);
        if (data.type === "executed" && data.data?.node) {
          for (const nodeId in data.data.node) {
            const nodeOutputs = data.data.node[nodeId];
            if (nodeOutputs.images && nodeOutputs.images.length > 0) {
              const image = nodeOutputs.images[0];
              displayImage(image);
            }
          }
        }
      } catch (error) {
        console.error("Error parsing WebSocket message:", error);
      }
    };

    comfyWebSocket.onclose = function () {
      if (!screen.active || socket !== comfyWebSocket) return;
      updateConnectionStatus("disconnected", "Disconnected from ComfyUI");
      if (!comfyActive || !isComfyViewMounted()) return;
      comfyReconnectTimer = screen.timeout(connectWebSocket, 3000);
    };

    comfyWebSocket.onerror = function (error) {
      if (!screen.active || socket !== comfyWebSocket) return;
      updateConnectionStatus("disconnected", "Connection error");
      // Comfy websocket errors are often transient when the service restarts.
    };
  } catch (error) {
    updateConnectionStatus("disconnected", "Failed to connect");
  }
}

function updateConnectionStatus(status, message) {
  const statusEl = document.getElementById("connection-status");
  if (!statusEl) return;
  statusEl.className = `status-indicator status-${status}`;
  statusEl.textContent = message;
}

function displayImage(imageData) {
  const container = document.getElementById("preview-container");
  const infoEl = document.getElementById("preview-info");
  const dimensionsEl = document.getElementById("preview-dimensions");
  const timeEl = document.getElementById("preview-time");
  if (!container || !infoEl || !dimensionsEl || !timeEl) return;

  const img = document.createElement("img");
  img.className = "preview-image";

  if (imageData.filename) {
    img.src = getComfyUIImageUrl(imageData.filename, imageData.subfolder || "", comfyPort);
    if (imageData.size) {
      dimensionsEl.textContent = `${imageData.size[0]}x${imageData.size[1]}`;
    }
  } else if (imageData.url) {
    const safeUrl = sanitizePreviewImageUrl(imageData.url);
    if (!safeUrl) {
      showPlaceholder("Preview unavailable");
      return;
    }
    img.src = safeUrl;
  }

  const now = new Date();
  timeEl.textContent = now.toLocaleTimeString();
  imageCount += 1;
  updateImageCount();

  container.replaceChildren(img);
  infoEl.classList.remove("is-hidden");

  lastGeneratedImage = {
    url: img.src,
    dimensions: dimensionsEl.textContent,
    generated_at: now.toISOString(),
  };
}

function getComfyUIImageUrl(filename, subfolder, port) {
  const base = getComfyUIUrl(port).replace(/\/$/, "");
  let url = `${base}/view?filename=${encodeURIComponent(filename)}`;
  if (subfolder) {
    url += `&subfolder=${encodeURIComponent(subfolder)}`;
  }
  return url;
}

function togglePreview() {
  previewEnabled = !previewEnabled;
  const toggleBtn = document.getElementById("preview-toggle");
  if (toggleBtn) toggleBtn.textContent = previewEnabled ? "Pause Preview" : "Resume Preview";
  if (!previewEnabled) {
    clearPreview();
  } else if (lastGeneratedImage) {
    displayLastImage(lastGeneratedImage);
  }
}

function clearPreview() {
  const container = document.getElementById("preview-container");
  renderPlaceholder(container, "Preview paused");
  const infoEl = document.getElementById("preview-info");
  if (infoEl) infoEl.classList.add("is-hidden");
}
