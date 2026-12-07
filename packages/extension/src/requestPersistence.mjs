import {
  extractPayloadKeys,
  extractSmallResponsePayload,
  sanitizeRequestPayload,
} from "./requestPayload.mjs";

const STORAGE_KEY = "browser-context-bridge-request-records-v1";
const MAX_SAFE_HINT_VALUE_BYTES = 10 * 1024;
const MAX_REQUEST_BODY_BYTES = 64 * 1024;
const DEFAULT_FLUSH_DELAY_MS = 1500;
const DEFAULT_MAX_WAIT_MS = 5000;
const DEFAULT_MAX_RECORD_BYTES = 64 * 1024;
const DEFAULT_MAX_TOTAL_BYTES = 1024 * 1024;

export function createRequestPersistence(storage, options = {}) {
  const key = options.key || STORAGE_KEY;
  const flushDelayMs = clampNonNegativeInt(options.flushDelayMs, DEFAULT_FLUSH_DELAY_MS);
  const maxWaitMs = Math.max(flushDelayMs, clampNonNegativeInt(options.maxWaitMs, DEFAULT_MAX_WAIT_MS));
  const maxRecordBytes = clampPositiveInt(options.maxRecordBytes, DEFAULT_MAX_RECORD_BYTES);
  const maxTotalBytes = clampPositiveInt(options.maxTotalBytes, DEFAULT_MAX_TOTAL_BYTES);

  let dirty = false;
  let latestRecords = null;
  let latestMaxEntries = 0;
  let debounceTimer = null;
  let maxWaitTimer = null;
  let inFlight = null;
  let lastWrittenJson = null;
  let flushWaiters = [];

  async function load() {
    if (!storage?.get) return [];
    try {
      const stored = await storage.get([key]);
      const records = Array.isArray(stored?.[key]) ? stored[key] : [];
      const normalized = records.map(normalizeStoredRecord).filter(Boolean);
      if (normalized.length > 0) {
        const snapshot = buildBoundedSnapshot(normalized, normalized.length, maxRecordBytes, maxTotalBytes);
        lastWrittenJson = JSON.stringify(snapshot);
      }
      return normalized;
    } catch {
      return [];
    }
  }

  function save(records, maxEntries) {
    if (!storage?.set) return Promise.resolve();
    latestRecords = Array.isArray(records) ? records : [];
    latestMaxEntries = clampPositiveInt(maxEntries, latestRecords.length || 1);
    dirty = true;
    if (!inFlight) scheduleWrite();
    return inFlight || Promise.resolve();
  }

  function flush() {
    if (!storage?.set) return Promise.resolve();
    clearTimers();
    if (!dirty && !inFlight) return Promise.resolve();
    return new Promise((resolve) => {
      flushWaiters.push(resolve);
      if (!inFlight && dirty) startWrite();
    });
  }

  function cancel() {
    clearTimers();
    dirty = false;
    latestRecords = null;
    resolveWaiters();
  }

  function scheduleWrite() {
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      triggerWriteIfReady();
    }, flushDelayMs);
    debounceTimer?.unref?.();

    if (!maxWaitTimer && maxWaitMs > 0) {
      maxWaitTimer = setTimeout(() => {
        maxWaitTimer = null;
        triggerWriteIfReady();
      }, maxWaitMs);
      maxWaitTimer?.unref?.();
    }
  }

  function triggerWriteIfReady() {
    if (!dirty || inFlight) return;
    clearTimers();
    startWrite();
  }

  function startWrite() {
    if (!storage?.set || inFlight || !dirty) return;
    clearTimers();
    dirty = false;
    const recordsRef = latestRecords;
    const maxEntries = latestMaxEntries;
    const snapshot = buildBoundedSnapshot(recordsRef, maxEntries, maxRecordBytes, maxTotalBytes);
    const serialized = JSON.stringify(snapshot);

    if (serialized === lastWrittenJson) {
      if (!dirty) resolveWaiters();
      else if (flushWaiters.length > 0) startWrite();
      else scheduleWrite();
      return;
    }

    inFlight = Promise.resolve()
      .then(() => storage.set({ [key]: snapshot }))
      .then(() => {
        lastWrittenJson = serialized;
      })
      .catch(() => {})
      .finally(() => {
        inFlight = null;
        if (dirty) {
          if (flushWaiters.length > 0) startWrite();
          else scheduleWrite();
        } else {
          resolveWaiters();
        }
      });
  }

  function clearTimers() {
    if (debounceTimer) clearTimeout(debounceTimer);
    if (maxWaitTimer) clearTimeout(maxWaitTimer);
    debounceTimer = null;
    maxWaitTimer = null;
  }

  function resolveWaiters() {
    if (flushWaiters.length === 0) return;
    const waiters = flushWaiters;
    flushWaiters = [];
    for (const resolve of waiters) resolve();
  }

  return {
    load,
    save,
    flush,
    cancel,
  };
}

function buildBoundedSnapshot(records, maxEntries, maxRecordBytes, maxTotalBytes) {
  if (!Array.isArray(records) || records.length === 0) return [];
  const limit = Math.min(records.length, clampPositiveInt(maxEntries, records.length));
  const selected = [];
  let totalBytes = 2; // "[]"

  for (let i = records.length - 1; i >= 0 && selected.length < limit; i -= 1) {
    const stored = toBoundedStoredRecord(records[i], maxRecordBytes);
    if (!stored) continue;
    const entryBytes = byteLength(JSON.stringify(stored));
    const separatorBytes = selected.length > 0 ? 1 : 0;
    if (totalBytes + separatorBytes + entryBytes > maxTotalBytes) break;
    selected.push(stored);
    totalBytes += separatorBytes + entryBytes;
  }

  selected.reverse();
  return selected;
}

function toBoundedStoredRecord(record, maxRecordBytes) {
  const stored = toStoredRecord(record);
  if (!stored) return null;
  if (byteLength(JSON.stringify(stored)) <= maxRecordBytes) return stored;

  // Progressively trim heavy optional fields while preserving request metadata.
  const trimmed = { ...stored };
  for (const field of ["responseBody", "requestBody", "safeHints", "bodyShape"]) {
    if (!(field in trimmed)) continue;
    if (field === "safeHints") trimmed.safeHints = {};
    else if (field === "bodyShape") trimmed.bodyShape = [];
    else delete trimmed[field];
    if (byteLength(JSON.stringify(trimmed)) <= maxRecordBytes) return trimmed;
  }
  if (Array.isArray(trimmed.responseBodyKeys) && trimmed.responseBodyKeys.length > 40) {
    trimmed.responseBodyKeys = trimmed.responseBodyKeys.slice(0, 40);
    if (byteLength(JSON.stringify(trimmed)) <= maxRecordBytes) return trimmed;
  }
  if (Array.isArray(trimmed.requestBodyKeys) && trimmed.requestBodyKeys.length > 40) {
    trimmed.requestBodyKeys = trimmed.requestBodyKeys.slice(0, 40);
    if (byteLength(JSON.stringify(trimmed)) <= maxRecordBytes) return trimmed;
  }
  trimmed.responseBodyKeys = [];
  trimmed.requestBodyKeys = [];
  trimmed.pageUrl = trimmed.pageUrl ? trimmed.pageUrl.slice(0, 512) : null;
  trimmed.requestUrl = trimmed.requestUrl.slice(0, 1024);
  return byteLength(JSON.stringify(trimmed)) <= maxRecordBytes ? trimmed : null;
}

function toStoredRecord(record) {
  if (!record || typeof record.requestUrl !== "string") return null;
  const out = {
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
    responseBodyKeys: stringArray(record.responseBodyKeys),
    ...(record.errorText ? { errorText: string(record.errorText).slice(0, 200) } : {}),
    ...(record.type ? { type: string(record.type) } : {}),
  };
  const requestBody = sanitizeRequestPayload(record.requestBody, { maxValueBytes: MAX_REQUEST_BODY_BYTES });
  if (requestBody !== undefined) out.requestBody = requestBody;
  const responseBody = extractSmallResponsePayload(record.responseBody);
  if (responseBody !== undefined) out.responseBody = responseBody;
  else if (out.responseBodyKeys.length === 0) out.responseBodyKeys = extractPayloadKeys(record.responseBody);
  return out;
}

function normalizeStoredRecord(value) {
  if (!value || typeof value !== "object") return null;
  const requestUrl = string(value.requestUrl);
  if (!requestUrl) return null;
  const timeMs = number(value.timeMs) || Date.parse(string(value.timestamp));
  if (!Number.isFinite(timeMs)) return null;
  const out = {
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
    responseBodyKeys: stringArray(value.responseBodyKeys),
    ...(value.errorText ? { errorText: string(value.errorText).slice(0, 200) } : {}),
    ...(value.type ? { type: string(value.type) } : {}),
  };
  const requestBody = sanitizeRequestPayload(value.requestBody, { maxValueBytes: MAX_REQUEST_BODY_BYTES });
  if (requestBody !== undefined) out.requestBody = requestBody;
  const responseBody = extractSmallResponsePayload(value.responseBody);
  if (responseBody !== undefined) out.responseBody = responseBody;
  return out;
}

function byteLength(value) {
  return new TextEncoder().encode(String(value)).byteLength;
}

function clampNonNegativeInt(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? Math.trunc(n) : fallback;
}

function clampPositiveInt(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : fallback;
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
    if (typeof item === "string") out[name] = item.slice(0, MAX_SAFE_HINT_VALUE_BYTES);
    else if (typeof item === "number" && Number.isFinite(item)) out[name] = item;
    else if (typeof item === "boolean") out[name] = item;
    else if (Array.isArray(item)) {
      const values = item.map(safeHintArrayItem).filter((entry) => entry !== undefined);
      if (values.length === item.length && values.length > 0) out[name] = values.slice(0, 20);
    }
  }
  return out;
}

function safeHintArrayItem(value) {
  if (typeof value === "string") return value.slice(0, MAX_SAFE_HINT_VALUE_BYTES);
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "boolean") return value;
  return undefined;
}

function normalizeTabId(tabId) {
  const id = Number(tabId);
  return Number.isInteger(id) && id >= 0 ? id : null;
}

export {
  DEFAULT_FLUSH_DELAY_MS,
  DEFAULT_MAX_RECORD_BYTES,
  DEFAULT_MAX_TOTAL_BYTES,
  DEFAULT_MAX_WAIT_MS,
  STORAGE_KEY,
};
