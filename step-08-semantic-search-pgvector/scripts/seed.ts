import path from "node:path";
import pg from "pg";
import { redactConnectionStrings } from "../src/db/client.ts";
import { seedOrgFromDemo } from "../src/db/seed.ts";
import {
  describeTargetSafely,
  resolveScriptDatabaseUrl,
  type TargetMode,
} from "./env.ts";

const { Client } = pg;

interface SeedCliOptions {
  orgId: string;
  target: TargetMode;
}

function parseCliArgs(argv: string[]): SeedCliOptions {
  let orgId = "";
  let target: TargetMode = "dev";

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--org-id") {
      const value = argv[i + 1]?.trim() ?? "";
      if (!value) {
        throw new Error("--org-id requires a non-empty company ID (from who_am_i).");
      }
      orgId = value;
      i += 1;
      continue;
    }
    if (arg === "--target") {
      const value = argv[i + 1];
      if (value !== "dev" && value !== "test") {
        throw new Error(`Invalid --target "${value ?? ""}". Expected "dev" or "test".`);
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
      `Unknown argument "${arg}". Usage: npm run db:seed -- --org-id <orgId> [--target dev|test]`
    );
  }

  if (!orgId) {
    throw new Error(
      "Missing required --org-id <orgId>. Call who_am_i in Claude/ChatGPT to find your orgId, then run: npm run db:seed -- --org-id <orgId>"
    );
  }

  return { orgId, target };
}

async function main(): Promise<void> {
  const options = parseCliArgs(process.argv.slice(2));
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
    const summary = await seedOrgFromDemo(client, options.orgId);
    console.log(
      `Seed complete for ${summary.orgId}: categories=${summary.categoriesInserted}, customers=${summary.customersInserted}, products=${summary.productsInserted}, orders=${summary.ordersInserted}, order_items=${summary.orderItemsInserted}, staging.flat_sales=${summary.stagingRowsInserted}.`
    );
  } finally {
    await client.end().catch(() => {});
  }
}

main().catch((error: unknown) => {
  const msg = error instanceof Error ? error.message : String(error);
  console.error("Seed failed:", redactConnectionStrings(msg));
  process.exitCode = 1;
});
