import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

import { createRequestPersistence, STORAGE_KEY } from "../src/requestPersistence.mjs";
import { createRequestMemory } from "../src/requestMemory.mjs";
import { normalizeRequestConfig, requestMatchesConfig } from "../src/requestConfig.mjs";
import {
  ACTION_CONFIG_KEY,
  ACTION_EVENTS_KEY,
  createActionMemory,
} from "../src/actionMemory.mjs";

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function createSlowStorage(initial = {}, delayMs = 25) {
  const data = structuredClone(initial);
  const setCalls = [];
  let activeSets = 0;
  let maxConcurrentSets = 0;
  return {
    data,
    setCalls,
    get maxConcurrentSets() {
      return maxConcurrentSets;
    },
    async get(keys) {
      const out = {};
      for (const key of Array.isArray(keys) ? keys : [keys]) {
        if (key in data) out[key] = structuredClone(data[key]);
      }
      return out;
    },
    async set(values) {
      activeSets += 1;
      maxConcurrentSets = Math.max(maxConcurrentSets, activeSets);
      const cloned = structuredClone(values);
      setCalls.push(cloned);
      await sleep(delayMs);
      Object.assign(data, cloned);
      activeSets -= 1;
    },
  };
}

function makeRecord(id, extra = {}) {
  const timeMs = Date.UTC(2026, 11, 7, 12, 0, 0) + id * 1000;
  return {
    requestId: `req-${id}`,
    timeMs,
    timestamp: new Date(timeMs).toISOString(),
    tabId: 1,
    pageUrl: "https://app.example.com/page",
    method: "POST",
    requestUrl: `https://api.example.com/items/${id}`,
    requestBodyKeys: ["name"],
    bodyShape: [],
    safeHints: {},
    responseStatus: 200,
    responseBodyKeys: [],
    ...extra,
  };
}

test("requestPersistence debounces and coalesces high-frequency bursts into a single write", async () => {
  const storage = createSlowStorage({}, 5);
  const persistence = createRequestPersistence(storage, {
    flushDelayMs: 25,
    maxWaitMs: 200,
  });

  const records = [];
  for (let i = 1; i <= 500; i += 1) {
    records.push(makeRecord(i));
    persistence.save(records, 500);
  }

  assert.equal(storage.setCalls.length, 0, "no synchronous write during burst");
  await sleep(60);
  await persistence.flush();

  assert.equal(storage.setCalls.length, 1, "500 rapid saves coalesce into 1 storage.set");
  assert.equal(storage.data[STORAGE_KEY].length, 500);
  assert.equal(storage.data[STORAGE_KEY][499].requestId, "req-500");
});

test("requestPersistence never overlaps or queues intermediate snapshots while a write is in flight", async () => {
  const storage = createSlowStorage({}, 35);
  const persistence = createRequestPersistence(storage, {
    flushDelayMs: 10,
    maxWaitMs: 200,
  });

  const records = [makeRecord(1)];
  persistence.save(records, 100);
  // Wait until write #1 starts and is in flight.
  await sleep(18);
  assert.equal(storage.setCalls.length, 1);

  // Hammer 200 updates while write #1 is still in flight.
  for (let i = 2; i <= 201; i += 1) {
    records.push(makeRecord(i));
    persistence.save(records, 100);
  }

  // Wait for in-flight write + single coalesced follow-up write.
  await persistence.flush();

  assert.equal(storage.maxConcurrentSets, 1, "at most one write in flight at any time");
  assert.equal(storage.setCalls.length, 2, "200 updates during in-flight coalesce into 1 follow-up write");
  assert.equal(storage.data[STORAGE_KEY].length, 100);
  assert.equal(storage.data[STORAGE_KEY][99].requestId, "req-201");
});

test("requestPersistence skips no-op writes when snapshot content has not changed", async () => {
  const storage = createSlowStorage({}, 5);
  const persistence = createRequestPersistence(storage, { flushDelayMs: 10 });
  const records = [makeRecord(1)];

  persistence.save(records, 10);
  await persistence.flush();
  assert.equal(storage.setCalls.length, 1);

  // Same content saved and flushed repeatedly should not trigger storage.set.
  persistence.save(records, 10);
  await persistence.flush();
  persistence.save([...records], 10);
  await persistence.flush();
  assert.equal(storage.setCalls.length, 1);
});

test("requestPersistence enforces per-record and total byte caps while retaining newest records", async () => {
  const storage = createSlowStorage({}, 1);
  const persistence = createRequestPersistence(storage, {
    flushDelayMs: 5,
    maxRecordBytes: 1024,
    maxTotalBytes: 2500,
  });

  const records = [];
  for (let i = 1; i <= 20; i += 1) {
    records.push(makeRecord(i, {
      responseBody: { blob: "x".repeat(2000) },
      requestBody: { text: "y".repeat(2000) },
      safeHints: { note: "z".repeat(2000) },
    }));
  }

  persistence.save(records, 20);
  await persistence.flush();

  const saved = storage.data[STORAGE_KEY];
  assert.ok(saved.length > 0 && saved.length < 20, "oldest records trimmed to fit byte budget");
  const totalBytes = new TextEncoder().encode(JSON.stringify(saved)).byteLength;
  assert.ok(totalBytes <= 2500, `total snapshot bytes (${totalBytes}) must stay <= 2500`);
  assert.equal(saved[saved.length - 1].requestId, "req-20", "newest record preserved");
  for (const item of saved) {
    const itemBytes = new TextEncoder().encode(JSON.stringify(item)).byteLength;
    assert.ok(itemBytes <= 1024, `per-record bytes (${itemBytes}) must stay <= 1024`);
    assert.equal(item.responseBody, undefined, "oversized optional payload trimmed");
  }
});

test("requestMemory does not clobber stored records during cold-start hydration", async () => {
  const existing = makeRecord(1, { requestId: "stored-before-restart" });
  const storage = createSlowStorage({ [STORAGE_KEY]: [existing] }, 15);
  const memory = createRequestMemory({
    storage,
    flushDelayMs: 5,
    now: () => existing.timeMs + 5000,
  });
  memory.configure({ enabled: true, methods: ["POST"] });

  // Record before ready() completes.
  memory.recordBeforeRequest({
    requestId: "fresh-during-cold-start",
    method: "POST",
    tabId: 1,
    url: "https://api.example.com/fresh",
  });

  await memory.flush();
  const ids = memory.getRecent({ maxResults: 10 }).posts.map((post) => post.requestId);
  assert.deepEqual(ids, ["fresh-during-cold-start", "stored-before-restart"]);
  assert.equal(storage.data[STORAGE_KEY].length, 2);
});

test("requestMatchesConfig blocks extension-initiated, non-HTTP, and local broker self-requests", () => {
  const config = normalizeRequestConfig({
    enabled: true,
    methods: ["GET", "POST"],
  });

  assert.equal(requestMatchesConfig({
    method: "GET",
    url: "http://127.0.0.1:37181/api/browser-context-bridge/pairing",
  }, config), false);
  assert.equal(requestMatchesConfig({
    method: "POST",
    url: "http://localhost:37181/api/browser-context-bridge/command",
  }, config), false);
  assert.equal(requestMatchesConfig({
    method: "POST",
    url: "chrome-extension://pajnhboeinhnkocahffikadmonlipmcj/background.js",
  }, config), false);
  assert.equal(requestMatchesConfig({
    method: "POST",
    url: "https://api.example.com/submit",
    initiator: "chrome-extension://pajnhboeinhnkocahffikadmonlipmcj",
  }, config), false);
  assert.equal(requestMatchesConfig({
    method: "POST",
    url: "https://api.example.com/submit",
    initiator: "https://app.example.com",
  }, config), true);
});

test("actionMemory isolates config and events storage, coalesces concurrent flushes, dedupes config writes, and caps bytes", async () => {
  const configStorage = createSlowStorage({}, 5);
  const eventsStorage = createSlowStorage({}, 30);
  const memory = createActionMemory({
    configStorage,
    eventsStorage,
    flushDelayMs: 10,
    maxWaitMs: 200,
    maxTotalBytes: 2000,
  });

  const cfg = { enabled: true, includeHosts: ["code.example.org"] };
  await memory.configure(cfg);
  await memory.configure(cfg);
  assert.equal(configStorage.setCalls.length, 1, "semantically identical configure skips redundant storage.set");
  assert.equal(ACTION_EVENTS_KEY in configStorage.data, false, "events never written to configStorage");

  const tabUrl = "https://code.example.org/repo/-/merge_requests/1";
  for (let i = 1; i <= 40; i += 1) {
    await memory.record({ kind: "click", label: `Action ${i}`, url: tabUrl, title: "MR" }, { tabUrl, tabId: 1 });
  }
  await Promise.all([memory.flush(), memory.flush()]);

  assert.equal(configStorage.setCalls.length, 1, "recording 40 actions never writes to configStorage");
  assert.equal(eventsStorage.maxConcurrentSets, 1, "at most one action events write in flight");
  assert.ok(eventsStorage.setCalls.length <= 2, `coalesced writes (${eventsStorage.setCalls.length}) <= 2`);
  const saved = eventsStorage.data[ACTION_EVENTS_KEY];
  const savedBytes = new TextEncoder().encode(JSON.stringify(saved)).byteLength;
  assert.ok(savedBytes <= 2000, `action snapshot bytes (${savedBytes}) <= 2000`);
  assert.equal(saved.events[saved.events.length - 1].label, "Action 40", "newest action preserved");
  assert.equal(ACTION_CONFIG_KEY in eventsStorage.data, false);
});

test("requestObserverBridge does not register chrome.storage.onChanged and only updates via pushed messages", async () => {
  const source = readFileSync(new URL("../src/requestObserverBridge.js", import.meta.url), "utf8");
  const windowListeners = new Map();
  const runtimeMessageListeners = [];
  const postedMessages = [];
  const sentRuntimeMessages = [];
  let storageOnChangedCalled = 0;

  const sandboxWindow = {
    addEventListener(type, fn) {
      windowListeners.set(type, fn);
    },
    postMessage(msg) {
      postedMessages.push(msg);
    },
  };
  const sandbox = {
    window: sandboxWindow,
    chrome: {
      storage: {
        onChanged: {
          addListener() {
            storageOnChangedCalled += 1;
          },
        },
        local: {
          async get() {
            return {
              "browser-context-bridge-request-config": {
                enabled: false,
                capturePayload: false,
                methods: ["POST"],
              },
            };
          },
        },
      },
      runtime: {
        onMessage: {
          addListener(fn) {
            runtimeMessageListeners.push(fn);
          },
        },
        async sendMessage(msg) {
          sentRuntimeMessages.push(msg);
          return { ok: true };
        },
      },
    },
  };

  vm.runInNewContext(source, sandbox);
  await sleep(10);

  assert.equal(storageOnChangedCalled, 0, "requestObserverBridge must never subscribe to chrome.storage.onChanged");
  assert.equal(runtimeMessageListeners.length, 1);
  assert.equal(postedMessages.length, 1);
  assert.equal(postedMessages[0].config.enabled, false);

  // Disabled state drops request-observed messages without sending IPC.
  windowListeners.get("message")({
    source: sandboxWindow,
    data: { source: "browser-context-bridge-request-observer", type: "request-observed", record: { method: "POST" } },
  });
  assert.equal(sentRuntimeMessages.length, 0);

  // Duplicate pushed config does not spam window.postMessage; changed config does.
  const push = runtimeMessageListeners[0];
  push({
    type: "browser-context-bridge-request-config",
    config: { enabled: true, capturePayload: true, methods: ["POST"] },
  });
  push({
    type: "browser-context-bridge-request-config",
    config: { enabled: true, capturePayload: true, methods: ["POST"] },
  });
  assert.equal(postedMessages.length, 2, "identical pushed config deduplicated");
  assert.equal(postedMessages[1].config.enabled, true);

  // Enabled state forwards request-observed.
  windowListeners.get("message")({
    source: sandboxWindow,
    data: { source: "browser-context-bridge-request-observer", type: "request-observed", record: { method: "POST" } },
  });
  assert.equal(sentRuntimeMessages.length, 1);
});

test("requestObserverMain skips broker endpoints, SSE streams, and oversized XHR json bodies", async () => {
  const source = readFileSync(new URL("../src/requestObserverMain.js", import.meta.url), "utf8");
  const windowListeners = new Map();
  const postedMessages = [];
  let cloneCalled = 0;

  class FakeXMLHttpRequest {
    constructor() {
      this._listeners = new Map();
      this.status = 200;
      this.responseType = "json";
      this.response = null;
      this.responseText = "";
    }
    open() {}
    send() {}
    addEventListener(type, fn) {
      this._listeners.set(type, fn);
    }
    triggerLoadEnd() {
      this._listeners.get("loadend")?.();
    }
  }

  const sandboxWindow = {
    location: { href: "https://app.example.com/dashboard" },
    addEventListener(type, fn) {
      windowListeners.set(type, fn);
    },
    postMessage(msg) {
      postedMessages.push(msg);
    },
    async fetch(url) {
      if (String(url).includes("/stream")) {
        return {
          status: 200,
          type: "basic",
          headers: { get: (k) => (k.toLowerCase() === "content-type" ? "text/event-stream" : null) },
          clone() {
            cloneCalled += 1;
            return { async text() { return "{}"; } };
          },
        };
      }
      return {
        status: 200,
        type: "basic",
        headers: { get: (k) => (k.toLowerCase() === "content-type" ? "application/json" : null) },
        clone() {
          cloneCalled += 1;
          return { async text() { return JSON.stringify({ ok: true }); } };
        },
      };
    },
  };

  vm.runInNewContext(source, {
    window: sandboxWindow,
    XMLHttpRequest: FakeXMLHttpRequest,
    Request: globalThis.Request,
    URL: globalThis.URL,
    TextEncoder: globalThis.TextEncoder,
  });

  // Enable capture.
  windowListeners.get("message")({
    source: sandboxWindow,
    data: {
      source: "browser-context-bridge-request-observer",
      type: "request-config",
      config: { enabled: true, methods: ["POST"], includeHosts: [], excludeHosts: [], excludeUrlPrefixes: [] },
    },
  });

  postedMessages.length = 0;

  // 1. Local broker endpoint must never be captured.
  await sandboxWindow.fetch("http://127.0.0.1:37181/api/browser-context-bridge/command", { method: "POST" });
  // 2. SSE stream must not clone response body.
  await sandboxWindow.fetch("https://api.example.com/stream", { method: "POST" });
  assert.equal(cloneCalled, 0);

  // 3. Oversized XHR json body (> 12KB) must not be emitted.
  const largeXhr = new FakeXMLHttpRequest();
  largeXhr.open("POST", "https://api.example.com/huge");
  largeXhr.responseType = "json";
  largeXhr.response = { big: "a".repeat(20 * 1024) };
  largeXhr.send();
  largeXhr.triggerLoadEnd();

  // 4. Normal small JSON fetch is captured.
  await sandboxWindow.fetch("https://api.example.com/ok", { method: "POST" });
  await sleep(10);

  const observed = postedMessages.filter((msg) => msg.type === "request-observed");
  assert.equal(observed.length, 1);
  assert.equal(observed[0].record.requestUrl, "https://api.example.com/ok");
});

test("actionObserver does not register chrome.storage.onChanged and only runs dwell timer while active", async () => {
  const source = readFileSync(new URL("../src/actionObserver.js", import.meta.url), "utf8");
  const runtimeMessageListeners = [];
  let storageOnChangedCalled = 0;
  let activeIntervals = 0;
  let nextTimerId = 1;

  const sandbox = {
    location: { protocol: "https:", hostname: "code.example.org", href: "https://code.example.org/mr/1" },
    document: {
      title: "MR 1",
      visibilityState: "visible",
      hasFocus: () => true,
      addEventListener() {},
    },
    window: {
      addEventListener() {},
    },
    Element: class {},
    HTMLFormElement: class {},
    setInterval() {
      activeIntervals += 1;
      return nextTimerId++;
    },
    clearInterval() {
      activeIntervals -= 1;
    },
    chrome: {
      storage: {
        onChanged: {
          addListener() {
            storageOnChangedCalled += 1;
          },
        },
        local: {
          async get() {
            return { "browser-context-bridge-action-config": { enabled: false, includeHosts: ["code.example.org"] } };
          },
        },
      },
      runtime: {
        onMessage: {
          addListener(fn) {
            runtimeMessageListeners.push(fn);
          },
        },
        async sendMessage() {
          return { ok: true };
        },
      },
    },
  };

  vm.runInNewContext(source, sandbox);
  await sleep(10);

  assert.equal(storageOnChangedCalled, 0, "actionObserver must never subscribe to chrome.storage.onChanged");
  assert.equal(activeIntervals, 0, "no dwell interval while inactive");

  const push = runtimeMessageListeners[0];
  push({
    type: "browser-context-bridge-action-config",
    config: { enabled: true, includeHosts: ["code.example.org"], excludeHosts: [] },
  });
  assert.equal(activeIntervals, 1, "dwell interval starts when enabled for allowed host");

  push({
    type: "browser-context-bridge-action-config",
    config: { enabled: false, includeHosts: ["code.example.org"], excludeHosts: [] },
  });
  assert.equal(activeIntervals, 0, "dwell interval stops immediately when disabled");
});

test("requestPersistence flushes within maxWaitMs under continuous traffic without starving", async () => {
  const storage = createSlowStorage({}, 5);
  const persistence = createRequestPersistence(storage, {
    flushDelayMs: 40,
    maxWaitMs: 70,
  });

  const records = [];
  for (let i = 1; i <= 6; i += 1) {
    records.push(makeRecord(i));
    persistence.save(records, 100);
    await sleep(18);
  }
  await persistence.flush();

  assert.ok(storage.setCalls.length >= 1 && storage.setCalls.length <= 3, `expected bounded periodic writes, got ${storage.setCalls.length}`);
  assert.equal(storage.data[STORAGE_KEY].length, 6);
});

test("background.js isolates runtime records to chrome.storage.session and has no storage.onChanged in content scripts", () => {
  const bg = readFileSync(new URL("../src/background.js", import.meta.url), "utf8");
  const bridge = readFileSync(new URL("../src/requestObserverBridge.js", import.meta.url), "utf8");
  const actionObs = readFileSync(new URL("../src/actionObserver.js", import.meta.url), "utf8");

  assert.match(bg, /chrome\.storage\?\.session/);
  assert.match(bg, /configStorage:\s*chrome\.storage\?\.local/);
  assert.match(bg, /eventsStorage:\s*RUNTIME_STORAGE/);
  assert.match(bg, /chrome\.storage\.local\.remove\(\[REQUEST_RECORDS_KEY,\s*ACTION_EVENTS_KEY\]\)/);
  assert.equal(bridge.includes("storage.onChanged"), false);
  assert.equal(actionObs.includes("storage.onChanged"), false);
});
