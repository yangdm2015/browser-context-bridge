const STORAGE_KEY = "browser-context-bridge-request-records-v1";

export function createRequestPersistence(storage, options = {}) {
  const key = options.key || STORAGE_KEY;
  let writeChain = Promise.resolve();

  async function load() {
    if (!storage?.get) return [];
    try {
      const stored = await storage.get([key]);
      const records = Array.isArray(stored?.[key]) ? stored[key] : [];
      return records.map(normalizeStoredRecord).filter(Boolean);
    } catch {
      return [];
    }
  }

  function save(records, maxEntries) {
    if (!storage?.set) return writeChain;
    const snapshot = records.map(toStoredRecord).filter(Boolean).slice(-maxEntries);
    writeChain = writeChain
      .then(() => storage.set({ [key]: snapshot }))
      .catch(() => {});
    return writeChain;
  }

  return {
    load,
    save,
    flush: () => writeChain,
  };
}

function toStoredRecord(record) {
  if (!record || typeof record.requestUrl !== "string") return null;
  return {
    requestId: string(record.requestId),
    timeMs: number(record.timeMs),
    timestamp: string(record.timestamp),
    tabId: normalizeTabId(record.tabId),
    pageUrl: string(record.pageUrl) || null,
    method: string(record.method) || "POST",
    requestUrl: string(record.requestUrl),
    requestBodyKeys: stringArray(record.requestBodyKeys),
    bodyShape: bodyShapeArray(record.bodyShape),
    safeHints: safeHints(record.safeHints),
    ...(record.responseStatus !== undefined ? { responseStatus: Number(record.responseStatus) } : {}),
    ...(record.errorText ? { errorText: string(record.errorText).slice(0, 200) } : {}),
    ...(record.type ? { type: string(record.type) } : {}),
  };
}

function normalizeStoredRecord(value) {
  if (!value || typeof value !== "object") return null;
  const requestUrl = string(value.requestUrl);
  if (!requestUrl) return null;
  const timeMs = number(value.timeMs) || Date.parse(string(value.timestamp));
  if (!Number.isFinite(timeMs)) return null;
  return {
    requestId: string(value.requestId) || `stored-${timeMs}-${requestUrl}`,
    timeMs,
    timestamp: string(value.timestamp) || new Date(timeMs).toISOString(),
    tabId: normalizeTabId(value.tabId),
    pageUrl: string(value.pageUrl) || null,
    method: string(value.method) || "POST",
    requestUrl,
    requestBodyKeys: stringArray(value.requestBodyKeys),
    bodyShape: bodyShapeArray(value.bodyShape),
    safeHints: safeHints(value.safeHints),
    ...(value.responseStatus !== undefined ? { responseStatus: Number(value.responseStatus) } : {}),
    ...(value.errorText ? { errorText: string(value.errorText).slice(0, 200) } : {}),
    ...(value.type ? { type: string(value.type) } : {}),
  };
}

function string(value) {
  return typeof value === "string" ? value : "";
}

function number(value) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function stringArray(value) {
  return Array.isArray(value) ? value.filter((item) => typeof item === "string") : [];
}

function bodyShapeArray(value) {
  if (!Array.isArray(value)) return [];
  return value.map((item) => {
    if (!item || typeof item !== "object" || typeof item.path !== "string") return null;
    return {
      path: string(item.path),
      type: string(item.type),
      sizeBucket: string(item.sizeBucket),
    };
  }).filter((item) => item && item.path).slice(0, 80);
}

function safeHints(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const out = {};
  for (const [key, item] of Object.entries(value).slice(0, 80)) {
    const name = string(key);
    if (!name) continue;
    if (typeof item === "string") out[name] = item.slice(0, 160);
    else if (typeof item === "number" && Number.isFinite(item)) out[name] = item;
    else if (typeof item === "boolean") out[name] = item;
  }
  return out;
}

function normalizeTabId(tabId) {
  const id = Number(tabId);
  return Number.isInteger(id) && id >= 0 ? id : null;
}
