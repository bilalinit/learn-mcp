import path from "node:path";
import pg from "pg";
import {
  EMBEDDING_MODEL,
  embed,
  formatPgVectorLiteral,
  type EmbedOptions,
} from "../src/ai/embed.ts";
import { validateTenantSegment } from "../src/auth/tenant.ts";
import {
  COMPANY_ALPHA_POLICIES,
  COMPANY_BETA_POLICIES,
  SAMPLE_PRODUCT_DESCRIPTIONS,
  type PolicyDocSeed,
} from "../src/data/policies.ts";
import { forTenantOnClient, redactConnectionStrings } from "../src/db/client.ts";
import { embedAndReplacePolicyDocument } from "../src/db/retrieval.ts";
import { DEMO_ORG_ID, seedOrgFromDemo } from "../src/db/seed.ts";
import {
  describeTargetSafely,
  resolveAllMigrationTargets,
  resolveWorkersAiCliConfig,
  type TargetMode,
} from "./env.ts";

const { Client } = pg;

export const EVAL_BETA_ORG_ID = "org_eval_beta";

interface EmbedCliOptions {
  target: TargetMode;
  forceTestEmbedder: boolean;
  orgId?: string;
  company: "alpha" | "beta";
  tier: "shared" | "enterprise";
}

function parseCliArgs(argv: string[]): EmbedCliOptions {
  let target: TargetMode = "dev";
  let forceTestEmbedder = false;
  let orgId: string | undefined;
  let company: "alpha" | "beta" = "alpha";
  let tier: "shared" | "enterprise" = "shared";

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--target") {
      const value = argv[i + 1];
      if (value !== "dev" && value !== "test" && value !== "step12") {
        throw new Error(
          `Invalid --target "${value ?? ""}". Expected "dev", "test", or "step12".`
        );
      }
      target = value;
      i += 1;
      continue;
    }
    if (arg === "--test") {
      target = "test";
      continue;
    }
    if (arg === "--test-embedder") {
      forceTestEmbedder = true;
      continue;
    }
    if (arg === "--org-id") {
      const val = argv[i + 1]?.trim() ?? "";
      if (!val) {
        throw new Error("--org-id requires a non-empty company ID.");
      }
      orgId = validateTenantSegment("orgId", val);
      i += 1;
      continue;
    }
    if (arg === "--company") {
      const val = argv[i + 1];
      if (val !== "alpha" && val !== "beta") {
        throw new Error(`Invalid --company "${val ?? ""}". Expected "alpha" or "beta".`);
      }
      company = val;
      i += 1;
      continue;
    }
    if (arg === "--tier") {
      const val = argv[i + 1];
      if (val !== "shared" && val !== "enterprise") {
        throw new Error(`Invalid --tier "${val ?? ""}". Expected "shared" or "enterprise".`);
      }
      tier = val;
      i += 1;
      continue;
    }
    throw new Error(
      `Unknown argument "${arg}". Usage: npm run embed -- [--target dev|test|step12] [--test-embedder] [--org-id <id> --company alpha|beta --tier shared|enterprise]`
    );
  }

  return { target, forceTestEmbedder, orgId, company, tier };
}

async function ensureProductDescriptionsAndEmbeddings(
  client: pg.Client,
  orgId: string,
  embedOptions: EmbedOptions
): Promise<number> {
  return forTenantOnClient(client, orgId, async () => {
    for (const item of SAMPLE_PRODUCT_DESCRIPTIONS) {
      await client.query(
        `UPDATE public.products
         SET description = $3
         WHERE org_id = $1 AND sku = $2 AND (description = '' OR description IS NULL)`,
        [orgId, item.sku, item.description]
      );
    }

    const productsRes = await client.query<{
      product_id: string;
      sku: string;
      name: string;
      description: string;
    }>(
      `SELECT product_id, sku, name, description
       FROM public.products
       WHERE org_id = $1 AND is_active = true AND length(trim(description)) > 0
       ORDER BY product_id ASC`,
      [orgId]
    );

    if (productsRes.rows.length === 0) {
      return 0;
    }

    const texts = productsRes.rows.map((p) => `${p.name}: ${p.description}`);
    const vectors = await embed(texts, embedOptions);

    for (let i = 0; i < productsRes.rows.length; i += 1) {
      const row = productsRes.rows[i]!;
      const vecLiteral = formatPgVectorLiteral(vectors[i]!);
      await client.query(
        `UPDATE public.products
         SET description_embedding = $3::vector(1024)
         WHERE org_id = $1 AND product_id = $2`,
        [orgId, row.product_id, vecLiteral]
      );
    }

    return productsRes.rows.length;
  });
}

async function loadPoliciesForOrg(
  client: pg.Client,
  orgId: string,
  policies: readonly PolicyDocSeed[],
  embedOptions: EmbedOptions
): Promise<number> {
  let totalPassages = 0;
  for (const doc of policies) {
    const res = await forTenantOnClient(client, orgId, () =>
      embedAndReplacePolicyDocument(
        client,
        {
          orgId,
          documentId: doc.documentId,
          title: doc.title,
          content: doc.content,
          updatedBy: "scripts/embed.ts",
        },
        embedOptions
      )
    );
    totalPassages += res.passageCount;
  }
  return totalPassages;
}

async function withConnectedClient<T>(
  connectionString: string,
  fn: (client: pg.Client) => Promise<T>
): Promise<T> {
  const client = new Client({
    connectionString,
    connectionTimeoutMillis: 15_000,
    query_timeout: 60_000,
  });
  client.on("error", (err: Error) => {
    console.error("Postgres embed client error:", redactConnectionStrings(err.message));
  });
  await client.connect();
  try {
    return await fn(client);
  } finally {
    await client.end().catch(() => {});
  }
}

async function main(): Promise<void> {
  const options = parseCliArgs(process.argv.slice(2));
  const stepDir = path.resolve(import.meta.dirname, "..");
  const aiCfg = resolveWorkersAiCliConfig(stepDir, {
    forceTestEmbedder: options.forceTestEmbedder,
    target: options.target,
  });
  const embedOptions: EmbedOptions = aiCfg.useTestEmbedder
    ? { useTestEmbedder: true }
    : { apiToken: aiCfg.apiToken, accountId: aiCfg.accountId };

  console.log(
    `Embedder mode: ${aiCfg.useTestEmbedder ? "deterministic test embedder (offline)" : `Workers AI (${EMBEDDING_MODEL})`}`
  );

  const targets = resolveAllMigrationTargets(stepDir, options.target);
  const sharedTarget = targets.find((t) => t.name.endsWith(":shared"));
  const entTarget = targets.find((t) => t.name.endsWith(":enterprise"));
  if (!sharedTarget || !entTarget) {
    throw new Error("Could not resolve both shared and enterprise database targets.");
  }

  if (options.orgId) {
    const selectedTarget = options.tier === "enterprise" ? entTarget : sharedTarget;
    const policies =
      options.company === "beta" ? COMPANY_BETA_POLICIES : COMPANY_ALPHA_POLICIES;
    console.log(
      `Embedding custom org "${options.orgId}" (${options.company}, ${options.tier}) on ${describeTargetSafely(selectedTarget.connectionString)}`
    );
    await withConnectedClient(selectedTarget.connectionString, async (client) => {
      const productsCount = await ensureProductDescriptionsAndEmbeddings(
        client,
        options.orgId!,
        embedOptions
      );
      const passagesCount = await loadPoliciesForOrg(
        client,
        options.orgId!,
        policies,
        embedOptions
      );
      console.log(
        `Done [${options.orgId}]: embedded ${passagesCount} policy passages and ${productsCount} products.`
      );
    });
    return;
  }

  // Default: load Company Alpha into DEMO_ORG_ID on shared DB, and Company Beta into EVAL_BETA_ORG_ID on enterprise DB.
  console.log(
    `Embedding Company Alpha (${DEMO_ORG_ID}) on ${describeTargetSafely(sharedTarget.connectionString)}`
  );
  await withConnectedClient(sharedTarget.connectionString, async (client) => {
    const productsCount = await ensureProductDescriptionsAndEmbeddings(
      client,
      DEMO_ORG_ID,
      embedOptions
    );
    const passagesCount = await loadPoliciesForOrg(
      client,
      DEMO_ORG_ID,
      COMPANY_ALPHA_POLICIES,
      embedOptions
    );
    console.log(
      `Done [${DEMO_ORG_ID} / shared]: embedded ${passagesCount} policy passages and ${productsCount} products.`
    );
  });

  console.log(
    `Embedding Company Beta (${EVAL_BETA_ORG_ID}) on ${describeTargetSafely(entTarget.connectionString)}`
  );
  await withConnectedClient(entTarget.connectionString, async (client) => {
    await seedOrgFromDemo(client, EVAL_BETA_ORG_ID);
    const productsCount = await ensureProductDescriptionsAndEmbeddings(
      client,
      EVAL_BETA_ORG_ID,
      embedOptions
    );
    const passagesCount = await loadPoliciesForOrg(
      client,
      EVAL_BETA_ORG_ID,
      COMPANY_BETA_POLICIES,
      embedOptions
    );
    console.log(
      `Done [${EVAL_BETA_ORG_ID} / enterprise]: embedded ${passagesCount} policy passages and ${productsCount} products.`
    );
  });
}

main().catch((error: unknown) => {
  const msg = error instanceof Error ? error.message : String(error);
  console.error("Embed script failed:", redactConnectionStrings(msg));
  process.exitCode = 1;
});
