import { defineConfig, loadEnv } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig(({ command, mode }) => {
  if (command === "build" && mode === "firebase") {
    const env = loadEnv(mode, process.cwd(), "VITE_FIREBASE_");
    const required = ["PROJECT_ID", "API_KEY", "AUTH_DOMAIN", "APP_ID"];
    if (required.some((key) => !env[`VITE_FIREBASE_${key}`])) {
      throw new Error("Set the Firebase web configuration in frontend/.env.firebase.local before deploying.");
    }
    if (env.VITE_FIREBASE_PROJECT_ID.startsWith("demo-") || env.VITE_FIREBASE_EMULATORS === "true") {
      throw new Error("Firebase Hosting requires a real project and emulator mode disabled.");
    }
  }
  return {
    plugins: [react()],
    server: {
      host: "127.0.0.1",
      port: 5173,
      proxy: {
        "/api": {
          target: "http://127.0.0.1:8000",
          changeOrigin: true,
        },
      },
    },
  };
});
