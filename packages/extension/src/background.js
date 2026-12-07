import { createRequestMemory } from "./requestMemory.mjs";
import { STORAGE_KEY as REQUEST_RECORDS_KEY } from "./requestPersistence.mjs";
import { ACTION_EVENTS_KEY, areActionConfigsEquivalent, createActionMemory } from "./actionMemory.mjs";
import {
  BROKER_RELAY_URL,
  refreshBrokerRelayUrl,
  relayUrlHasPairingToken,
  resolveBrokerRelayUrl,
} from "./brokerRelay.mjs";
import { initializeBridgeSettingsForInstall, readBridgeSettings, writeBridgeSettings } from "./bridgeSettings.mjs";
import { createStorageSnapshotReader } from "./storageSnapshot.mjs";

const EXTENSION_VERSION = "0.4.10";
const RECONNECT_BASE_MS = 1000;
const RECONNECT_MAX_MS = 10000;
const KEEPALIVE_INTERVAL_MS = 20000;
const STORAGE_KEYS = {
  requestConfig: "browser-context-bridge-request-config",
};
const SESSION_STORAGE = chrome.storage?.session?.get && chrome.storage?.session?.set
  ? chrome.storage.session
  : null;
const RUNTIME_STORAGE = SESSION_STORAGE || chrome.storage?.local;

let socket = null;
let relayUrl = "";
let localBridgeEnabled = false;
let reconnectAttempt = 0;
let reconnectTimer = null;
let keepaliveTimer = null;
let relayRefreshPromise = null;
let lastMsgId = 0;
let requestConfigExplicitlySet = false;
let lastPersistedRequestConfigJson = null;
const pendingCallbacks = new Map();
const requestMemory = createRequestMemory({ storage: RUNTIME_STORAGE });
const actionMemory = createActionMemory({
  configStorage: chrome.storage?.local,
  eventsStorage: RUNTIME_STORAGE,
});
const storageSnapshotReader = createStorageSnapshotReader(chrome);

hydrateState();

async function hydrateState() {
  try {
    const [stored, bridgeSettings] = await Promise.all([
      chrome.storage.local.get([STORAGE_KEYS.requestConfig]),
      readBridgeSettings(chrome.storage?.local),
    ]);
    if (stored[STORAGE_KEYS.requestConfig] && !requestConfigExplicitlySet) {
      const normalized = requestMemory.configure(stored[STORAGE_KEYS.requestConfig]);
      lastPersistedRequestConfigJson = JSON.stringify(normalized);
    }
    localBridgeEnabled = bridgeSettings.localBridgeEnabled;
    relayUrl = bridgeSettings.relayUrl;
    if (SESSION_STORAGE && chrome.storage?.local?.remove) {
      void chrome.storage.local.remove([REQUEST_RECORDS_KEY, ACTION_EVENTS_KEY]).catch(() => {});
    }
    if (localBridgeEnabled && relayUrl) connect(relayUrl);
  } catch (_) {}
}

function connect(url) {
  if (!localBridgeEnabled) throw new Error("local bridge is disabled");
  const nextRelayUrl = resolveBrokerRelayUrl(url, { allowLegacyDefault: true });
  if (socket && nextRelayUrl !== relayUrl) {
    try { socket.close(); } catch (_) {}
    socket = null;
  }
  relayUrl = nextRelayUrl;
  if (socket && (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING)) return;

  try {
    socket = new WebSocket(relayUrl);
  } catch (error) {
    console.error("[BrowserContextBridge] WebSocket create failed:", error?.message || error);
    scheduleReconnect();
    return;
  }

  socket.onopen = () => {
    reconnectAttempt = 0;
    startKeepalive();
  };
  socket.onmessage = async (event) => {
    try {
      await onMessage(JSON.parse(event.data));
    } catch (error) {
      console.error("[BrowserContextBridge] Bad message:", error);
    }
  };
  socket.onclose = () => {
    socket = null;
    stopKeepalive();
    scheduleReconnect();
  };
  socket.onerror = () => scheduleReconnect();
}

function scheduleReconnect() {
  if (!localBridgeEnabled || !relayUrl || reconnectTimer) return;
  let delay = Math.min(RECONNECT_BASE_MS * Math.pow(2, reconnectAttempt), RECONNECT_MAX_MS);
  delay *= 0.7 + Math.random() * 0.6;
  reconnectAttempt = Math.min(reconnectAttempt + 1, 31);
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    void refreshRelayUrlAndReconnect();
  }, delay);
}

async function refreshRelayUrlAndReconnect() {
  if (!localBridgeEnabled || !relayUrl) return;
  const nextRelayUrl = await refreshStoredRelayUrl();
  connect(nextRelayUrl);
}

async function refreshStoredRelayUrl() {
  if (!relayUrlHasPairingToken(relayUrl)) return relayUrl;
  if (relayRefreshPromise) return relayRefreshPromise;
  const previousRelayUrl = relayUrl;
  relayRefreshPromise = refreshBrokerRelayUrl(relayUrl)
    .then(async (nextRelayUrl) => {
      relayUrl = nextRelayUrl;
      if (nextRelayUrl !== previousRelayUrl) {
        await writeBridgeSettings(chrome.storage?.local, { relayUrl: nextRelayUrl });
      }
      return nextRelayUrl;
    })
    .catch((error) => {
      console.warn("[BrowserContextBridge] Pairing refresh failed:", error?.message || error);
      return relayUrl;
    })
    .finally(() => {
      relayRefreshPromise = null;
    });
  return relayRefreshPromise;
}

function startKeepalive() {
  stopKeepalive();
  keepaliveTimer = setInterval(() => {
    if (socket && socket.readyState === WebSocket.OPEN) send({ method: "ping" });
  }, KEEPALIVE_INTERVAL_MS);
}

function stopKeepalive() {
  if (keepaliveTimer) clearInterval(keepaliveTimer);
  keepaliveTimer = null;
}

function send(obj) {
  if (socket && socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(obj));
}

function closeSocket() {
  if (reconnectTimer) clearTimeout(reconnectTimer);
  reconnectTimer = null;
  stopKeepalive();
  if (socket) {
    try { socket.close(); } catch (_) {}
  }
  socket = null;
}

function broadcastMessageToTabs(message) {
  if (!chrome.tabs?.query || !chrome.tabs?.sendMessage) return;
  void chrome.tabs.query({ url: ["http://*/*", "https://*/*"] }).then((tabs) => {
    for (const tab of tabs || []) {
      if (!Number.isInteger(tab?.id)) continue;
      void chrome.tabs.sendMessage(tab.id, message).catch(() => {});
    }
  }).catch(() => {});
}

function isExtensionRequest(details) {
  const initiator = typeof details?.initiator === "string" ? details.initiator.toLowerCase() : "";
  return initiator.startsWith("chrome-extension://") || initiator.startsWith("moz-extension://");
}

async function onMessage(msg) {
  if (msg.id !== undefined && msg.id !== null) {
    const callback = pendingCallbacks.get(msg.id);
    if (callback) {
      pendingCallbacks.delete(msg.id);
      if (msg.error) callback.reject(new Error(msg.error));
      else callback.resolve(msg.result);
      return;
    }
  }
  if (!msg.method) return;
  try {
    const result = await executeCommand(msg.method, msg.params || []);
    if (msg.id !== undefined) send({ id: msg.id, result });
  } catch (error) {
    if (msg.id !== undefined) send({ id: msg.id, error: error?.message || String(error) });
  }
}

function sendCommand(method, params) {
  return new Promise((resolve, reject) => {
    const id = ++lastMsgId;
    pendingCallbacks.set(id, { resolve, reject });
    send({ id, method, params });
    setTimeout(() => {
      if (!pendingCallbacks.has(id)) return;
      pendingCallbacks.delete(id);
      reject(new Error("Timeout: " + method));
    }, 30000);
  });
}

async function executeCommand(method, params) {
  if (!localBridgeEnabled) throw new Error("local bridge is disabled");
  switch (method) {
    case "ping":
    case "extension.initialized":
      return { extensionVersion: EXTENSION_VERSION, product: "Browser Context Bridge" };
    case "browserContext.cookies.getAll": {
      const [details] = params;
      return sanitizeCookies(await chrome.cookies.getAll(details || {}));
    }
    case "browserContext.cookies.getAllByLabel": {
      const [{ label }] = params;
      if (typeof label !== "string" || !label) throw new Error("label is required");
      const all = await chrome.cookies.getAll({});
      const lower = label.toLowerCase();
      return sanitizeCookies(all.filter((cookie) => String(cookie.domain || "").toLowerCase().split(".").includes(lower)));
    }
    case "browserContext.storage.readForUrl": {
      const [{ url }] = params;
      if (typeof url !== "string" || !url) throw new Error("url is required");
      return storageSnapshotReader.readForUrl(url);
    }
    case "browserContext.requests.configure": {
      const [config] = params;
      requestConfigExplicitlySet = true;
      const normalized = requestMemory.configure(config || {});
      const nextJson = JSON.stringify(normalized);
      if (nextJson !== lastPersistedRequestConfigJson) {
        lastPersistedRequestConfigJson = nextJson;
        await chrome.storage.local.set({ [STORAGE_KEYS.requestConfig]: normalized });
        broadcastMessageToTabs({
          type: "browser-context-bridge-request-config",
          config: normalized,
        });
      }
      return normalized;
    }
    case "browserContext.requests.getRecent": {
      const [query] = params;
      return requestMemory.getRecent(query || {});
    }
    case "browserContext.requests.prune": {
      const [options] = params;
      const changed = requestMemory.prune(options || {});
      if (changed) await requestMemory.flush();
      return { changed };
    }
    case "browserContext.actions.configure": {
      const [config] = params;
      await actionMemory.ready();
      const previous = actionMemory.config;
      const next = await actionMemory.configure(config || {});
      if (!areActionConfigsEquivalent(previous, next)) {
        broadcastMessageToTabs({
          type: "browser-context-bridge-action-config",
          config: next,
        });
      }
      return next;
    }
    case "browserContext.actions.getRecent": {
      const [query] = params;
      return actionMemory.getRecent(query || {});
    }
    default:
      throw new Error("Unknown command: " + method);
  }
}

function sanitizeCookies(cookies) {
  return cookies.map((cookie) => ({
    name: cookie.name,
    value: cookie.value,
    domain: cookie.domain,
    path: cookie.path,
    secure: cookie.secure,
    httpOnly: cookie.httpOnly,
    sameSite: cookie.sameSite,
    expirationDate: cookie.expirationDate,
    session: cookie.session,
  }));
}

chrome.webRequest.onBeforeRequest.addListener((details) => {
  if (!localBridgeEnabled || !requestMemory.getConfig().enabled) return;
  if (isExtensionRequest(details)) return;
  requestMemory.recordBeforeRequest(details, details.documentUrl || details.originUrl || details.initiator || null);
}, { urls: ["<all_urls>"] }, ["requestBody"]);

chrome.webRequest.onBeforeSendHeaders.addListener((details) => {
  if (!localBridgeEnabled) return;
  storageSnapshotReader.recordBeforeSendHeaders(details);
}, { urls: ["<all_urls>"] }, ["requestHeaders", "extraHeaders"]);

chrome.webRequest.onCompleted.addListener((details) => {
  if (!localBridgeEnabled || !requestMemory.getConfig().enabled) return;
  requestMemory.completeRequest(details.requestId, details.statusCode);
}, { urls: ["<all_urls>"] });

chrome.webRequest.onErrorOccurred.addListener((details) => {
  if (!localBridgeEnabled || !requestMemory.getConfig().enabled) return;
  requestMemory.failRequest(details.requestId, details.error);
}, { urls: ["<all_urls>"] });

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || message.type !== "browser-context-bridge-request-observed") return;
  if (!localBridgeEnabled) {
    sendResponse({ ok: false, reason: "local-bridge-disabled" });
    return;
  }
  const result = requestMemory.observeCompletedRequest(message.record, {
    tabId: sender?.tab?.id,
    pageUrl: sender?.tab?.url || sender?.url || "",
  });
  sendResponse({ ok: Boolean(result) });
});

chrome.runtime.onMessageExternal.addListener((message, _sender, sendResponse) => {
  if (message && message.type === "connect") {
    try {
      const nextRelayUrl = resolveBrokerRelayUrl(message.relayUrl, { allowLegacyDefault: true });
      const changed = nextRelayUrl !== relayUrl;
      relayUrl = nextRelayUrl;
      if (changed) void writeBridgeSettings(chrome.storage?.local, { relayUrl: nextRelayUrl });
      if (!localBridgeEnabled) {
        sendResponse({ ok: false, error: "local bridge is disabled", relayUrl: nextRelayUrl });
        return true;
      }
      connect(nextRelayUrl);
      sendResponse({ ok: true, relayUrl: nextRelayUrl });
    } catch (error) {
      sendResponse({ ok: false, error: error?.message || String(error) });
    }
  }
  return true;
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || message.type !== "browser-context-bridge-action") return;
  if (!localBridgeEnabled) {
    sendResponse({ ok: false, reason: "local-bridge-disabled" });
    return;
  }
  void actionMemory.record(message.event, {
    tabId: sender?.tab?.id,
    // sender.url is the sending document (still the old page during a
    // cross-site navigation); the tab URL may already point elsewhere.
    tabUrl: sender?.url || sender?.tab?.url || "",
  }).then((event) => sendResponse({ ok: Boolean(event) }), () => sendResponse({ ok: false }));
  return true;
});

chrome.runtime.onInstalled.addListener((details) => {
  void initializeBridgeSettingsForInstall(chrome.storage?.local, details, BROKER_RELAY_URL).then((settings) => {
    localBridgeEnabled = settings.localBridgeEnabled;
    relayUrl = settings.relayUrl;
    if (localBridgeEnabled && relayUrl) connect(relayUrl);
  });
});

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message && message.type === "getStatus") {
    sendResponse({
      ok: true,
      localBridgeEnabled,
      relayUrl,
      connected: Boolean(socket && socket.readyState === WebSocket.OPEN),
    });
    return true;
  }
  if (message && message.type === "setLocalBridgeEnabled") {
    localBridgeEnabled = message.enabled === true;
    void writeBridgeSettings(chrome.storage?.local, { localBridgeEnabled }).then(() => {
      if (!localBridgeEnabled) {
        closeSocket();
      } else if (relayUrl) {
        connect(relayUrl);
      }
      sendResponse({
        ok: true,
        localBridgeEnabled,
        relayUrl,
        connected: Boolean(socket && socket.readyState === WebSocket.OPEN),
      });
    }).catch((error) => {
      sendResponse({ ok: false, error: error?.message || String(error) });
    });
    return true;
  }
  return false;
});

chrome.alarms.create("browser-context-bridge-keepalive", { periodInMinutes: 0.25 });
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name !== "browser-context-bridge-keepalive" || !localBridgeEnabled || !relayUrl) return;
  if (!socket || socket.readyState !== WebSocket.OPEN) {
    if (reconnectTimer) clearTimeout(reconnectTimer);
    reconnectTimer = null;
    reconnectAttempt = 0;
    void refreshRelayUrlAndReconnect();
  }
});

export { sendCommand };
