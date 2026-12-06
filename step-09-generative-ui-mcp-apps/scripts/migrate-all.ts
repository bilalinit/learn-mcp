import path from "node:path";
import { redactConnectionStrings } from "../src/db/client.ts";
import { resolveAllMigrationTargets } from "./env.ts";
import {
  applyMigrationsToDatabase,
  parseMigrationCliArgs,
} from "./migrate-core.ts";

async function main(): Promise<void> {
  const options = parseMigrationCliArgs(process.argv.slice(2));
  const stepDir = path.resolve(import.meta.dirname, "..");
  const targets = resolveAllMigrationTargets(stepDir, options.target);

  for (const target of targets) {
    await applyMigrationsToDatabase({
      stepDir,
      targetLabel: target.name,
      connectionString: target.connectionString,
      targetMode: options.target,
      dryRun: options.dryRun,
      through: options.through,
    });
  }
}

main().catch((error: unknown) => {
  const msg = error instanceof Error ? error.message : String(error);
  console.error("Multi-tenant migration failed:", redactConnectionStrings(msg));
  process.exitCode = 1;
});
