import { readFileSync } from "node:fs";
import path from "node:path";
import pg from "pg";
import {
  EMBEDDING_MODEL,
  embed,
  type EmbedOptions,
} from "../src/ai/embed.ts";
import {
  COMPANY_ALPHA_POLICIES,
  COMPANY_BETA_POLICIES,
  SAMPLE_PRODUCT_DESCRIPTIONS,
} from "../src/data/policies.ts";
import { forTenantOnClient, redactConnectionStrings } from "../src/db/client.ts";
import {
  findProductsForTenant,
  POLICY_SIMILARITY_THRESHOLD,
  PRODUCT_SIMILARITY_THRESHOLD,
  searchSalesPolicyForTenant,
  splitPolicyDocumentIntoPassages,
} from "../src/db/retrieval.ts";
import {
  resolveAllMigrationTargets,
  resolveWorkersAiCliConfig,
  type TargetMode,
} from "./env.ts";

const { Client } = pg;

interface RetrievalEvalQuestion {
  id: string;
  company: "alpha" | "beta";
  orgId: string;
  tier: "shared" | "enterprise";
  question: string;
  expected:
    | { type: "cite"; documentId: string; line: number }
    | { type: "abstain" };
}

interface ProductCodeQuery {
  id: string;
  query: string;
  expectedSku: string;
}

interface RetrievalEvalFile {
  version: number;
  threshold: number;
  policyQuestions: RetrievalEvalQuestion[];
  productCodeQueries: ProductCodeQuery[];
}

interface EvalCliOptions {
  target: TargetMode;
  forceTestEmbedder: boolean;
  inMemory: boolean;
}

function parseCliArgs(argv: string[]): EvalCliOptions {
  let target: TargetMode = "test";
  let forceTestEmbedder = false;
  let inMemory = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--target") {
      const val = argv[i + 1];
      if (val !== "dev" && val !== "test" && val !== "step14") {
        throw new Error(
          `Invalid --target "${val ?? ""}". Expected "dev", "test", or "step14".`
        );
      }
      target = val;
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
    if (arg === "--in-memory") {
      inMemory = true;
      continue;
    }
    throw new Error(
      `Unknown argument "${arg}". Usage: npm run eval:retrieval -- [--target dev|test|step14] [--test-embedder] [--in-memory]`
    );
  }

  return { target, forceTestEmbedder, inMemory };
}

function cosineSimilarity(a: readonly number[], b: readonly number[]): number {
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i += 1) {
    dot += a[i]! * b[i]!;
    normA += a[i]! * a[i]!;
    normB += b[i]! * b[i]!;
  }
  const denom = Math.sqrt(normA) * Math.sqrt(normB);
  return denom === 0 ? 0 : dot / denom;
}

async function runInMemoryEval(
  evalSet: RetrievalEvalFile,
  embedOptions: EmbedOptions
): Promise<{
  answerablePassed: number;
  answerableTotal: number;
  abstentionPassed: number;
  abstentionTotal: number;
  skuSemanticTop1: number;
  skuHybridTop1: number;
  skuTotal: number;
}> {
  const buildPassages = async (docs: typeof COMPANY_ALPHA_POLICIES) => {
    const rows: Array<{
      documentId: string;
      line: number;
      content: string;
      vec: number[];
    }> = [];
    for (const doc of docs) {
      const passages = splitPolicyDocumentIntoPassages(doc.content);
      const vectors = await embed(
        passages.map((p) => p.content),
        embedOptions
      );
      for (let i = 0; i < passages.length; i += 1) {
        rows.push({
          documentId: doc.documentId,
          line: passages[i]!.line,
          content: passages[i]!.content,
          vec: vectors[i]!,
        });
      }
    }
    return rows;
  };

  const [alphaRows, betaRows] = await Promise.all([
    buildPassages(COMPANY_ALPHA_POLICIES),
    buildPassages(COMPANY_BETA_POLICIES),
  ]);

  const threshold = evalSet.threshold || POLICY_SIMILARITY_THRESHOLD;
  let answerablePassed = 0;
  let answerableTotal = 0;
  let abstentionPassed = 0;
  let abstentionTotal = 0;

  for (const item of evalSet.policyQuestions) {
    const corpus = item.company === "alpha" ? alphaRows : betaRows;
    const [qVec] = await embed([item.question], embedOptions);
    const ranked = corpus
      .map((row) => ({
        ...row,
        similarity: cosineSimilarity(qVec!, row.vec),
      }))
      .sort((a, b) => b.similarity - a.similarity)
      .slice(0, 3);

    const topSim = ranked[0]?.similarity ?? 0;
    const abstained = ranked.length === 0 || topSim < threshold;

    if (item.expected.type === "abstain") {
      abstentionTotal += 1;
      if (abstained) {
        abstentionPassed += 1;
        console.log(`PASS [${item.id}] abstained as expected (top=${topSim.toFixed(3)})`);
      } else {
        console.error(
          `FAIL [${item.id}] expected abstain, got [${ranked[0]?.documentId}:${ranked[0]?.line}] (${topSim.toFixed(3)})`
        );
      }
    } else {
      answerableTotal += 1;
      const expected = item.expected;
      const hit =
        !abstained &&
        ranked.some(
          (r) =>
            r.similarity >= threshold &&
            r.documentId === expected.documentId &&
            r.line === expected.line
        );
      if (hit) {
        answerablePassed += 1;
        console.log(
          `PASS [${item.id}] found ${expected.documentId}:${expected.line} in top-3 (top=${topSim.toFixed(3)})`
        );
      } else {
        console.error(
          `FAIL [${item.id}] expected ${expected.documentId}:${expected.line}, got ${ranked.map((r) => `${r.documentId}:${r.line}@${r.similarity.toFixed(3)}`).join(", ")} (abstained=${abstained})`
        );
      }
    }
  }

  // Product-code comparison: embed `${name}: ${description}` (matching scripts/embed.ts)
  const productVecs = await embed(
    SAMPLE_PRODUCT_DESCRIPTIONS.map((p) => `${p.name}: ${p.description}`),
    embedOptions
  );

  const tokenizeLexical = (s: string): Set<string> =>
    new Set(
      s
        .toLowerCase()
        .split(/[^a-z0-9]+/)
        .filter((t) => t.length >= 2)
    );

  let skuSemanticTop1 = 0;
  let skuHybridTop1 = 0;
  for (const pq of evalSet.productCodeQueries) {
    const [qVec] = await embed([pq.query], embedOptions);
    const qTokens = tokenizeLexical(pq.query);
    const qParts = new Set(pq.query.toLowerCase().split(/[^a-z0-9-]+/).filter(Boolean));

    const semRanked = SAMPLE_PRODUCT_DESCRIPTIONS.map((p, idx) => ({
      sku: p.sku,
      sim: cosineSimilarity(qVec!, productVecs[idx]!),
    })).sort((a, b) => b.sim - a.sim);

    const semTop = semRanked[0];
    if (semTop?.sku === pq.expectedSku && semTop.sim >= PRODUCT_SIMILARITY_THRESHOLD) {
      skuSemanticTop1 += 1;
    }

    const hybRanked = SAMPLE_PRODUCT_DESCRIPTIONS.map((p, idx) => {
      const sim = cosineSimilarity(qVec!, productVecs[idx]!);
      const exact = qParts.has(p.sku.toLowerCase());
      const docTokens = tokenizeLexical(`${p.sku} ${p.name} ${p.description}`);
      let overlap = 0;
      for (const tok of qTokens) {
        if (docTokens.has(tok)) {
          overlap += 1;
        }
      }
      const lexicalScore = qTokens.size > 0 ? Math.min(1, overlap / qTokens.size) : 0;
      const score = exact
        ? Math.max(sim, 0.98)
        : 0.72 * Math.max(0, sim) + 0.28 * lexicalScore;
      return { sku: p.sku, score };
    }).sort((a, b) => b.score - a.score);

    const hybTop = hybRanked[0];
    if (hybTop?.sku === pq.expectedSku && hybTop.score >= PRODUCT_SIMILARITY_THRESHOLD) {
      skuHybridTop1 += 1;
    }
    console.log(
      `SKU [${pq.id}] "${pq.query}" -> semantic-only top1=${semTop?.sku ?? "none"}(${(semTop?.sim ?? 0).toFixed(3)}) | hybrid top1=${hybTop?.sku ?? "none"}(${(hybTop?.score ?? 0).toFixed(3)})`
    );
  }

  return {
    answerablePassed,
    answerableTotal,
    abstentionPassed,
    abstentionTotal,
    skuSemanticTop1,
    skuHybridTop1,
    skuTotal: evalSet.productCodeQueries.length,
  };
}

async function runPostgresEval(
  evalSet: RetrievalEvalFile,
  target: TargetMode,
  stepDir: string,
  embedOptions: EmbedOptions
): Promise<{
  answerablePassed: number;
  answerableTotal: number;
  abstentionPassed: number;
  abstentionTotal: number;
  skuSemanticTop1: number;
  skuHybridTop1: number;
  skuTotal: number;
}> {
  const targets = resolveAllMigrationTargets(stepDir, target);
  const sharedTarget = targets.find((t) => t.name.endsWith(":shared"));
  const entTarget = targets.find((t) => t.name.endsWith(":enterprise"));
  if (!sharedTarget || !entTarget) {
    throw new Error("Could not resolve both shared and enterprise DB targets.");
  }

  const sharedClient = new Client({
    connectionString: sharedTarget.connectionString,
    connectionTimeoutMillis: 15_000,
    query_timeout: 30_000,
  });
  const entClient = new Client({
    connectionString: entTarget.connectionString,
    connectionTimeoutMillis: 15_000,
    query_timeout: 30_000,
  });

  sharedClient.on("error", (e: Error) =>
    console.error("Shared eval DB error:", redactConnectionStrings(e.message))
  );
  entClient.on("error", (e: Error) =>
    console.error("Enterprise eval DB error:", redactConnectionStrings(e.message))
  );

  await sharedClient.connect();
  await entClient.connect();

  try {
    const threshold = evalSet.threshold || POLICY_SIMILARITY_THRESHOLD;
    let answerablePassed = 0;
    let answerableTotal = 0;
    let abstentionPassed = 0;
    let abstentionTotal = 0;

    for (const item of evalSet.policyQuestions) {
      const client = item.tier === "enterprise" ? entClient : sharedClient;
      const [qVec] = await embed([item.question], embedOptions);
      const result = await forTenantOnClient(client, item.orgId, () =>
        searchSalesPolicyForTenant(client, item.orgId, qVec!, {
          threshold,
          limit: 3,
        })
      );

      if (item.expected.type === "abstain") {
        abstentionTotal += 1;
        if (result.abstained && result.passages.length === 0) {
          abstentionPassed += 1;
          console.log(
            `PASS [${item.id}] abstained as expected (top=${result.topSimilarity?.toFixed(3) ?? "null"})`
          );
        } else {
          console.error(
            `FAIL [${item.id}] expected abstain, got ${result.passages.map((p) => `${p.documentId}:${p.line}@${p.similarity}`).join(", ")}`
          );
        }
      } else {
        answerableTotal += 1;
        const expected = item.expected;
        const hit =
          !result.abstained &&
          result.passages.some(
            (p) =>
              p.documentId === expected.documentId && p.line === expected.line
          );
        if (hit) {
          answerablePassed += 1;
          console.log(
            `PASS [${item.id}] found ${expected.documentId}:${expected.line} in top-3 (top=${result.topSimilarity?.toFixed(3) ?? "null"})`
          );
        } else {
          console.error(
            `FAIL [${item.id}] expected ${expected.documentId}:${expected.line}, got ${result.passages.map((p) => `${p.documentId}:${p.line}@${p.similarity}`).join(", ")} (abstained=${result.abstained}, top=${result.topSimilarity})`
          );
        }
      }
    }

    let skuSemanticTop1 = 0;
    let skuHybridTop1 = 0;
    for (const pq of evalSet.productCodeQueries) {
      const [qVec] = await embed([pq.query], embedOptions);
      const semRes = await forTenantOnClient(sharedClient, "org_demo_stockroom", () =>
        findProductsForTenant(sharedClient, "org_demo_stockroom", pq.query, qVec!, {
          mode: "semantic",
          threshold: PRODUCT_SIMILARITY_THRESHOLD,
          limit: 3,
        })
      );
      const hybRes = await forTenantOnClient(sharedClient, "org_demo_stockroom", () =>
        findProductsForTenant(sharedClient, "org_demo_stockroom", pq.query, qVec!, {
          mode: "hybrid",
          threshold: PRODUCT_SIMILARITY_THRESHOLD,
          limit: 3,
        })
      );

      const semTop = semRes.products[0];
      const hybTop = hybRes.products[0];
      if (semTop?.sku === pq.expectedSku) {
        skuSemanticTop1 += 1;
      }
      if (hybTop?.sku === pq.expectedSku) {
        skuHybridTop1 += 1;
      }
      console.log(
        `SKU [${pq.id}] "${pq.query}" -> semantic-only top1=${semTop?.sku ?? "none"}(${semTop?.score ?? 0}) | hybrid top1=${hybTop?.sku ?? "none"}(${hybTop?.score ?? 0})`
      );
    }

    return {
      answerablePassed,
      answerableTotal,
      abstentionPassed,
      abstentionTotal,
      skuSemanticTop1,
      skuHybridTop1,
      skuTotal: evalSet.productCodeQueries.length,
    };
  } finally {
    await sharedClient.end().catch(() => {});
    await entClient.end().catch(() => {});
  }
}

async function main(): Promise<void> {
  const options = parseCliArgs(process.argv.slice(2));
  const stepDir = path.resolve(import.meta.dirname, "..");
  const evalPath = path.join(stepDir, "evals", "retrieval.json");
  const evalSet = JSON.parse(readFileSync(evalPath, "utf8")) as RetrievalEvalFile;

  const aiCfg = resolveWorkersAiCliConfig(stepDir, {
    forceTestEmbedder: options.forceTestEmbedder,
    target: options.inMemory ? undefined : options.target,
  });
  const embedOptions: EmbedOptions = aiCfg.useTestEmbedder
    ? { useTestEmbedder: true }
    : { apiToken: aiCfg.apiToken, accountId: aiCfg.accountId };

  console.log(
    `Retrieval eval mode: ${options.inMemory ? "in-memory" : `Neon pgvector (${options.target})`} | embedder=${aiCfg.useTestEmbedder ? "deterministic test embedder" : EMBEDDING_MODEL} | threshold=${evalSet.threshold}`
  );

  if (
    evalSet.policyQuestions.length === 0 ||
    evalSet.productCodeQueries.length === 0
  ) {
    throw new Error("evals/retrieval.json must contain non-empty policyQuestions and productCodeQueries.");
  }

  const summary = options.inMemory
    ? await runInMemoryEval(evalSet, embedOptions)
    : await runPostgresEval(evalSet, options.target, stepDir, embedOptions);

  console.log("");
  console.log("=== Retrieval Eval Summary ===");
  console.log(
    `Found in top-3: ${summary.answerablePassed}/${summary.answerableTotal}`
  );
  console.log(
    `Correct abstentions: ${summary.abstentionPassed}/${summary.abstentionTotal}`
  );
  console.log(
    `Product-code top-1: semantic-only=${summary.skuSemanticTop1}/${summary.skuTotal}, hybrid=${summary.skuHybridTop1}/${summary.skuTotal}`
  );

  if (
    summary.answerableTotal === 0 ||
    summary.abstentionTotal === 0 ||
    summary.skuTotal === 0 ||
    summary.answerablePassed < summary.answerableTotal ||
    summary.abstentionPassed < summary.abstentionTotal ||
    summary.skuHybridTop1 < summary.skuTotal
  ) {
    console.error("Retrieval eval FAILED: regression below 100% gate.");
    process.exitCode = 1;
  }
}

main().catch((error: unknown) => {
  const msg = error instanceof Error ? error.message : String(error);
  console.error("Retrieval eval error:", redactConnectionStrings(msg));
  process.exitCode = 1;
});
