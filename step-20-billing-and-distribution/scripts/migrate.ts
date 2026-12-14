import path from "node:path";
import { redactConnectionStrings } from "../src/db/client.ts";
import { resolveScriptDatabaseUrl } from "./env.ts";
import {
  applyMigrationsToDatabase,
  parseMigrationCliArgs,
} from "./migrate-core.ts";

async function main(): Promise<void> {
  const options = parseMigrationCliArgs(process.argv.slice(2));
  const stepDir = path.resolve(import.meta.dirname, "..");
  const connectionString = resolveScriptDatabaseUrl(stepDir, {
    script: "migrate",
    target: options.target,
  });

  await applyMigrationsToDatabase({
    stepDir,
    targetLabel: `${options.target}:shared`,
    connectionString,
    targetMode: options.target,
    dryRun: options.dryRun,
    through: options.through,
  });
}

main().catch((error: unknown) => {
  const msg = error instanceof Error ? error.message : String(error);
  console.error("Migration failed:", redactConnectionStrings(msg));
  process.exitCode = 1;
});
