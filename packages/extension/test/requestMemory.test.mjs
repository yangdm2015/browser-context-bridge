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

test("request memory persists captured request payloads across extension restarts", async () => {
  const storage = createFakeStorage();
  const first = createRequestMemory({ storage, now: () => Date.UTC(2026, 5, 5, 12, 0, 0) });
  first.configure({
    enabled: true,
    methods: ["POST"],
    capturePayload: true,
    safeHintMaxValueBytes: 512,
  });

  const bytes = new TextEncoder().encode(JSON.stringify({
    name: "demo_skill",
    secret: "hidden",
  })).buffer;
  first.recordBeforeRequest({
    requestId: "persisted-payload",
    method: "POST",
    tabId: 1,
    url: "https://artifact-api.example.org/api/v1/group/create/skills",
    requestBody: { raw: [{ bytes }] },
  }, "https://skills.example.net");
  await first.flush();

  const second = createRequestMemory({ storage });
  await second.ready();

  const posts = second.getRecent({ maxResults: 10 }).posts;
  assert.deepEqual(posts[0].requestBody, {
    name: "demo_skill",
    secret: "[redacted]",
  });
  assert.equal(JSON.stringify(posts).includes("hidden"), false);
});

test("request memory enriches matching records with observed response payloads", () => {
  const memory = createRequestMemory({
    maxEntries: 10,
    now: () => Date.UTC(2026, 5, 5, 12, 0, 0),
  });
  memory.configure({
    enabled: true,
    methods: ["POST"],
    captureBodyKeys: true,
    capturePayload: true,
  });

  memory.recordBeforeRequest({
    requestId: "skill-create",
    method: "POST",
    tabId: 7,
    url: "https://cloud.example.net/api/v1/platform/api/v1/skill_namespace",
    requestBody: { formData: { name: ["t3"] } },
  }, "https://cloud.example.net");
  memory.completeRequest("skill-create", 200);
  memory.observeCompletedRequest({
    method: "POST",
    requestUrl: "https://cloud.example.net/api/v1/platform/api/v1/skill_namespace",
    responseStatus: 200,
    responseBody: {
      data: {
        skill_namespace_id: "k83df8k49j",
        name: "t3",
        token: "hidden-token",
      },
    },
    type: "fetch",
  }, {
    tabId: 7,
    pageUrl: "https://cloud.example.net",
  });

  const [post] = memory.getRecent({ maxResults: 10 }).posts;
  assert.equal(post.requestId, "skill-create");
  assert.equal(post.responseStatus, 200);
  assert.deepEqual(post.responseBody, {
    data: {
      skill_namespace_id: "k83df8k49j",
      name: "t3",
      token: "[redacted]",
    },
  });
  assert.deepEqual(post.responseBodyKeys.sort(), [
    "data",
    "data.name",
    "data.skill_namespace_id",
    "data.token",
  ].sort());
});

test("request memory persists observed response payloads across extension restarts", async () => {
  const storage = createFakeStorage();
  const first = createRequestMemory({ storage, now: () => Date.UTC(2026, 5, 5, 12, 0, 0) });
  first.configure({
    enabled: true,
    methods: ["POST"],
    capturePayload: true,
  });

  first.observeCompletedRequest({
    method: "POST",
    requestUrl: "https://cloud.example.net/api/v1/platform/api/v1/skill_namespace",
    responseStatus: 200,
    responseBody: {
      data: {
        skill_namespace_id: "k83df8k49j",
        name: "t3",
      },
    },
  }, {
    tabId: 7,
    pageUrl: "https://cloud.example.net",
  });
  await first.flush();

  const second = createRequestMemory({ storage });
  await second.ready();

  const [post] = second.getRecent({ maxResults: 10 }).posts;
  assert.deepEqual(post.responseBody, {
    data: {
      skill_namespace_id: "k83df8k49j",
      name: "t3",
    },
  });
  assert.deepEqual(post.responseBodyKeys.sort(), [
    "data",
    "data.name",
    "data.skill_namespace_id",
  ].sort());
});

test("request memory matches concurrent same-url responses by the nearest request timestamp", () => {
  let tick = Date.UTC(2026, 5, 5, 12, 0, 0);
  const memory = createRequestMemory({
    maxEntries: 10,
    now: () => tick,
  });
  memory.configure({
    enabled: true,
    methods: ["POST"],
    capturePayload: true,
  });

  memory.recordBeforeRequest({
    requestId: "request-a",
    method: "POST",
    tabId: 7,
    url: "https://cloud.example.net/api/v1/platform/api/v1/skill_namespace",
  }, "https://cloud.example.net");
  memory.completeRequest("request-a", 200);

  tick += 50;
  memory.recordBeforeRequest({
    requestId: "request-b",
    method: "POST",
    tabId: 7,
    url: "https://cloud.example.net/api/v1/platform/api/v1/skill_namespace",
  }, "https://cloud.example.net");
  memory.completeRequest("request-b", 200);

  memory.observeCompletedRequest({
    method: "POST",
    requestUrl: "https://cloud.example.net/api/v1/platform/api/v1/skill_namespace",
    responseStatus: 200,
    responseBody: { data: { name: "request-b" } },
    timestamp: tick,
  }, { tabId: 7 });

  memory.observeCompletedRequest({
    method: "POST",
    requestUrl: "https://cloud.example.net/api/v1/platform/api/v1/skill_namespace",
    responseStatus: 200,
    responseBody: { data: { name: "request-a" } },
    timestamp: tick - 50,
  }, { tabId: 7 });

  const posts = memory.getRecent({ maxResults: 10 }).posts;
  const requestA = posts.find((post) => post.requestId === "request-a");
  const requestB = posts.find((post) => post.requestId === "request-b");
  assert.deepEqual(requestA.responseBody, { data: { name: "request-a" } });
  assert.deepEqual(requestB.responseBody, { data: { name: "request-b" } });
});

test("request memory matches slow observed responses back to the original record", () => {
  let tick = Date.UTC(2026, 5, 5, 12, 0, 0);
  const memory = createRequestMemory({
    maxEntries: 10,
    now: () => tick,
  });
  memory.configure({
    enabled: true,
    methods: ["POST"],
    capturePayload: true,
  });

  const startedAt = tick;
  memory.recordBeforeRequest({
    requestId: "slow-request",
    method: "POST",
    tabId: 7,
    url: "https://cloud.example.net/api/v1/platform/api/v1/skill_namespace",
  }, "https://cloud.example.net");

  tick += 60_000;
  memory.completeRequest("slow-request", 200);
  memory.observeCompletedRequest({
    method: "POST",
    requestUrl: "https://cloud.example.net/api/v1/platform/api/v1/skill_namespace",
    responseStatus: 200,
    responseBody: { data: { name: "slow-request" } },
    timestamp: startedAt,
  }, { tabId: 7 });

  const posts = memory.getRecent({ maxResults: 10 }).posts;
  assert.equal(posts.length, 1);
  assert.equal(posts[0].requestId, "slow-request");
  assert.deepEqual(posts[0].responseBody, { data: { name: "slow-request" } });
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

test("request memory records small JSON payloads when payload capture is enabled", () => {
  const memory = createRequestMemory({
    maxEntries: 10,
    now: () => Date.UTC(2026, 5, 5, 12, 0, 0),
  });
  const config = memory.configure({
    enabled: true,
    methods: ["POST"],
    captureBodyKeys: true,
    capturePayload: true,
    safeHintMaxValueBytes: 512,
  });
  assert.equal(config.capturePayload, true);

  const bytes = new TextEncoder().encode(JSON.stringify({
    name: "demo_skill",
    name_zh: "演示技能",
    repository: "skills.example.org/alice/demo",
    owner_maintainers: [{
      maintainer: "alice",
      token: "secret-token",
    }],
    authToken: "top-secret",
  })).buffer;

  memory.recordBeforeRequest({
    requestId: "payload-json",
    method: "POST",
    tabId: 7,
    type: "xmlhttprequest",
    url: "https://artifact-api.example.org/api/v1/group/create/skills",
    requestBody: { raw: [{ bytes }] },
  }, "https://skills.example.net");

  const [post] = memory.getRecent({ maxResults: 10 }).posts;
  assert.deepEqual(post.requestBody, {
    name: "demo_skill",
    name_zh: "演示技能",
    repository: "skills.example.org/alice/demo",
    owner_maintainers: [{
      maintainer: "alice",
      token: "[redacted]",
    }],
    authToken: "[redacted]",
  });
  assert.equal(JSON.stringify(post).includes("top-secret"), false);
});

test("request memory does not record payloads over the byte limit", () => {
  const memory = createRequestMemory({
    maxEntries: 10,
    now: () => Date.UTC(2026, 5, 5, 12, 0, 0),
  });
  memory.configure({
    enabled: true,
    methods: ["POST"],
    capturePayload: true,
    safeHintMaxValueBytes: 64,
  });

  const bytes = new TextEncoder().encode(JSON.stringify({
    description: "x".repeat(256),
  })).buffer;

  memory.recordBeforeRequest({
    requestId: "payload-large",
    method: "POST",
    tabId: 7,
    url: "https://artifact-api.example.org/api/v1/group/create/skills",
    requestBody: { raw: [{ bytes }] },
  }, "https://skills.example.net");

  const [post] = memory.getRecent({ maxResults: 10 }).posts;
  assert.equal("requestBody" in post, false);
});

test("request memory records only allowlisted safe hints below the byte limit", () => {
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
      match: { host: "api.example.com", pathPrefix: "/explore/" },
      level: "safe-hints",
      safeHintKeys: ["urls", "title", "password", "largeUrls"],
      safeHintMaxValueBytes: 80,
    }],
  });

  const bytes = new TextEncoder().encode(JSON.stringify({
    urls: ["https://app.example.com/a", "https://app.example.com/b"],
    title: "Explore routes",
    password: "should-not-appear",
    largeUrls: ["https://app.example.com/" + "x".repeat(120)],
  })).buffer;

  memory.recordBeforeRequest({
    requestId: "safe-hints-size",
    method: "POST",
    tabId: 7,
    url: "https://api.example.com/explore/start",
    requestBody: { raw: [{ bytes }] },
  }, "https://app.example.com/explore");

  const [post] = memory.getRecent({ maxResults: 10 }).posts;
  assert.deepEqual(post.safeHints, {
    title: "Explore routes",
    urls: ["https://app.example.com/a", "https://app.example.com/b"],
  });
  assert.equal(JSON.stringify(post).includes("should-not-appear"), false);
  assert.equal("largeUrls" in post.safeHints, false);
  assert.equal(JSON.stringify(post.safeHints).includes("xxxxxxxx"), false);
});

test("request memory defaults safe hint values to a 10KB byte limit", () => {
  const memory = createRequestMemory({
    maxEntries: 10,
    now: () => Date.UTC(2026, 5, 5, 12, 0, 0),
  });
  memory.configure({
    enabled: true,
    methods: ["POST"],
    captureBodyKeys: true,
    captureLevel: "safe-hints",
    safeHintKeys: ["url", "largeUrl"],
  });

  const bytes = new TextEncoder().encode(JSON.stringify({
    url: "https://app.example.com/" + "a".repeat(9000),
    largeUrl: "https://app.example.com/" + "b".repeat(11_000),
  })).buffer;

  memory.recordBeforeRequest({
    requestId: "safe-hints-default-limit",
    method: "POST",
    tabId: 7,
    url: "https://api.example.com/explore/start",
    requestBody: { raw: [{ bytes }] },
  }, "https://app.example.com/explore");

  const [post] = memory.getRecent({ maxResults: 10 }).posts;
  assert.equal(post.safeHints.url.startsWith("https://app.example.com/"), true);
  assert.equal("largeUrl" in post.safeHints, false);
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
