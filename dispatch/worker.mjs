const GITHUB_API = "https://api.github.com";
const encoder = new TextEncoder();
const pendingWindowMs = 10 * 60_000;
let installationToken;

function base64url(bytes) {
  return btoa(String.fromCharCode(...bytes)).replace(/=/g, "").replace(/\+/g, "-").replace(/\//g, "_");
}

async function githubInstallationToken(env) {
  const now = Math.floor(Date.now() / 1000);
  if (installationToken && installationToken.expires > Date.now() + 60_000) {
    return installationToken.value;
  }
  const encodedKey = env.GITHUB_APP_PRIVATE_KEY.replace(/-----[^-]+-----|\s/g, "");
  const privateKey = Uint8Array.from(atob(encodedKey), (character) => character.charCodeAt(0));
  const key = await crypto.subtle.importKey("pkcs8", privateKey, {
    name: "RSASSA-PKCS1-v1_5", hash: "SHA-256",
  }, false, ["sign"]);
  const header = base64url(encoder.encode(JSON.stringify({ alg: "RS256", typ: "JWT" })));
  const payload = base64url(encoder.encode(JSON.stringify({
    iss: env.GITHUB_APP_ID, iat: now - 60, exp: now + 5 * 60,
  })));
  const message = `${header}.${payload}`;
  const signature = new Uint8Array(await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, encoder.encode(message)));
  const response = await githubPost(
    `/app/installations/${env.GITHUB_INSTALLATION_ID}/access_tokens`,
    `${message}.${base64url(signature)}`,
    { repositories: [env.GITHUB_REPO.split("/")[1]], permissions: { actions: "write" } },
  );
  if (!response.ok) {
    console.warn("GitHub installation token rejected", response.status);
    throw new Error("GitHub rejected the app installation.");
  }
  const { token, expires_at: expiresAt } = await response.json();
  if (!token || !expiresAt) throw new Error("GitHub returned no installation token.");
  installationToken = { value: token, expires: Date.parse(expiresAt) };
  return token;
}

function githubPost(path, token, body) {
  return fetch(GITHUB_API + path, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/vnd.github+json",
      "Content-Type": "application/json",
      "X-GitHub-Api-Version": "2026-03-10",
      "User-Agent": "AINewsScout GitHub Actions dispatcher",
    },
    body: JSON.stringify(body),
    redirect: "error",
    signal: AbortSignal.timeout(4000),
  });
}

async function dispatchPendingJob(request, env) {
  const match = /^\/(search|sync)\/([1-9]\d{0,15})$/.exec(new URL(request.url).pathname);
  const token = request.headers.get("authorization");
  if (!match) return 404;
  if (!token?.startsWith("Bearer ")) return 401;
  const [, kind, id] = match;
  const url = new URL(`https://firestore.googleapis.com/v1/projects/${env.FIREBASE_PROJECT}/databases/(default)/documents/jobRequests/${id}`);
  for (const field of ["kind", "owner", "created_at", "available_at", "cancel_requested"]) {
    url.searchParams.append("mask.fieldPaths", field);
  }
  // Firestore Rules check session and ownership. Only reviewers can create sync requests.
  const job = await fetch(url, {
    headers: { Authorization: token }, redirect: "error", signal: AbortSignal.timeout(4000),
  });
  if (job.status === 404) return 404;
  if (job.status === 401 || job.status === 403) return 403;
  if (!job.ok) {
    console.warn("Firestore job check failed", job.status);
    return 503;
  }
  const { fields } = await job.json();
  if (fields?.kind?.stringValue !== kind || !fields.owner?.stringValue) return 404;
  const age = Date.now() - Date.parse(fields.created_at?.timestampValue);
  const available = Date.parse(fields.available_at?.timestampValue);
  if (!(age >= 0 && age <= pendingWindowMs && available <= Date.now()) ||
      fields.cancel_requested?.booleanValue) return 409;

  if (!(await env.SEARCH_LIMIT.limit({ key: id })).success) return 429;
  if (!(await env.USER_LIMIT.limit({ key: fields.owner.stringValue })).success) return 429;
  return await dispatchWorkflow(env, { ref: env.GITHUB_REF }) ? 202 : 503;
}

async function dispatchWorkflow(env, body) {
  const credential = await githubInstallationToken(env);
  const response = await githubPost(
    `/repos/${env.GITHUB_REPO}/actions/workflows/firebase-worker.yml/dispatches`,
    credential,
    body,
  );
  if (!response.ok) {
    console.warn("GitHub workflow dispatch failed", response.status);
  }
  return response.ok;
}

export default {
  async scheduled(event, env) {
    const scheduledAt = new Date(event.scheduledTime).toISOString();
    const dispatched = await dispatchWorkflow(env, {
      ref: env.GITHUB_REF,
      inputs: { scheduled_at: scheduledAt },
    });
    if (!dispatched) throw new Error("Scheduled inbox dispatch failed.");
    console.log("Scheduled inbox dispatch accepted", scheduledAt);
  },

  async fetch(request, env) {
    const origin = request.headers.get("origin");
    if (origin !== env.APP_ORIGIN) return new Response(null, { status: 403 });
    const headers = {
      "Access-Control-Allow-Origin": origin,
      "Access-Control-Allow-Methods": "POST, OPTIONS",
      "Access-Control-Allow-Headers": "Authorization",
      "Cache-Control": "no-store",
      Vary: "Origin",
    };
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers });
    if (request.method !== "POST") return new Response(null, { status: 405, headers });
    try {
      const status = await dispatchPendingJob(request, env);
      console.log("Job dispatch", { kind: new URL(request.url).pathname.split("/")[1], status });
      return new Response(null, { status, headers });
    } catch (error) {
      console.warn("Worker dispatch failed", error instanceof Error ? error.name : "Unknown error");
      return new Response(null, { status: 503, headers });
    }
  },
};
