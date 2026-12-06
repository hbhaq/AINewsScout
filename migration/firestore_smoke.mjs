import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";

const requireSdk = createRequire(new URL("../frontend/package.json", import.meta.url));
const { initializeApp, deleteApp } = requireSdk("firebase/app");
const { connectAuthEmulator, createUserWithEmailAndPassword, getAuth, GoogleAuthProvider, signInWithCredential, signOut } = requireSdk("firebase/auth");
const {
  collection, connectFirestoreEmulator, deleteDoc, doc, getDoc, getDocFromServer, getDocs, getFirestore, limit,
  onSnapshot, or, orderBy, query, serverTimestamp, setDoc, updateDoc, where,
} = requireSdk("firebase/firestore");

const projectId = "demo-ainewsscout";
const apps = [];

function connect(name) {
  const app = initializeApp({ projectId, apiKey: "demo-api-key" }, name);
  apps.push(app);
  const auth = getAuth(app);
  connectAuthEmulator(auth, "http://127.0.0.1:9099", { disableWarnings: true });
  const db = getFirestore(app);
  connectFirestoreEmulator(db, "127.0.0.1", 8080);
  return { auth, db };
}

async function account(name) {
  const client = connect(name);
  const mockIdToken = JSON.stringify({
    sub: `scout-${name}`, email: `${name}@example.test`, email_verified: true,
  });
  const credential = GoogleAuthProvider.credential(mockIdToken);
  const { user } = await signInWithCredential(client.auth, credential);
  const session = await user.getIdTokenResult();
  assert.equal(session.signInProvider, "google.com");
  assert.equal(session.claims.email_verified, true);
  return { ...client, uid: user.uid, email: session.claims.email, authTime: session.claims.auth_time, credential };
}

const digest = (text) => createHash("sha256").update(text).digest("hex");
const grant = (client) => doc(client.db, "roleSessions", client.uid, "grants", String(client.authTime));

function unlock(client, role, value = `${role}.${role[0].repeat(43)}`) {
  return setDoc(grant(client), { role, token_hash: digest(value) });
}

const denied = (action) => assert.rejects(action, { code: "permission-denied" });
const item = (client) => doc(client.db, "candidates/1");

async function main() {
  const anon = connect("anonymous");
  const [unassigned, viewer, analyst, admin] = await Promise.all(
    ["unassigned", "viewer", "analyst", "admin"].map(account),
  );
  await denied(() => getDoc(item(anon)));
  await denied(() => getDoc(item(unassigned)));
  await denied(() => getDoc(item(viewer)));
  await denied(() => unlock(viewer, "viewer", "invalid token"));
  await denied(() => unlock(viewer, "admin", `viewer.${"v".repeat(43)}`));
  await denied(() => getDoc(doc(analyst.db, grant(viewer).path)));
  await denied(() => getDoc(doc(viewer.db, "roleTokens", digest(`viewer.${"v".repeat(43)}`))));
  const passwordOnly = connect("password-only");
  const { user } = await createUserWithEmailAndPassword(passwordOnly.auth, "password-only@example.test", "fixture-password");
  const authTime = (await user.getIdTokenResult()).claims.auth_time;
  await denied(() => unlock({ ...passwordOnly, uid: user.uid, authTime }, "viewer"));
  await Promise.all([[viewer, "viewer"], [analyst, "analyst"], [admin, "admin"]].map(([client, role]) => unlock(client, role)));
  assert.equal((await getDoc(grant(viewer))).data().role, "viewer");
  await denied(() => setDoc(doc(viewer.db, "roleSessions", viewer.uid, "grants", String(viewer.authTime + 1)), {
    role: "viewer", token_hash: digest(`viewer.${"v".repeat(43)}`),
  }));
  assert.equal((await getDoc(item(viewer))).data().topic, "Fixture candidate 01");
  const candidates = collection(viewer.db, "candidates");
  const oldest = new Date(Date.now() - 19 * 86_400_000).toISOString().slice(0, 10);
  const firstPage = await getDocs(query(candidates, orderBy("tag_rank"), orderBy("date_iso", "desc"),
    orderBy("topic"), limit(50)));
  assert.equal(firstPage.docs.some((record) => record.id === "20"), false);
  const dateMatches = await getDocs(query(candidates, where("date_iso", ">=", oldest),
    where("date_iso", "<=", oldest), orderBy("date_iso", "desc"), limit(50)));
  assert.deepEqual(dateMatches.docs.map((record) => record.id).sort(), ["20", "40"]);
  const marked = await getDocs(query(candidates, or(where("important", "==", true), where("shortlisted", "==", true))));
  assert.deepEqual(marked.docs.map((record) => record.id).sort(), ["2", "20", "3"]);
  assert.match((await getDoc(doc(viewer.db, "emails/1/bodyChunks/0"))).data().text, /dataset guide/);
  await denied(() => updateDoc(item(viewer), { notes: "Viewer edit" }));
  await denied(() => updateDoc(item(analyst), { topic: "Unauthorized replacement" }));
  await denied(() => updateDoc(item(analyst), { category_id: 999999 }));
  await denied(() => updateDoc(item(analyst), { important: true, processed: true }));
  await denied(() => getDoc(doc(analyst.db, "llmLogs/1")));
  assert.equal((await getDoc(doc(admin.db, "llmLogs/1"))).data().model, "fixture");
  await denied(() => setDoc(doc(admin.db, "jobs/23"), { owner: admin.uid, status: "done" }));

  const seenInViewer = new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      stop();
      reject(new Error("Viewer did not receive the analyst's review update."));
    }, 5000);
    const stop = onSnapshot(item(viewer), (record) => {
      if (record.data()?.notes === "Shared via Firestore") {
        clearTimeout(timer);
        stop();
        resolve(record.data());
      }
    }, reject);
  });
  await updateDoc(item(analyst), {
    notes: "Shared via Firestore", category_id: 2, important: true, processed: true, marked_at: serverTimestamp(),
  });
  const updated = await seenInViewer;
  assert.equal(updated.category_id, 2);
  assert.equal(updated.important, true);
  assert.ok(updated.marked_at);
  await updateDoc(item(analyst), { shortlisted: true });
  await updateDoc(item(analyst), { important: false });
  assert.ok((await getDoc(item(analyst))).data().marked_at.isEqual(updated.marked_at));
  await updateDoc(item(analyst), { shortlisted: false, processed: false, marked_at: null });
  assert.equal((await getDoc(item(analyst))).data().marked_at, null);
  const today = new Date().toISOString().slice(0, 10);
  const priorDay = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
  const enqueue = async (client, id, kind, payload) => {
    const { role, token_hash } = (await getDoc(grant(client))).data();
    return setDoc(doc(client.db, `jobRequests/${id}`), {
      owner: client.uid, kind, payload, auth_time: client.authTime, role, token_hash,
      created_at: serverTimestamp(), available_at: serverTimestamp(),
    });
  };
  await denied(() => enqueue(viewer, 8001, "sync", {}));
  await denied(() => enqueue(analyst, 8001, "ingest", {
    target: "probe", source: "text", value: "Example probe", probe_date: today,
  }));
  await enqueue(viewer, 8001, "search", {
    question: "What relates to the evaluation example?", date_from: priorDay, date_to: today,
  });
  for (const id of [8002, 8003]) {
    await enqueue(analyst, id, "keep", {
      search_id: 1, hit_id: 1, tag: "STRONG CANDIDATE", category_id: 1,
      notes: "Keep fixture finding", important: true, shortlisted: false,
    });
  }
  await enqueue(viewer, 8004, "search", {
    question: "Find the evaluation example.", date_from: priorDay, date_to: today,
  });
  await denied(() => updateDoc(doc(viewer.db, "jobRequests/8004"), { cancel_requested: true }));
  await denied(() => updateDoc(doc(analyst.db, "jobRequests/8004"), { cancel_requested: true, kind: "sync" }));
  await updateDoc(doc(analyst.db, "jobRequests/8004"), { cancel_requested: true });
  await denied(() => updateDoc(doc(viewer.db, "searches/1"), { archived: true }));
  await updateDoc(doc(analyst.db, "searches/1"), { archived: true });
  assert.equal((await getDoc(doc(viewer.db, "searches/1"))).data().archived, true);
  await enqueue(analyst, 8005, "sync", {});
  await enqueue(analyst, 8006, "sync", {});

  const access = (client, email) => doc(client.db, "roleAssignments", email);
  const assign = (client, email, role) => setDoc(access(client, email), {
    role, updated_at: serverTimestamp(), updated_by: client.uid,
  });
  await denied(() => assign(viewer, viewer.email, "admin"));
  await denied(() => assign(analyst, unassigned.email, "viewer"));
  await denied(() => assign(admin, admin.email, "revoked"));
  await denied(() => assign(admin, "Not-An-Email", "viewer"));
  await denied(() => getDocs(collection(viewer.db, "roleAssignments")));
  await assign(admin, unassigned.email, "viewer");
  assert.equal((await getDocs(collection(admin.db, "roleAssignments"))).size, 1);
  assert.equal((await getDocFromServer(access(unassigned, unassigned.email))).data().role, "viewer");
  await denied(() => getDocFromServer(access(viewer, unassigned.email)));
  await denied(() => getDocFromServer(item(unassigned)));
  await denied(() => unlock(unassigned, "admin"));
  await unlock(unassigned, "viewer");
  assert.ok((await getDocFromServer(item(unassigned))).exists());
  await assign(admin, unassigned.email, "analyst");
  await denied(() => getDocFromServer(item(unassigned)));
  await denied(() => unlock(unassigned, "viewer"));
  await unlock(unassigned, "analyst");
  const draft = { question: "Verify revocation of queued work.", date_from: priorDay, date_to: today };
  await enqueue(unassigned, 8007, "search", draft);
  await assign(admin, unassigned.email, "revoked");
  await denied(() => getDocFromServer(item(unassigned)));
  await denied(() => unlock(unassigned, "analyst"));
  await denied(() => deleteDoc(access(admin, unassigned.email)));

  await deleteDoc(grant(analyst));
  await signOut(analyst.auth);
  await new Promise((resolve) => setTimeout(resolve, 1100));
  const { user: signedInAgain } = await signInWithCredential(analyst.auth, analyst.credential);
  assert.ok((await signedInAgain.getIdTokenResult()).claims.auth_time > analyst.authTime);
  await denied(() => getDoc(item(analyst)));
  const revoked = digest(`admin.${"a".repeat(43)}`);
  const result = await fetch(`http://127.0.0.1:8080/v1/projects/${projectId}/databases/(default)/documents/roleTokens/${revoked}`, {
    method: "DELETE", headers: { authorization: "Bearer owner" },
  });
  assert.equal(result.ok, true, await result.text());
  await denied(() => getDoc(doc(admin.db, "llmLogs/1")));
  console.log("Verified token sign-in, email role assignment and revocation, review and search permissions, and date and marked queries.");
}

try {
  await main();
} finally {
  await Promise.all(apps.map(deleteApp));
}
