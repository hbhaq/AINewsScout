import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const firebase = vi.hoisted(() => {
  const tokenResult = vi.fn();
  return {
    tokenResult,
    auth: { authStateReady: async () => {}, currentUser: { uid: "test-user", getIdTokenResult: tokenResult } },
    getDoc: vi.fn(),
    setDoc: vi.fn(),
  };
});

vi.mock("firebase/app", () => ({ initializeApp: vi.fn() }));
vi.mock("firebase/auth", () => ({ getAuth: () => firebase.auth }));
vi.mock("firebase/firestore", () => ({
  getFirestore: vi.fn(),
  doc: (_db: unknown, ...path: string[]) => path.join("/"),
  getDocFromServer: firebase.getDoc,
  setDoc: firebase.setDoc,
}));

import { unlockFirebaseRole } from "../src/firebaseClient";

const denied = Object.assign(new Error("Denied"), { code: "permission-denied" });

describe("Firebase role token compatibility", () => {
  let grantedRole: string | undefined;

  beforeEach(() => {
    for (const key of ["PROJECT_ID", "API_KEY", "AUTH_DOMAIN", "APP_ID"]) {
      vi.stubEnv(`VITE_FIREBASE_${key}`, "test");
    }
    grantedRole = undefined;
    firebase.tokenResult.mockResolvedValue({
      signInProvider: "google.com",
      claims: { auth_time: 123, email: "reviewer@example.test", email_verified: true },
    });
    firebase.getDoc.mockImplementation(async (path: string) => ({
      data: () => path.startsWith("roleSessions/") && grantedRole ? { role: grantedRole } : undefined,
    }));
  });

  afterEach(() => {
    vi.resetAllMocks();
    vi.unstubAllEnvs();
  });

  it.each(["viewer", "analyst", "admin"])("redeems an unprefixed %s token for the exact matching hash", async (role) => {
    const token = "a".repeat(43);
    const digest = Buffer.from(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token))).toString("hex");
    firebase.setDoc.mockImplementation(async (_path, grant) => {
      if (grant.role !== role || grant.token_hash !== digest) throw denied;
      grantedRole = grant.role;
    });
    expect((await unlockFirebaseRole(token)).role).toBe(role);
  });

  it("keeps the prefixed token flow to one attempt", async () => {
    firebase.setDoc.mockImplementation(async (_path, grant) => { grantedRole = grant.role; });
    expect((await unlockFirebaseRole(`analyst.${"a".repeat(43)}`)).role).toBe("analyst");
    expect(firebase.setDoc).toHaveBeenCalledTimes(1);
  });

  it("rejects an unknown legacy token", async () => {
    firebase.setDoc.mockRejectedValue(denied);
    await expect(unlockFirebaseRole("z".repeat(43))).rejects.toThrow("invalid or has been revoked");
  });

  it("requires a verified Google sign-in before redeeming a legacy token", async () => {
    firebase.tokenResult.mockResolvedValue({ signInProvider: "password", claims: { email_verified: true } });
    await expect(unlockFirebaseRole("a".repeat(43))).rejects.toThrow("Sign in with Google first");
    expect(firebase.setDoc).not.toHaveBeenCalled();
  });
});
