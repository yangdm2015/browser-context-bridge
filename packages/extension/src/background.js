import { createRequestMemory } from "./requestMemory.mjs";
import { BROKER_RELAY_URL, resolveBrokerRelayUrl } from "./brokerRelay.mjs";
import { initializeBridgeSettingsForInstall, readBridgeSettings, writeBridgeSettings } from "./bridgeSettings.mjs";
import { createStorageSnapshotReader } from "./storageSnapshot.mjs";

const EXTENSION_VERSION = "0.4.4";
const RECONNECT_BASE_MS = 1000;
const RECONNECT_MAX_MS = 10000;
const KEEPALIVE_INTERVAL_MS = 20000;
const STORAGE_KEYS = {
  requestConfig: "browser-context-bridge-request-config",
};

let socket = null;
let relayUrl = "";
let localBridgeEnabled = false;
let reconnectAttempt = 0;
let reconnectTimer = null;
let keepaliveTimer = null;
let lastMsgId = 0;
const pendingCallbacks = new Map();
const requestMemory = createRequestMemory({ storage: chrome.storage?.local });
const storageSnapshotReader = createStorageSnapshotReader(chrome);

hydrateState();

async function hydrateState() {
  try {
    const [stored, bridgeSettings] = await Promise.all([
      chrome.storage.local.get([STORAGE_KEYS.requestConfig]),
      readBridgeSettings(chrome.storage?.local),
    ]);
    if (stored[STORAGE_KEYS.requestConfig]) requestMemory.configure(stored[STORAGE_KEYS.requestConfig]);
    localBridgeEnabled = bridgeSettings.localBridgeEnabled;
    relayUrl = bridgeSettings.relayUrl;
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
    connect(relayUrl);
  }, delay);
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
      const normalized = requestMemory.configure(config || {});
      await chrome.storage.local.set({ [STORAGE_KEYS.requestConfig]: normalized });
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
  if (!localBridgeEnabled) return;
  requestMemory.recordBeforeRequest(details, details.documentUrl || details.originUrl || details.initiator || null);
}, { urls: ["<all_urls>"] }, ["requestBody"]);

chrome.webRequest.onBeforeSendHeaders.addListener((details) => {
  if (!localBridgeEnabled) return;
  storageSnapshotReader.recordBeforeSendHeaders(details);
}, { urls: ["<all_urls>"] }, ["requestHeaders", "extraHeaders"]);

chrome.webRequest.onCompleted.addListener((details) => {
  if (!localBridgeEnabled) return;
  requestMemory.completeRequest(details.requestId, details.statusCode);
}, { urls: ["<all_urls>"] });

chrome.webRequest.onErrorOccurred.addListener((details) => {
  if (!localBridgeEnabled) return;
  requestMemory.failRequest(details.requestId, details.error);
}, { urls: ["<all_urls>"] });

chrome.runtime.onMessageExternal.addListener((message, _sender, sendResponse) => {
  if (message && message.type === "connect") {
    try {
      const nextRelayUrl = resolveBrokerRelayUrl(message.relayUrl, { allowLegacyDefault: true });
      relayUrl = nextRelayUrl;
      void writeBridgeSettings(chrome.storage?.local, { relayUrl: nextRelayUrl });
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
    connect(relayUrl);
  }
});

export { sendCommand };
