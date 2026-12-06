import { initializeApp } from "firebase/app";
import { connectAuthEmulator, getAuth, GoogleAuthProvider, signInWithPopup, signOut } from "firebase/auth";
import { collection, connectFirestoreEmulator, deleteDoc, doc, getDocFromServer, getDocsFromServer, getFirestore, onSnapshot, serverTimestamp, setDoc } from "firebase/firestore";
import type { AuthStatus, Role } from "./api";

export const firebaseMode = import.meta.env.MODE === "firebase" || import.meta.env.MODE === "firebase-emulator";
export type AssignedRole = Exclude<Role, "locked"> | "revoked";
export type RoleAssignment = { email: string; role: AssignedRole };

function initialize() {
  const config = {
    projectId: import.meta.env.VITE_FIREBASE_PROJECT_ID,
    apiKey: import.meta.env.VITE_FIREBASE_API_KEY,
    authDomain: import.meta.env.VITE_FIREBASE_AUTH_DOMAIN,
    appId: import.meta.env.VITE_FIREBASE_APP_ID,
  };
  if (Object.values(config).some((value) => !value)) {
    throw new Error("The Firebase Hosting build is missing Firebase web app configuration.");
  }
  const emulators = import.meta.env.VITE_FIREBASE_EMULATORS === "true";
  if (emulators !== (import.meta.env.MODE === "firebase-emulator") || (emulators && !config.projectId.startsWith("demo-"))) {
    throw new Error("The Firebase emulator build requires a demo project.");
  }
  const app = initializeApp(config);
  const auth = getAuth(app);
  const db = getFirestore(app);
  if (emulators) {
    connectAuthEmulator(auth, "http://127.0.0.1:9099", { disableWarnings: true });
    connectFirestoreEmulator(db, "127.0.0.1", 8080);
  }
  return { auth, db };
}

let client: ReturnType<typeof initialize> | undefined;

export function firebaseClient() {
  return (client ??= initialize());
}

export async function googleSession() {
  const { auth, db } = firebaseClient();
  await auth.authStateReady();
  const user = auth.currentUser;
  if (!user) return null;
  const token = await user.getIdTokenResult();
  const authTime = token.claims.auth_time;
  const email = token.claims.email;
  if (token.signInProvider !== "google.com" || token.claims.email_verified !== true ||
    typeof authTime !== "number" || typeof email !== "string" || !email || email.includes("/")) {
    return null;
  }
  return { user, authTime, email: email.toLowerCase(), grant: doc(db, "roleSessions", user.uid, "grants", String(authTime)) };
}

async function assignedRole(email: string): Promise<AssignedRole | undefined> {
  const snapshot = await getDocFromServer(doc(firebaseClient().db, "roleAssignments", email));
  return snapshot.data()?.role;
}

export function watchOwnRoleAssignment(onChange: (role: AssignedRole | undefined) => void) {
  let active = true;
  let stop: (() => void) | undefined;
  void googleSession().then((session) => {
    if (!active || !session) return;
    stop = onSnapshot(doc(firebaseClient().db, "roleAssignments", session.email), (snapshot) => {
      if (!snapshot.metadata.fromCache) onChange(snapshot.data()?.role);
    }, () => undefined);
  }).catch(() => undefined);
  return () => {
    active = false;
    stop?.();
  };
}

export async function roleAssignments(): Promise<RoleAssignment[]> {
  const snapshot = await getDocsFromServer(collection(firebaseClient().db, "roleAssignments"));
  return snapshot.docs.map((entry) => ({ email: entry.id, role: entry.data().role }));
}

export async function saveRoleAssignment(input: string, role: AssignedRole): Promise<RoleAssignment> {
  const email = input.trim().toLowerCase();
  if (email.length > 254 || !/^[^@/\s]+@[^@/\s]+\.[^@/\s]+$/.test(email)) {
    throw new Error("Enter the email address for the person's Google account.");
  }
  const session = await googleSession();
  if (!session) throw new Error("Sign in with Google first.");
  if (session.email === email && role !== "admin") throw new Error("Ask another admin to change your own role.");
  await setDoc(doc(firebaseClient().db, "roleAssignments", email), {
    role, updated_at: serverTimestamp(), updated_by: session.user.uid,
  });
  return { email, role };
}

export async function firebaseAuthStatus(): Promise<AuthStatus> {
  const session = await googleSession();
  let role: Role = "locked";
  let assignment: AssignedRole | undefined;
  if (session) {
    assignment = await assignedRole(session.email);
    try {
      const candidate = (await getDocFromServer(session.grant)).data()?.role;
      if (candidate === "viewer" || candidate === "analyst" || candidate === "admin") role = candidate;
    } catch (error) {
      if ((error as { code?: string }).code !== "permission-denied") throw error;
    }
  }
  return {
    role, google_signed_in: !!session, assigned_role: assignment,
    viewer_token_set: false, analyst_token_set: false, admin_token_set: false,
  };
}

export async function signInWithGoogle() {
  const { auth } = firebaseClient();
  const provider = new GoogleAuthProvider();
  provider.setCustomParameters({ prompt: "select_account" });
  await signInWithPopup(auth, provider);
  return firebaseAuthStatus();
}

export async function unlockFirebaseRole(token: string) {
  const session = await googleSession();
  if (!session) throw new Error("Sign in with Google first.");
  const match = /^(?:(viewer|analyst|admin)\.)?[A-Za-z0-9_-]{43}$/.exec(token);
  if (!match) throw new Error("Enter a valid AINewsScout role token.");
  const namedRole = match[1];
  const assignment = await assignedRole(session.email);
  if (assignment === "revoked") throw new Error("Access for this Google account has been removed.");
  if (assignment && namedRole && assignment !== namedRole) {
    throw new Error(`Enter the ${assignment} token assigned to this Google account.`);
  }
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token));
  const tokenHash = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
  const roles = namedRole ? [namedRole] : assignment ? [assignment] : ["viewer", "analyst", "admin"];
  for (const role of roles) {
    try {
      await setDoc(session.grant, { role, token_hash: tokenHash });
      return firebaseAuthStatus();
    } catch (error) {
      if ((error as { code?: string }).code !== "permission-denied") throw error;
    }
  }
  throw new Error("This role token is invalid or has been revoked.");
}

export async function firebaseSignOut() {
  const { auth } = firebaseClient();
  const session = await googleSession();
  try {
    if (session) await deleteDoc(session.grant);
  } finally {
    await signOut(auth);
  }
}
