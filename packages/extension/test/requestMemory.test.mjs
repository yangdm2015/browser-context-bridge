import test from "node:test";
import assert from "node:assert/strict";

import {
  createRequestMemory,
  extractRequestBodyKeys,
} from "../src/requestMemory.mjs";

test("request memory is disabled until explicitly configured", () => {
  const memory = createRequestMemory({
    maxEntries: 10,
    now: () => Date.UTC(2026, 5, 5, 12, 0, 0),
  });

  const ignored = memory.recordBeforeRequest({
    requestId: "post-1",
    method: "POST",
    tabId: 1,
    url: "https://api.example.com/projects/create",
  });

  assert.equal(ignored, null);
});

test("request memory records sanitized summaries after configuration", () => {
  const memory = createRequestMemory({
    maxEntries: 10,
    now: () => Date.UTC(2026, 5, 5, 12, 0, 0),
  });
  memory.configure({
    enabled: true,
    methods: ["POST"],
    captureBodyKeys: true,
  });

  const ignored = memory.recordBeforeRequest({
    requestId: "get-1",
    method: "GET",
    tabId: 1,
    url: "https://api.example.com/list",
  });
  assert.equal(ignored, null);

  memory.recordBeforeRequest({
    requestId: "post-1",
    method: "POST",
    tabId: 7,
    type: "xmlhttprequest",
    url: "https://api.example.com/projects/create?source=ui",
    requestBody: {
      formData: {
        projectId: ["hidden-project-id"],
        name: ["hidden-name"],
      },
    },
  }, "https://app.example.com/projects");
  memory.completeRequest("post-1", 201);

  const posts = memory.getRecent({ maxResults: 10 }).posts;
  assert.equal(posts.length, 1);
  assert.equal(posts[0].method, "POST");
  assert.equal(posts[0].responseStatus, 201);
  assert.equal(posts[0].pageUrl, "https://app.example.com/projects");
  assert.deepEqual(posts[0].requestBodyKeys.sort(), ["name", "projectId"]);
  assert.equal(JSON.stringify(posts).includes("hidden-name"), false);
});

test("request memory filters configured URL prefixes", () => {
  const memory = createRequestMemory({
    maxEntries: 10,
    now: () => Date.UTC(2026, 5, 5, 12, 0, 0),
  });
  memory.configure({
    enabled: true,
    methods: ["POST"],
    excludeUrlPrefixes: ["https://private.example.com/noise/"],
  });

  assert.equal(memory.recordBeforeRequest({
    requestId: "noise",
    method: "POST",
    tabId: 1,
    url: "https://private.example.com/noise/collect",
  }), null);

  memory.recordBeforeRequest({
    requestId: "business",
    method: "POST",
    tabId: 1,
    url: "https://api.example.com/projects/create",
  });

  assert.deepEqual(memory.getRecent({ maxResults: 10 }).posts.map((post) => post.requestId), ["business"]);
});

test("request memory filters recent entries by host and since", () => {
  let tick = Date.UTC(2026, 5, 5, 12, 0, 0);
  const memory = createRequestMemory({ maxEntries: 2, ttlMs: 60_000, now: () => tick });
  memory.configure({ enabled: true, methods: ["POST"] });

  memory.recordBeforeRequest({ requestId: "old", method: "POST", tabId: 1, url: "https://old.example.com/save" });
  tick += 1_000;
  const since = new Date(tick).toISOString();
  memory.recordBeforeRequest({ requestId: "api", method: "POST", tabId: 2, url: "https://api.work.example.com/save" });
  tick += 1_000;
  memory.recordBeforeRequest({ requestId: "other", method: "POST", tabId: 3, url: "https://other.example.net/save" });

  const posts = memory.getRecent({ since, hosts: ["work.example.com"], maxResults: 10 }).posts;
  assert.deepEqual(posts.map((post) => post.requestId), ["api"]);
});

test("request memory persists sanitized records across extension restarts", async () => {
  const storage = createFakeStorage();
  const first = createRequestMemory({ storage, now: () => Date.UTC(2026, 5, 5, 12, 0, 0) });
  first.configure({ enabled: true, methods: ["POST"], captureBodyKeys: true });

  first.recordBeforeRequest({
    requestId: "persisted",
    method: "POST",
    tabId: 1,
    url: "https://api.example.com/projects/save",
    requestBody: { formData: { name: ["hidden-name"] } },
  }, "https://app.example.com/projects");
  first.completeRequest("persisted", 200);
  await first.flush();

  const second = createRequestMemory({ storage });
  await second.ready();

  const posts = second.getRecent({ maxResults: 10 }).posts;
  assert.equal(posts.length, 1);
  assert.equal(posts[0].responseStatus, 200);
  assert.deepEqual(posts[0].requestBodyKeys, ["name"]);
  assert.equal(JSON.stringify(posts).includes("hidden-name"), false);
});

test("request memory records body shape and safe hints for matching capture rules", () => {
  const memory = createRequestMemory({
    maxEntries: 10,
    now: () => Date.UTC(2026, 5, 5, 12, 0, 0),
  });
  memory.configure({
    enabled: true,
    methods: ["POST"],
    captureBodyKeys: true,
    captureLevel: "metadata",
    captureRules: [{
      match: { host: "api.example.com", pathPrefix: "/projects/" },
      level: "safe-hints",
      safeHintKeys: ["projectId", "action", "title", "password"],
    }],
  });

  const bytes = new TextEncoder().encode(JSON.stringify({
    projectId: "proj_123456",
    action: "create",
    title: "Create onboarding flow",
    password: "should-not-appear",
    nested: { count: 3 },
  })).buffer;

  memory.recordBeforeRequest({
    requestId: "shape-1",
    method: "POST",
    tabId: 7,
    type: "xmlhttprequest",
    url: "https://api.example.com/projects/create",
    requestBody: { raw: [{ bytes }] },
  }, "https://app.example.com/projects");

  const [post] = memory.getRecent({ maxResults: 10 }).posts;
  assert.deepEqual(post.bodyShape.map((item) => item.path).sort(), [
    "action",
    "nested",
    "nested.count",
    "password",
    "projectId",
    "title",
  ].sort());
  assert.deepEqual(post.safeHints, {
    action: "create",
    projectId: "proj_123456",
    title: "Create onboarding flow",
  });
  assert.equal(JSON.stringify(post).includes("should-not-appear"), false);
});

test("request memory prunes existing records against the current policy", () => {
  const memory = createRequestMemory({
    maxEntries: 10,
    now: () => Date.UTC(2026, 5, 5, 12, 0, 0),
  });
  memory.configure({ enabled: true, methods: ["POST"] });

  memory.recordBeforeRequest({
    requestId: "noise",
    method: "POST",
    tabId: 1,
    url: "https://api.example.test/noise/",
  });
  memory.recordBeforeRequest({
    requestId: "business",
    method: "POST",
    tabId: 1,
    url: "https://api.example.com/projects/create",
  });

  memory.configure({
    enabled: true,
    methods: ["POST"],
    excludeHosts: ["api.example.test"],
    prune: { applyCurrentPolicy: true },
  });

  assert.deepEqual(memory.getRecent({ maxResults: 10 }).posts.map((post) => post.requestId), ["business"]);
});

test("extractRequestBodyKeys reads JSON raw bytes without values", () => {
  const payload = {
    accessCode: "sample-access-code",
    filter: { status: "open" },
    items: [{ id: "sample-id", title: "sample-title" }],
  };
  const bytes = new TextEncoder().encode(JSON.stringify(payload)).buffer;

  const keys = extractRequestBodyKeys({ raw: [{ bytes }] });

  assert.deepEqual(
    keys.sort(),
    ["accessCode", "filter", "filter.status", "items", "items[].id", "items[].title"].sort(),
  );
  assert.equal(keys.includes("sample-access-code"), false);
  assert.equal(keys.includes("sample-id"), false);
});

function createFakeStorage() {
  const data = {};
  return {
    async get(keys) {
      const out = {};
      for (const key of Array.isArray(keys) ? keys : [keys]) out[key] = data[key];
      return out;
    },
    async set(values) {
      Object.assign(data, values);
    },
  };
}
