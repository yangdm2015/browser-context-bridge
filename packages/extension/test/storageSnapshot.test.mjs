import test from "node:test";
import assert from "node:assert/strict";

import {
  createStorageSnapshotReader,
  sanitizeRequestHeaders,
} from "../src/storageSnapshot.mjs";

function createFakeChrome() {
  const calls = [];
  return {
    calls,
    tabs: {
      async query() {
        return [
          { id: 1, url: "https://other.example.com/" },
          { id: 7, url: "https://example.com/app/dashboard" },
        ];
      },
    },
    scripting: {
      async executeScript({ target, func }) {
        calls.push({ tabId: target.tabId });
        assert.equal(target.tabId, 7);
        assert.equal(typeof func, "function");
        return [{
          result: {
            localStorage: { local_token: "abc" },
            sessionStorage: { session_nonce: "xyz" },
            userAgent: "Chrome User Agent",
            language: "zh-CN",
            languages: ["zh-CN", "en-US"],
          },
        }];
      },
    },
  };
}

test("reads storage, UA, languages, and safe request headers for a matching origin tab", async () => {
  const fakeChrome = createFakeChrome();
  const reader = createStorageSnapshotReader(fakeChrome);

  reader.recordBeforeSendHeaders({
    tabId: 7,
    url: "https://example.com/app/data",
    requestHeaders: [
      { name: "Cookie", value: "sid=sample-session" },
      { name: "User-Agent", value: "Chrome User Agent" },
      { name: "X-Context-Bridge", value: "1" },
      { name: "Authorization", value: "Bearer sample-access" },
    ],
  });

  const snapshot = await reader.readForUrl("https://example.com/app");

  assert.deepEqual(snapshot, {
    found: true,
    url: "https://example.com/app/dashboard",
    localStorage: { local_token: "abc" },
    sessionStorage: { session_nonce: "xyz" },
    userAgent: "Chrome User Agent",
    language: "zh-CN",
    languages: ["zh-CN", "en-US"],
    headers: {
      "X-Context-Bridge": "1",
      Authorization: "Bearer sample-access",
    },
  });
});

test("returns not found when no same-origin tab is available", async () => {
  const reader = createStorageSnapshotReader({
    tabs: { query: async () => [{ id: 2, url: "https://other.example.com/" }] },
    scripting: { executeScript: async () => [] },
  });

  assert.deepEqual(await reader.readForUrl("https://example.com/app"), {
    found: false,
    reason: "no-matching-tab",
  });
});

test("sanitizes browser-managed request headers", () => {
  assert.deepEqual(
    sanitizeRequestHeaders([
      { name: "Host", value: "example.com" },
      { name: "Cookie", value: "sid=sample-session" },
      { name: "Content-Length", value: "10" },
      { name: "X-Context-Bridge", value: "1" },
    ]),
    { "X-Context-Bridge": "1" },
  );
});
