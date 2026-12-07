const DEFAULT_MAX_PAYLOAD_BYTES = 10 * 1024;
const MAX_STORED_PAYLOAD_BYTES = 64 * 1024;
const MAX_DEPTH = 8;
const MAX_OBJECT_KEYS = 200;
const MAX_ARRAY_ITEMS = 200;
const REDACTED = "[redacted]";
const SENSITIVE_KEY_RE = /(token|cookie|secret|password|passwd|authorization|auth|credential|session|csrf|prompt|content|message|markdown|code)/i;

export function extractSmallRequestPayload(requestBody, options = {}) {
  const maxValueBytes = normalizeMaxValueBytes(options.maxValueBytes, DEFAULT_MAX_PAYLOAD_BYTES);
  const json = extractJsonPayload(requestBody?.raw, maxValueBytes);
  if (json !== undefined) return json;
  return extractFormDataPayload(requestBody?.formData, maxValueBytes);
}

export function sanitizeRequestPayload(value, options = {}) {
  const maxValueBytes = normalizeMaxValueBytes(options.maxValueBytes, MAX_STORED_PAYLOAD_BYTES);
  const sanitized = sanitizeValue(value);
  if (sanitized === undefined) return undefined;
  return byteLength(JSON.stringify(sanitized)) <= maxValueBytes ? sanitized : undefined;
}

export function extractSmallResponsePayload(value, options = {}) {
  const maxValueBytes = normalizeMaxValueBytes(options.maxValueBytes, DEFAULT_MAX_PAYLOAD_BYTES);
  const normalized = normalizeResponsePayload(value);
  if (normalized === undefined) return undefined;
  return sanitizeRequestPayload(normalized, { maxValueBytes });
}

export function extractPayloadKeys(value) {
  const normalized = normalizeResponsePayload(value);
  if (normalized === undefined) return [];
  const keys = [];
  collectKeys(normalized, "", keys, 0);
  return [...new Set(keys)].slice(0, MAX_OBJECT_KEYS);
}

function extractJsonPayload(rawParts, maxValueBytes) {
  if (!Array.isArray(rawParts)) return undefined;
  const values = [];
  let totalBytes = 0;
  for (const part of rawParts) {
    const bytes = part?.bytes;
    totalBytes += bytesLength(bytes);
    if (totalBytes > maxValueBytes) return undefined;
    const text = bytesToText(bytes).trim();
    if (!text || !/^[\[{]/.test(text)) continue;
    try {
      values.push(JSON.parse(text));
    } catch (_) {}
  }
  if (values.length !== 1) return undefined;
  return sanitizeRequestPayload(values[0], { maxValueBytes });
}

function extractFormDataPayload(formData, maxValueBytes) {
  if (!formData || typeof formData !== "object" || Array.isArray(formData)) return undefined;
  const out = {};
  for (const [rawKey, rawValue] of Object.entries(formData).slice(0, MAX_OBJECT_KEYS)) {
    const key = sanitizeKey(rawKey);
    if (!key) continue;
    if (isSensitiveKey(key)) {
      out[key] = REDACTED;
      continue;
    }
    const value = Array.isArray(rawValue) && rawValue.length === 1 ? rawValue[0] : rawValue;
    const sanitized = sanitizeValue(value, key);
    if (sanitized !== undefined) out[key] = sanitized;
  }
  return sanitizeRequestPayload(out, { maxValueBytes });
}

function normalizeResponsePayload(value) {
  if (value === null) return null;
  if (typeof value === "boolean") return value;
  if (typeof value === "number") return Number.isFinite(value) ? value : undefined;
  if (typeof value === "string") {
    const text = value.trim();
    if (!text || !/^[\[{]/.test(text)) return undefined;
    try {
      return JSON.parse(text);
    } catch {
      return undefined;
    }
  }
  if (Array.isArray(value)) return value;
  return value && typeof value === "object" ? value : undefined;
}

function sanitizeValue(value, key = "", depth = 0) {
  if (key && isSensitiveKey(key)) return REDACTED;
  if (value === null) return null;
  if (typeof value === "boolean" || typeof value === "string") return value;
  if (typeof value === "number") return Number.isFinite(value) ? value : undefined;
  if (depth >= MAX_DEPTH) return undefined;
  if (Array.isArray(value)) {
    const items = [];
    for (const item of value.slice(0, MAX_ARRAY_ITEMS)) {
      const sanitized = sanitizeValue(item, "", depth + 1);
      if (sanitized === undefined) return undefined;
      items.push(sanitized);
    }
    return items;
  }
  if (!value || typeof value !== "object") return undefined;
  const out = {};
  for (const [rawKey, childValue] of Object.entries(value).slice(0, MAX_OBJECT_KEYS)) {
    const childKey = sanitizeKey(rawKey);
    if (!childKey) continue;
    const sanitized = sanitizeValue(childValue, childKey, depth + 1);
    if (sanitized !== undefined) out[childKey] = sanitized;
  }
  return out;
}

function collectKeys(value, prefix, keys, depth) {
  if (depth >= MAX_DEPTH) return;
  if (Array.isArray(value)) {
    const first = value.find((item) => item !== null && typeof item === "object");
    if (!first) return;
    collectKeys(first, `${prefix}[]`, keys, depth + 1);
    return;
  }
  if (!value || typeof value !== "object") return;
  for (const [rawKey, childValue] of Object.entries(value).slice(0, MAX_OBJECT_KEYS)) {
    const key = sanitizeKey(rawKey);
    if (!key) continue;
    const path = prefix ? `${prefix}.${key}` : key;
    keys.push(path);
    collectKeys(childValue, path, keys, depth + 1);
  }
}

function normalizeMaxValueBytes(value, fallback) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0
    ? Math.min(Math.trunc(number), MAX_STORED_PAYLOAD_BYTES)
    : fallback;
}

function sanitizeKey(rawKey) {
  return String(rawKey || "").replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 120);
}

function isSensitiveKey(key) {
  return SENSITIVE_KEY_RE.test(key);
}

function byteLength(value) {
  return new TextEncoder().encode(String(value)).byteLength;
}

function bytesLength(bytes) {
  if (!bytes) return 0;
  if (typeof bytes === "string") return byteLength(bytes);
  if (bytes instanceof ArrayBuffer) return bytes.byteLength;
  if (ArrayBuffer.isView(bytes)) return bytes.byteLength;
  if (Array.isArray(bytes)) return bytes.length;
  return 0;
}

function bytesToText(bytes) {
  if (!bytes) return "";
  if (typeof bytes === "string") return bytes;
  try {
    const view = toUint8Array(bytes);
    return view ? new TextDecoder("utf-8").decode(view) : "";
  } catch {
    return "";
  }
}

function toUint8Array(bytes) {
  if (bytes instanceof Uint8Array) return bytes;
  if (bytes instanceof ArrayBuffer) return new Uint8Array(bytes);
  if (ArrayBuffer.isView(bytes)) return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (Array.isArray(bytes)) return Uint8Array.from(bytes);
  return null;
}
