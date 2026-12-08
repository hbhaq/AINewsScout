import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import test from "node:test";
import worker from "./worker.mjs";

const origin = "https://ainewsscout.web.app";
const request = (id = "123", requestOrigin = origin, kind = "search") => new Request(`https://dispatcher.example/${kind}/${id}`, {
  method: "POST",
  headers: { Origin: requestOrigin, Authorization: "Bearer firebase-fixture" },
});
const configuration = {
  APP_ORIGIN: origin,
  FIREBASE_PROJECT: "demo-ainewsscout",
  GITHUB_REPO: "hbhaq/AINewsScout",
  GITHUB_REF: "main",
  GITHUB_INSTALLATION_ID: "101",
  GITHUB_APP_ID: "202",
  SEARCH_LIMIT: { limit: async () => ({ success: true }) },
  USER_LIMIT: { limit: async () => ({ success: true }) },
};

function pendingJob(overrides = {}) {
  const recent = new Date(Date.now() - 1000).toISOString();
  return Response.json({ fields: {
    kind: { stringValue: "search" },
    owner: { stringValue: "fixture-owner" },
    created_at: { timestampValue: recent },
    available_at: { timestampValue: recent },
    ...overrides,
  } });
}

test("rejects untrusted origins and requests Firestore does not authorize", async (t) => {
  const fetch = t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 403 }));
  assert.equal((await worker.fetch(request("123", "https://elsewhere.example"), configuration)).status, 403);
  assert.equal(fetch.mock.callCount(), 0);
  assert.equal((await worker.fetch(request(), configuration)).status, 403);
  assert.equal((await worker.fetch(request("123", origin, "sync"), configuration)).status, 403);
  assert.equal(fetch.mock.callCount(), 2);
});

test("rejects unsupported routes and requests filed as a different kind", async (t) => {
  const fetch = t.mock.method(globalThis, "fetch", async () => pendingJob());
  assert.equal((await worker.fetch(request("123", origin, "extract"), configuration)).status, 404);
  assert.equal(fetch.mock.callCount(), 0);
  assert.equal((await worker.fetch(request("123", origin, "sync"), configuration)).status, 404);
  assert.equal(fetch.mock.callCount(), 1);
});

test("leaves old, active, cancelled and repeated work to the existing queue", async (t) => {
  const replies = [
    pendingJob({ created_at: { timestampValue: "2000-01-01T00:00:00Z" } }),
    pendingJob({ available_at: { timestampValue: new Date(Date.now() + 60_000).toISOString() } }),
    pendingJob({ cancel_requested: { booleanValue: true } }),
    pendingJob(),
  ];
  const fetch = t.mock.method(globalThis, "fetch", async () => {
    assert.ok(replies.length);
    return replies.shift();
  });
  for (const status of [409, 409, 409, 429]) {
    assert.equal((await worker.fetch(request(), {
      ...configuration, SEARCH_LIMIT: { limit: async () => ({ success: false }) },
    })).status, status);
  }
  assert.equal(fetch.mock.callCount(), 4);
});

test("starts the approved workflow for both search and sync with an Actions-scoped installation token", async (t) => {
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048, privateKeyEncoding: { type: "pkcs8", format: "pem" }, publicKeyEncoding: { type: "spki", format: "pem" } });
  const dispatches = [];
  const fetch = t.mock.method(globalThis, "fetch", async (resource, init) => {
    const url = new URL(resource);
    if (url.hostname === "firestore.googleapis.com") {
      assert.equal(init.headers.Authorization, "Bearer firebase-fixture");
      assert.ok(!url.searchParams.getAll("mask.fieldPaths").includes("payload"));
      assert.match(url.pathname, /\/jobRequests\/(123|124)$/);
      return pendingJob({ kind: { stringValue: url.pathname.endsWith("/124") ? "sync" : "search" } });
    }
    if (url.pathname === "/app/installations/101/access_tokens") {
      assert.match(init.headers.Authorization, /^Bearer [^.]+\.[^.]+\.[^.]+$/);
      assert.deepEqual(JSON.parse(init.body), { repositories: ["AINewsScout"], permissions: { actions: "write" } });
      return Response.json({ token: "installation-fixture", expires_at: new Date(Date.now() + 3_600_000).toISOString() });
    }
    assert.equal(url.href, "https://api.github.com/repos/hbhaq/AINewsScout/actions/workflows/firebase-worker.yml/dispatches");
    assert.equal(init.headers.Authorization, "Bearer installation-fixture");
    dispatches.push(JSON.parse(init.body));
    return new Response(null, { status: 204 });
  });
  const env = { ...configuration, GITHUB_APP_PRIVATE_KEY: privateKey };
  for (const [id, kind] of [["123", "search"], ["124", "sync"]]) {
    const response = await worker.fetch(request(id, origin, kind), env);
    assert.equal(response.status, 202);
    assert.equal(response.headers.get("Access-Control-Allow-Origin"), origin);
  }
  assert.equal(fetch.mock.callCount(), 5);
  await worker.scheduled({ scheduledTime: Date.parse("2026-12-09T06:00:00Z") }, env);
  assert.equal(fetch.mock.callCount(), 6);
  assert.deepEqual(dispatches, [
    { ref: "main" },
    { ref: "main" },
    { ref: "main", inputs: { scheduled_at: "2026-12-09T06:00:00.000Z" } },
  ]);
});
