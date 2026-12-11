import { cloudflare } from "@cloudflare/vite-plugin";
import { defineConfig, loadEnv } from "vite";
import { requireLocalPostgres } from "./scripts/env.ts";

const hyperdrivePrefix = "CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_";

export default defineConfig(({ command, mode, isPreview }) => {
  if (command === "serve" && !isPreview) {
    if (mode !== "development") throw new Error("Use development mode for local Step 18 serving.");
    const variables = loadEnv(mode, import.meta.dirname, hyperdrivePrefix);
    for (const name of ["HYPERDRIVE", "HYPERDRIVE_ENTERPRISE"]) {
      const key = hyperdrivePrefix + name;
      requireLocalPostgres(variables[key] ?? "", key);
    }
  }
  return {
    plugins: [cloudflare()],
    server: { host: "localhost", port: 8787, strictPort: true },
  };
});
