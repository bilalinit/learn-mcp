import { stagingBranch } from "./neon-targets.ts";
import path from "node:path";
import pg from "pg";
import { redactConnectionStrings } from "../src/db/client.ts";
import { seedOrgFromDemo } from "../src/db/seed.ts";
import {
  describeTargetSafely,
  resolveScriptDatabaseUrl,
} from "./env.ts";

const { Client } = pg;

type SeedTarget = "dev" | "test" | "staging";

interface SeedCliOptions {
  orgId: string;
  target: SeedTarget;
}

export function parseSeedArgs(argv: string[]): SeedCliOptions {
  let orgId = "";
  let target: SeedTarget | undefined;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if ((arg === "--target" || arg === "--test") && target !== undefined) {
      throw new Error("Specify only one seed target.");
    }
    if (arg === "--org-id") {
      if (orgId) throw new Error("Specify only one company.");
      const value = argv[i + 1]?.trim() ?? "";
      if (!value || value.startsWith("--")) {
        throw new Error("--org-id requires a non-empty company ID (from who_am_i).");
      }
      orgId = value;
      i += 1;
      continue;
    }
    if (arg === "--target") {
      const value = argv[i + 1];
      if (value !== "dev" && value !== "test" && value !== "staging") {
        throw new Error(`Invalid --target "${value ?? ""}". Expected "dev", "test" or "staging".`);
      }
      target = value;
      i += 1;
      continue;
    }
    if (arg === "--test") {
      target = "test";
      continue;
    }
    throw new Error(
      `Unknown argument "${arg}". Usage: npm run db:seed -- --org-id <orgId> [--target dev|test|staging]`
    );
  }

  if (!orgId) {
    throw new Error(
      "Missing required --org-id <orgId>. Call who_am_i in Claude/ChatGPT to find your orgId, then run: npm run db:seed -- --org-id <orgId>"
    );
  }

  return { orgId, target: target ?? "dev" };
}

export function verifyStagingSeedIdentity(row: {
  branch: string | null;
  db: string;
  actor: string;
  login: string;
} | undefined): void {
  // Require Neon itself to confirm the branch on the same connection used for seeding.
  if (!stagingBranch.startsWith("br-") || row?.branch !== stagingBranch || row.db !== "neondb" ||
      row.actor !== "neondb_owner" || row.login !== row.actor) {
    throw new Error("Seed refused. Expected the step-20-staging shared database and owner.");
  }
}

async function main(): Promise<void> {
  const options = parseSeedArgs(process.argv.slice(2));
  const stepDir = path.resolve(import.meta.dirname, "..");
  const connectionString = resolveScriptDatabaseUrl(stepDir, {
    script: "seed",
    target: options.target,
  });
  const safeTarget = describeTargetSafely(connectionString);

  console.log(`Neon seed target: ${safeTarget}`);
  console.log(`Target org_id: ${options.orgId}`);

  const client = new Client({
    connectionString,
    connectionTimeoutMillis: 15_000,
    query_timeout: 30_000,
  });

  client.on("error", (err: Error) => {
    console.error("Postgres seed client error:", redactConnectionStrings(err.message));
  });

  try {
    await client.connect();
    if (options.target === "staging") {
      const { rows } = await client.query(
        "SELECT current_setting('neon.branch_id', true) AS branch, current_database() AS db, " +
        "current_user AS actor, session_user AS login"
      );
      verifyStagingSeedIdentity(rows[0]);
      // Serialize repeat seeds for this company, including the flat_sales existence check.
      // The session lock is released when this dedicated client closes.
      await client.query("SELECT pg_advisory_lock(hashtextextended($1, 0))", ["seed:" + options.orgId]);
    }
    const summary = await seedOrgFromDemo(client, options.orgId);
    console.log(
      `Seed complete for ${summary.orgId}: categories=${summary.categoriesInserted}, customers=${summary.customersInserted}, products=${summary.productsInserted}, orders=${summary.ordersInserted}, order_items=${summary.orderItemsInserted}, staging.flat_sales=${summary.stagingRowsInserted}.`
    );
  } finally {
    await client.end().catch(() => {});
  }
}

if (import.meta.main) main().catch((error: unknown) => {
  const msg = error instanceof Error ? error.message : String(error);
  console.error("Seed failed:", redactConnectionStrings(msg));
  process.exitCode = 1;
});
