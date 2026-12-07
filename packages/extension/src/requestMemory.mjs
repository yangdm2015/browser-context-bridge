import { normalizeRequestConfig, requestMatchesConfig, resolveRequestCapture } from "./requestConfig.mjs";
import {
  applyObservedResponse,
  createObservedRecord,
  findMatchingRecord,
  normalizeObservedRequest,
} from "./requestObserved.mjs";
import { createRequestPersistence } from "./requestPersistence.mjs";
import { extractRequestBodyKeys } from "./requestBodyKeys.mjs";
import { extractRequestBodyShape, extractSafeRequestHints } from "./requestBodySummary.mjs";
import {
  extractPayloadKeys,
  extractSmallRequestPayload,
  extractSmallResponsePayload,
} from "./requestPayload.mjs";

const DEFAULT_MAX_RESULTS = 100;
const MAX_ERROR_LENGTH = 200;

export function createRequestMemory(options = {}) {
  let config = normalizeRequestConfig(options.config);
  let maxEntries = clampInt(options.maxEntries, config.maxEntries, 1, 5000);
  const ttlMs = normalizeTtlMs(options.ttlMs);
  const now = typeof options.now === "function" ? options.now : () => Date.now();
  const persistence = createRequestPersistence(options.storage, {
    key: options.storageKey,
    flushDelayMs: options.flushDelayMs,
    maxWaitMs: options.maxWaitMs,
    maxRecordBytes: options.maxRecordBytes,
    maxTotalBytes: options.maxTotalBytes,
  });
  const records = [];
  const active = new Map();
  let generatedId = 0;
  let hydrated = false;
  let pendingPersistBeforeHydrate = false;
  const readyPromise = persistence.load().then((storedRecords) => {
    mergeRecords(storedRecords);
    hydrated = true;
    const pruned = prune();
    if (pruned || pendingPersistBeforeHydrate) {
      pendingPersistBeforeHydrate = false;
      void persist();
    }
  });

  function configure(nextConfig = {}) {
    config = normalizeRequestConfig(nextConfig);
    maxEntries = config.maxEntries;
    if (prune({ applyCurrentPolicy: config.prune.applyCurrentPolicy })) void persist();
    return getConfig();
  }

  function getConfig() {
    return { ...config, methods: [...config.methods] };
  }

  function recordBeforeRequest(details, pageUrl) {
    if (!requestMatchesConfig(details, config)) return null;
    const capture = resolveRequestCapture(details, config);
    const requestUrl = safeString(details.url);
    const timeMs = now();
    const requestId = safeString(details.requestId) || `generated-${++generatedId}`;
    const record = {
      requestId,
      timeMs,
      timestamp: new Date(timeMs).toISOString(),
      tabId: normalizeTabId(details.tabId),
      pageUrl: firstString(pageUrl, details.documentUrl, details.originUrl, details.initiator),
      method: String(details.method || "").toUpperCase(),
      requestUrl,
      requestBodyKeys: config.captureBodyKeys ? extractRequestBodyKeys(details.requestBody) : [],
      bodyShape: capture.level === "body-shape" || capture.level === "safe-hints"
        ? extractRequestBodyShape(details.requestBody)
        : [],
      safeHints: capture.level === "safe-hints"
        ? extractSafeRequestHints(details.requestBody, capture.safeHintKeys, {
          maxValueBytes: capture.safeHintMaxValueBytes,
        })
        : {},
      requestBody: config.capturePayload
        ? extractSmallRequestPayload(details.requestBody, {
          maxValueBytes: capture.safeHintMaxValueBytes,
        })
        : undefined,
      responseStatus: undefined,
      responseBodyKeys: [],
      responseBody: undefined,
      errorText: undefined,
      type: safeString(details.type) || undefined,
    };

    records.push(record);
    active.set(requestId, record);
    prune();
    void persist();
    return publicRecord(record);
  }

  function completeRequest(requestId, statusCode) {
    const record = active.get(String(requestId));
    if (!record) return null;
    if (Number.isFinite(Number(statusCode))) record.responseStatus = Number(statusCode);
    active.delete(record.requestId);
    void persist();
    return publicRecord(record);
  }

  function failRequest(requestId, errorText) {
    const record = active.get(String(requestId));
    if (!record) return null;
    record.errorText = safeString(errorText).slice(0, MAX_ERROR_LENGTH) || undefined;
    active.delete(record.requestId);
    void persist();
    return publicRecord(record);
  }

  function observeCompletedRequest(details, context = {}) {
    if (!config.capturePayload || !requestMatchesConfig({
      method: details?.method,
      url: details?.requestUrl || details?.url,
      initiator: context?.pageUrl,
    }, config)) {
      return null;
    }
    const observed = normalizeObservedRequest(details, context, now());
    if (!observed) return null;
    const responseBodyKeys = extractPayloadKeys(observed.responseBody);
    const responseBody = extractSmallResponsePayload(observed.responseBody);
    if (responseBody === undefined && responseBodyKeys.length === 0) return null;
    const record = findMatchingRecord(records, observed) || createObservedRecord(`observed-${++generatedId}`, observed);
    const isNew = !records.includes(record);
    applyObservedResponse(record, observed, responseBodyKeys, responseBody);
    if (isNew) records.push(record);
    prune();
    void persist();
    return publicRecord(record);
  }

  function getRecent(query = {}) {
    if (prune()) void persist();
    const maxResults = clampInt(query.maxResults, DEFAULT_MAX_RESULTS, 1, maxEntries);
    const sinceMs = parseSince(query.since);
    const hosts = normalizeHosts(query.hosts);
    const posts = [];

    for (let i = records.length - 1; i >= 0 && posts.length < maxResults; i--) {
      const record = records[i];
      if (sinceMs !== null && record.timeMs < sinceMs) continue;
      if (hosts.length > 0 && !recordMatchesHosts(record, hosts)) continue;
      posts.push(publicRecord(record));
    }

    return { posts };
  }

  function prune(options = {}) {
    const cutoff = ttlMs === null ? null : now() - ttlMs;
    let changed = false;
    while (records.length > 0 && (
      records.length > maxEntries ||
      (cutoff !== null && records[0].timeMs < cutoff)
    )) {
      const removed = records.shift();
      active.delete(removed.requestId);
      changed = true;
    }
    if (options.applyCurrentPolicy) {
      for (let i = records.length - 1; i >= 0; i--) {
        if (recordMatchesPolicy(records[i], config)) continue;
        active.delete(records[i].requestId);
        records.splice(i, 1);
        changed = true;
      }
    }
    return changed;
  }

  function mergeRecords(storedRecords) {
    if (!Array.isArray(storedRecords) || storedRecords.length === 0) return;
    const byRequestId = new Map(storedRecords.map((record) => [record.requestId, record]));
    for (const record of records) byRequestId.set(record.requestId, record);
    records.splice(0, records.length, ...[...byRequestId.values()].sort((a, b) => a.timeMs - b.timeMs));
  }

  function persist() {
    if (!hydrated) {
      pendingPersistBeforeHydrate = true;
      return readyPromise;
    }
    return persistence.save(records, maxEntries);
  }

  return {
    configure,
    getConfig,
    recordBeforeRequest,
    completeRequest,
    failRequest,
    observeCompletedRequest,
    getRecent,
    prune,
    ready: () => readyPromise,
    flush: () => readyPromise.then(() => persistence.flush()),
  };
}

export { extractRequestBodyKeys };

function publicRecord(record) {
  const out = {
    requestId: record.requestId,
    timestamp: record.timestamp,
    tabId: record.tabId,
    pageUrl: record.pageUrl || null,
    method: record.method,
    requestUrl: record.requestUrl,
    requestBodyKeys: [...record.requestBodyKeys],
  };
  if (Array.isArray(record.bodyShape) && record.bodyShape.length > 0) out.bodyShape = [...record.bodyShape];
  if (record.safeHints && Object.keys(record.safeHints).length > 0) out.safeHints = { ...record.safeHints };
  if (record.requestBody !== undefined) out.requestBody = record.requestBody;
  if (record.responseStatus !== undefined) out.responseStatus = record.responseStatus;
  if (Array.isArray(record.responseBodyKeys)) out.responseBodyKeys = [...record.responseBodyKeys];
  if (record.responseBody !== undefined) out.responseBody = record.responseBody;
  if (record.errorText) out.errorText = record.errorText;
  if (record.type) out.type = record.type;
  return out;
}

function recordMatchesPolicy(record, config) {
  return requestMatchesConfig({
    method: record.method,
    url: record.requestUrl,
  }, config);
}

function recordMatchesHosts(record, hosts) {
  const requestHost = hostnameOf(record.requestUrl);
  const pageHost = hostnameOf(record.pageUrl);
  return hosts.some((host) => hostMatches(requestHost, host) || hostMatches(pageHost, host));
}

function normalizeHosts(hosts) {
  if (!Array.isArray(hosts)) return [];
  const out = [];
  for (const raw of hosts) {
    const host = normalizeHost(raw);
    if (host) out.push(host);
  }
  return [...new Set(out)];
}

function normalizeHost(raw) {
  const text = safeString(raw).toLowerCase();
  if (!text) return "";
  try {
    return new URL(text.includes("://") ? text : `https://${text}`).hostname.replace(/^\./, "");
  } catch {
    return text.replace(/^\./, "");
  }
}

function hostMatches(actual, expected) {
  if (!actual || !expected) return false;
  return actual === expected || actual.endsWith(`.${expected}`);
}

function hostnameOf(url) {
  try {
    return safeString(new URL(url).hostname).toLowerCase();
  } catch {
    return "";
  }
}

function firstString(...values) {
  for (const value of values) {
    const text = safeString(value);
    if (text) return text;
  }
  return null;
}

function safeString(value) {
  return typeof value === "string" ? value : "";
}

function normalizeTabId(tabId) {
  const id = Number(tabId);
  return Number.isInteger(id) && id >= 0 ? id : null;
}

function parseSince(since) {
  if (since === undefined || since === null || since === "") return null;
  const ms = since instanceof Date ? since.getTime() : Number.isFinite(Number(since)) ? Number(since) : Date.parse(String(since));
  return Number.isFinite(ms) ? ms : null;
}

function clampInt(value, fallback, min, max) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(Math.max(Math.trunc(number), min), max);
}

function normalizeTtlMs(value) {
  if (value === undefined || value === null || value === "") return null;
  return clampInt(value, 0, 1000, 7 * 24 * 60 * 60 * 1000) || null;
}
