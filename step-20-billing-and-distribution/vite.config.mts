import { cloudflare } from "@cloudflare/vite-plugin";
import { defineConfig, loadEnv } from "vite";
import { requireLocalDatabase } from "./scripts/env.ts";

const hyperdrivePrefix = "CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_";

export default defineConfig(({ command, mode, isPreview }) => {
  if (command === "serve" && !isPreview) {
    if (mode !== "development") {
      throw new Error("Use development mode for Step 20 serving.");
    }
    const variables = loadEnv(mode, import.meta.dirname, hyperdrivePrefix);
    const database = "step20_dev";
    for (const [name, target] of [["HYPERDRIVE", database], ["HYPERDRIVE_ENTERPRISE", `${database}_enterprise`]]) {
      const key = hyperdrivePrefix + name;
      requireLocalDatabase(variables[key] ?? "", key, target);
    }
  }
  return {
    plugins: [cloudflare()],
    server: { host: "localhost", port: 8787, strictPort: true },
  };
});
