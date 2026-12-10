/// <reference types="@cloudflare/vitest-plugin/types" />
import {
  type D1Migration,
  applyD1Migrations,
  env,
  SELF,
} from "cloudflare:test";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  embed,
  formatPgVectorLiteral,
} from "../src/ai/embed";
import {
  COMPANY_ALPHA_POLICIES,
  COMPANY_BETA_POLICIES,
} from "../src/data/policies";
import {
  forTenantOnClient,
  resolveDatabaseUrl,
  withPgClient,
} from "../src/db/client";
import {
  embedAndReplacePolicyDocument,
  findProductsForTenant,
  replacePolicyDocumentInTransaction,
} from "../src/db/retrieval";
import { seedOrgFromDemo } from "../src/db/seed";
import {
  authorizeAndExchangeToken,
  callTool,
  clearAuthDb,
  createDeterministicOrgToken,
  registerDcrClient,
  signUpUser,
} from "./helpers/mcp-oauth";

const ORG_SH_A = "org_vec_sh_alpha";
const ORG_SH_C = "org_vec_sh_charlie";
const ORG_ENT_B = "org_vec_ent_beta";
const ORG_ENT_D = "org_vec_ent_delta";

async function cleanupVectorTestOrgs(
  sharedUrl: string,
  enterpriseUrl: string
): Promise<void> {
  const targets: Array<[string, string[]]> = [
    [sharedUrl, [ORG_SH_A, ORG_SH_C]],
    [enterpriseUrl, [ORG_ENT_B, ORG_ENT_D]],
  ];

  for (const [dbUrl, orgIds] of targets) {
    await withPgClient(dbUrl, async (client) => {
      for (const orgId of orgIds) {
        await forTenantOnClient(client, orgId, async () => {
          await client.query("DELETE FROM public.policy_passages WHERE org_id = $1", [orgId]);
          await client.query("DELETE FROM public.policy_documents WHERE org_id = $1", [orgId]);
          await client.query("DELETE FROM public.orders WHERE org_id = $1", [orgId]);
          await client.query("DELETE FROM public.products WHERE org_id = $1", [orgId]);
          await client.query("DELETE FROM public.customers WHERE org_id = $1", [orgId]);
          await client.query("DELETE FROM public.categories WHERE org_id = $1", [orgId]);
          await client.query("DELETE FROM staging.flat_sales WHERE org_id = $1", [orgId]);
        });
      }
    });
  }
}

describe("Step 16 pgvector retrieval, embedder validation, and cross-tenant isolation", () => {
  const testEnv = env as unknown as {
    DB: D1Database;
    TEST_DATABASE_URL?: string;
    TEST_ENTERPRISE_DATABASE_URL?: string;
    TEST_MIGRATIONS: D1Migration[];
  };

  let sharedOwnerUrl = "";
  let enterpriseOwnerUrl = "";
  let tokenSharedA = "";
  let tokenSharedC = "";
  let tokenEntB = "";
  let tokenEntD = "";

  beforeAll(async () => {
    await applyD1Migrations(testEnv.DB, testEnv.TEST_MIGRATIONS);
    await clearAuthDb(testEnv.DB);

    sharedOwnerUrl = resolveDatabaseUrl({ DATABASE_URL: testEnv.TEST_DATABASE_URL });
    enterpriseOwnerUrl = resolveDatabaseUrl({
      DATABASE_URL: testEnv.TEST_ENTERPRISE_DATABASE_URL,
    });

    await cleanupVectorTestOrgs(sharedOwnerUrl, enterpriseOwnerUrl);

    // Seed shared A (Alpha rules + demo products), shared C (custom decoy rules + product),
    // enterprise B (Beta rules + demo products), and enterprise D (custom decoy rules + product).
    await withPgClient(sharedOwnerUrl, async (client) => {
      await seedOrgFromDemo(client, ORG_SH_A);
      await forTenantOnClient(client, ORG_SH_A, async () => {
        for (const doc of COMPANY_ALPHA_POLICIES) {
          await embedAndReplacePolicyDocument(
            client,
            {
              orgId: ORG_SH_A,
              documentId: doc.documentId,
              title: doc.title,
              content: doc.content,
              updatedBy: "test-setup",
            },
            { useTestEmbedder: true }
          );
        }
        const prods = await client.query<{
          product_id: string;
          name: string;
          description: string;
        }>(
          `SELECT product_id, name, description
           FROM public.products
           WHERE org_id = $1 AND length(trim(description)) > 0
           ORDER BY product_id ASC`,
          [ORG_SH_A]
        );
        const vecs = await embed(
          prods.rows.map((p) => `${p.name}: ${p.description}`),
          { useTestEmbedder: true }
        );
        for (let i = 0; i < prods.rows.length; i += 1) {
          await client.query(
            `UPDATE public.products
             SET description_embedding = $3::vector(1024)
             WHERE org_id = $1 AND product_id = $2`,
            [ORG_SH_A, prods.rows[i]!.product_id, formatPgVectorLiteral(vecs[i]!)]
          );
        }
      });

      await forTenantOnClient(client, ORG_SH_C, async () => {
        await embedAndReplacePolicyDocument(
          client,
          {
            orgId: ORG_SH_C,
            documentId: "discounts.md",
            title: "Charlie Secret Discount Policy",
            content:
              "1. Secret Charlie-only rule: 42% discount allowed with code CHARLIE-SECRET-42.",
            updatedBy: "test-setup",
          },
          { useTestEmbedder: true }
        );
        await client.query(
          `INSERT INTO public.categories (org_id, category_id, name, tax_rate)
           VALUES ($1, 'cat_charlie', 'Charlie Exclusive', 0.0500)`,
          [ORG_SH_C]
        );
        const [secretVec] = await embed(
          ["CryoVault Vaccine Carrier: Ultra-cold dry-ice vaccine transport container for Charlie only."],
          { useTestEmbedder: true }
        );
        await client.query(
          `INSERT INTO public.products (org_id, product_id, category_id, sku, name, description, description_embedding, catalog_price, is_active)
           VALUES ($1, 'prod_charlie_cryo', 'cat_charlie', 'SKU-CHARLIE-99', 'CryoVault Vaccine Carrier', 'Ultra-cold dry-ice vaccine transport container for Charlie only.', $2::vector(1024), 499.00, true)`,
          [ORG_SH_C, formatPgVectorLiteral(secretVec!)]
        );
      });
    });

    await withPgClient(enterpriseOwnerUrl, async (client) => {
      await seedOrgFromDemo(client, ORG_ENT_B);
      await forTenantOnClient(client, ORG_ENT_B, async () => {
        for (const doc of COMPANY_BETA_POLICIES) {
          await embedAndReplacePolicyDocument(
            client,
            {
              orgId: ORG_ENT_B,
              documentId: doc.documentId,
              title: doc.title,
              content: doc.content,
              updatedBy: "test-setup",
            },
            { useTestEmbedder: true }
          );
        }
        const entProds = await client.query<{
          product_id: string;
          name: string;
          description: string;
        }>(
          `SELECT product_id, name, description
           FROM public.products
           WHERE org_id = $1 AND length(trim(description)) > 0
           ORDER BY product_id ASC`,
          [ORG_ENT_B]
        );
        const entVecs = await embed(
          entProds.rows.map((p) => `${p.name}: ${p.description}`),
          { useTestEmbedder: true }
        );
        for (let i = 0; i < entProds.rows.length; i += 1) {
          await client.query(
            `UPDATE public.products
             SET description_embedding = $3::vector(1024)
             WHERE org_id = $1 AND product_id = $2`,
            [ORG_ENT_B, entProds.rows[i]!.product_id, formatPgVectorLiteral(entVecs[i]!)]
          );
        }
      });

      await forTenantOnClient(client, ORG_ENT_D, async () => {
        await embedAndReplacePolicyDocument(
          client,
          {
            orgId: ORG_ENT_D,
            documentId: "discounts.md",
            title: "Delta Secret Enterprise Policy",
            content:
              "1. Secret Delta-only rule: 55% enterprise rebate with code DELTA-SECRET-55.",
            updatedBy: "test-setup",
          },
          { useTestEmbedder: true }
        );
      });
    });

    const tokA = await createDeterministicOrgToken(testEnv.DB, {
      email: "vec-a@stockroom.example",
      name: "Admin Alpha",
      orgId: ORG_SH_A,
      companyName: "Shared Alpha Co",
      role: "admin",
    });
    tokenSharedA = tokA.accessToken;

    const tokC = await createDeterministicOrgToken(testEnv.DB, {
      email: "vec-c@stockroom.example",
      name: "Admin Charlie",
      orgId: ORG_SH_C,
      companyName: "Shared Charlie Co",
      role: "admin",
    });
    tokenSharedC = tokC.accessToken;

    const tokB = await createDeterministicOrgToken(testEnv.DB, {
      email: "vec-b@stockroom.example",
      name: "Admin Beta",
      orgId: ORG_ENT_B,
      companyName: "Enterprise Beta Co",
      role: "admin",
    });
    tokenEntB = tokB.accessToken;

    const tokD = await createDeterministicOrgToken(testEnv.DB, {
      email: "vec-d@stockroom.example",
      name: "Admin Delta",
      orgId: ORG_ENT_D,
      companyName: "Enterprise Delta Co",
      role: "admin",
    });
    tokenEntD = tokD.accessToken;

    const nowIso = new Date().toISOString();
    await testEnv.DB.batch([
      testEnv.DB.prepare(
        `INSERT INTO "tenants" ("org_id", "tier", "db_binding_name", "created_at", "updated_at")
         VALUES (?, 'enterprise', 'HYPERDRIVE_ENTERPRISE', ?, ?)
         ON CONFLICT("org_id") DO UPDATE SET "tier" = 'enterprise', "db_binding_name" = 'HYPERDRIVE_ENTERPRISE'`
      ).bind(ORG_ENT_B, nowIso, nowIso),
      testEnv.DB.prepare(
        `INSERT INTO "tenants" ("org_id", "tier", "db_binding_name", "created_at", "updated_at")
         VALUES (?, 'enterprise', 'HYPERDRIVE_ENTERPRISE', ?, ?)
         ON CONFLICT("org_id") DO UPDATE SET "tier" = 'enterprise', "db_binding_name" = 'HYPERDRIVE_ENTERPRISE'`
      ).bind(ORG_ENT_D, nowIso, nowIso),
    ]);
  });

  afterAll(async () => {
    await cleanupVectorTestOrgs(sharedOwnerUrl, enterpriseOwnerUrl);
  });

  it("search_sales_policy cites documentId + line per company and abstains on off-topic questions", async () => {
    // Company Alpha (shared) gets 15% cap on discounts.md:1
    const alphaRes = await callTool(
      1,
      "search_sales_policy",
      { question: "Can I give a 15% discount to a new customer?" },
      tokenSharedA
    );
    expect(alphaRes.status).toBe(200);
    expect(alphaRes.body.result?.isError).not.toBe(true);
    const alphaData = alphaRes.body.result?.structuredContent as {
      companyId: string;
      abstained: boolean;
      passages: Array<{ documentId: string; line: number; content: string; similarity: number }>;
    };
    expect(alphaData.companyId).toBe(ORG_SH_A);
    expect(alphaData.abstained).toBe(false);
    expect(alphaData.passages.length).toBeGreaterThanOrEqual(1);
    expect(alphaData.passages.length).toBeLessThanOrEqual(3);
    expect(alphaData.passages[0]?.documentId).toBe("discounts.md");
    expect(alphaData.passages[0]?.content).toContain("15%");
    expect(
      alphaData.passages.some(
        (p) => p.documentId === "discounts.md" && p.line === 1 && p.content.includes("15%")
      )
    ).toBe(true);

    // Company Beta (enterprise) gets its lower 8% cap for the same question
    const betaRes = await callTool(
      2,
      "search_sales_policy",
      { question: "Can I give a discount to a new customer?" },
      tokenEntB
    );
    expect(betaRes.status).toBe(200);
    const betaData = betaRes.body.result?.structuredContent as {
      companyId: string;
      abstained: boolean;
      passages: Array<{ documentId: string; line: number; content: string }>;
    };
    expect(betaData.companyId).toBe(ORG_ENT_B);
    expect(betaData.abstained).toBe(false);
    expect(betaData.passages[0]?.documentId).toBe("discounts.md");
    expect(betaData.passages[0]?.content).toContain("8%");
    expect(
      betaData.passages.some(
        (p) => p.documentId === "discounts.md" && p.line === 1 && p.content.includes("8%")
      )
    ).toBe(true);
    expect(betaData.passages.some((p) => p.content.includes("15%"))).toBe(false);

    // Off-topic question must abstain cleanly with zero passages
    const abstainRes = await callTool(
      3,
      "search_sales_policy",
      { question: "What is our employee parental leave policy?" },
      tokenSharedA
    );
    expect(abstainRes.status).toBe(200);
    const abstainData = abstainRes.body.result?.structuredContent as {
      abstained: boolean;
      passages: unknown[];
      message: string;
    };
    expect(abstainData.abstained).toBe(true);
    expect(abstainData.passages).toEqual([]);
    expect(abstainData.message.toLowerCase()).toContain("do not cover");
  });

  it("find_products matches cold-storage meaning and exact SKU codes without cross-tenant leaks", async () => {
    const coldRes = await callTool(
      4,
      "find_products",
      { query: "something for keeping vaccines cold" },
      tokenSharedA
    );
    expect(coldRes.status).toBe(200);
    const coldData = coldRes.body.result?.structuredContent as {
      abstained: boolean;
      products: Array<{ sku: string; name: string }>;
    };
    expect(coldData.abstained).toBe(false);
    expect(coldData.products[0]?.sku).toBe("SKU-999");
    expect(coldData.products.some((p) => p.sku === "SKU-CHARLIE-99")).toBe(false);

    // Exact SKU query matches SKU-104 via hybrid search (including queries with regex metacharacters)
    const skuRes = await callTool(
      5,
      "find_products",
      { query: "SKU-104 (quote)+[test]?" },
      tokenSharedA
    );
    expect(skuRes.status).toBe(200);
    const skuData = skuRes.body.result?.structuredContent as {
      abstained: boolean;
      products: Array<{ sku: string; matchType: string }>;
    };
    expect(skuData.abstained).toBe(false);
    expect(skuData.products[0]?.sku).toBe("SKU-104");
    expect(skuData.products[0]?.matchType).toBe("exact_sku");

    // Verify Charlie's own SKU-CHARLIE-99 is found only for Charlie, never for Alpha
    const charlieColdRes = await callTool(
      6,
      "find_products",
      { query: "ultra-cold vaccine transport container" },
      tokenSharedC
    );
    expect(charlieColdRes.status).toBe(200);
    const charlieData = charlieColdRes.body.result?.structuredContent as {
      products: Array<{ sku: string }>;
    };
    expect(charlieData.products.map((p) => p.sku)).toEqual(["SKU-CHARLIE-99"]);

    // Verify find_products also routes cleanly on the dedicated enterprise DB (HYPERDRIVE_ENTERPRISE)
    const entColdRes = await callTool(
      601,
      "find_products",
      { query: "something for keeping vaccines cold" },
      tokenEntB
    );
    expect(entColdRes.status).toBe(200);
    const entColdData = entColdRes.body.result?.structuredContent as {
      abstained: boolean;
      products: Array<{ sku: string }>;
    };
    expect(entColdData.abstained).toBe(false);
    expect(entColdData.products[0]?.sku).toBe("SKU-999");

    const entSkuRes = await callTool(
      602,
      "find_products",
      { query: "SKU-104" },
      tokenEntB
    );
    expect(entSkuRes.status).toBe(200);
    const entSkuData = entSkuRes.body.result?.structuredContent as {
      abstained: boolean;
      products: Array<{ sku: string; matchType: string }>;
    };
    expect(entSkuData.abstained).toBe(false);
    expect(entSkuData.products[0]?.sku).toBe("SKU-104");
    expect(entSkuData.products[0]?.matchType).toBe("exact_sku");
  });

  it("isolates policy_passages across companies on both shared and dedicated DBs and rejects forged org_id", async () => {
    // Shared Alpha cannot retrieve Shared Charlie's secret policy
    const alphaQueryCharlie = await callTool(
      7,
      "search_sales_policy",
      { question: "What is the CHARLIE-SECRET-42 42% discount rule?" },
      tokenSharedA
    );
    const alphaBody = alphaQueryCharlie.body.result?.structuredContent as {
      passages: Array<{ content: string }>;
    };
    expect(
      alphaBody.passages.some((p) => p.content.includes("CHARLIE-SECRET-42"))
    ).toBe(false);

    // Enterprise Beta cannot retrieve Enterprise Delta's secret policy or Shared Charlie's
    const betaQueryDelta = await callTool(
      8,
      "search_sales_policy",
      { question: "What is the DELTA-SECRET-55 55% enterprise rebate?" },
      tokenEntB
    );
    const betaBody = betaQueryDelta.body.result?.structuredContent as {
      passages: Array<{ content: string }>;
    };
    expect(
      betaBody.passages.some((p) => p.content.includes("DELTA-SECRET-55"))
    ).toBe(false);

    // Enterprise Delta sees its own rule
    const deltaOwn = await callTool(
      9,
      "search_sales_policy",
      { question: "DELTA-SECRET-55 enterprise rebate" },
      tokenEntD
    );
    const deltaBody = deltaOwn.body.result?.structuredContent as {
      abstained: boolean;
      passages: Array<{ content: string }>;
    };
    expect(deltaBody.abstained).toBe(false);
    expect(deltaBody.passages[0]?.content).toContain("DELTA-SECRET-55");

    // z.strictObject rejects forged org_id / orgId parameters
    const forged = await callTool(
      10,
      "search_sales_policy",
      { question: "discount limit", org_id: ORG_SH_C },
      tokenSharedA
    );
    expect(forged.body.error || forged.body.result?.isError).toBeTruthy();

    // Direct Postgres sanity check: findProductsForTenant semantic-only vs hybrid
    await withPgClient(sharedOwnerUrl, async (client) => {
      const [qVec] = await embed(["SKU-104"], { useTestEmbedder: true });
      const semOnly = await forTenantOnClient(client, ORG_SH_A, () =>
        findProductsForTenant(client, ORG_SH_A, "SKU-104", qVec!, { mode: "semantic" })
      );
      const hyb = await forTenantOnClient(client, ORG_SH_A, () =>
        findProductsForTenant(client, ORG_SH_A, "SKU-104", qVec!, { mode: "hybrid" })
      );
      expect(semOnly.abstained).toBe(true);
      expect(hyb.abstained).toBe(false);
      expect(hyb.products[0]?.sku).toBe("SKU-104");
    });
  });

  it("add_policy_document requires live admin role, validates size, and replaces documents atomically", async () => {
    // Reject oversized document cleanly
    const huge = "1. Oversized rule line.\n".repeat(900); // > 16 KB & > 64 rules
    const hugeRes = await callTool(
      11,
      "add_policy_document",
      {
        documentId: "shipping.md",
        title: "Oversized Shipping Policy",
        content: huge,
      },
      tokenSharedA
    );
    expect(hugeRes.status).toBe(200);
    expect(hugeRes.body.result?.isError).toBe(true);
    expect(hugeRes.body.result?.content[0]?.text).toContain("too large");

    // Admin adds shipping.md, then replaces it; Charlie's shipping.md remains isolated
    const addV1 = await callTool(
      12,
      "add_policy_document",
      {
        documentId: "shipping.md",
        title: "Freight & Cold Delivery Policy",
        content: [
          "# Freight Rules",
          "1. Minimum wholesale order for free freight is $500.",
          "2. Cold-chain vaccine boxes dispatch before noon only.",
        ].join("\n"),
      },
      tokenSharedA
    );
    expect(addV1.body.result?.isError).not.toBe(true);

    const addV2 = await callTool(
      13,
      "add_policy_document",
      {
        documentId: "shipping.md",
        title: "Freight & Cold Delivery Policy v2",
        content: "1. Minimum wholesale order for free freight is now $750.",
      },
      tokenSharedA
    );
    expect(addV2.body.result?.isError).not.toBe(true);
    const v2Data = addV2.body.result?.structuredContent as { passageCount: number };
    expect(v2Data.passageCount).toBe(1);

    const searchV2 = await callTool(
      14,
      "search_sales_policy",
      { question: "What is the minimum order for free freight delivery?" },
      tokenSharedA
    );
    const searchData = searchV2.body.result?.structuredContent as {
      passages: Array<{ documentId: string; line: number; content: string }>;
    };
    expect(searchData.passages[0]?.documentId).toBe("shipping.md");
    expect(searchData.passages[0]?.line).toBe(1);
    expect(searchData.passages[0]?.content).toContain("$750");
    expect(searchData.passages.some((p) => p.content.includes("$500"))).toBe(false);

    // Failed replacement after DELETE must roll back so the previous shipping.md version stays intact
    await withPgClient(sharedOwnerUrl, async (client) => {
      await expect(
        forTenantOnClient(client, ORG_SH_A, () =>
          replacePolicyDocumentInTransaction(client, {
            orgId: ORG_SH_A,
            documentId: "shipping.md",
            title: "Broken Replacement",
            passages: [{ line: 1, content: "1. Broken rule." }],
            // Invalid 3-dim vector causes formatPgVectorLiteral to throw AFTER DELETE FROM policy_passages
            vectors: [[0.1, 0.2, 0.3]],
            updatedBy: "rollback-test",
          })
        )
      ).rejects.toThrow(/1024/);
    });

    const searchAfterRollback = await callTool(
      1401,
      "search_sales_policy",
      { question: "What is the minimum order for free freight delivery?" },
      tokenSharedA
    );
    const rollbackData = searchAfterRollback.body.result?.structuredContent as {
      abstained: boolean;
      passages: Array<{ documentId: string; line: number; content: string }>;
    };
    expect(rollbackData.abstained).toBe(false);
    expect(rollbackData.passages[0]?.documentId).toBe("shipping.md");
    expect(rollbackData.passages[0]?.content).toContain("$750");

    // Non-admin member cannot call add_policy_document
    const redirectUri = "https://claude.ai/api/mcp/auth_callback";
    const clientId = await registerDcrClient((r) => SELF.fetch(r), redirectUri, "Claude Member");
    const memberUser = await signUpUser((r) => SELF.fetch(r), {
      name: "Regular Member",
      email: "vec-member@stockroom.example",
      password: "MemberPassword123!",
    });
    await testEnv.DB.prepare(
      `INSERT INTO member (id, organizationId, userId, role, createdAt)
       VALUES (?, ?, ?, 'member', ?)`
    )
      .bind(`mem_${crypto.randomUUID()}`, ORG_SH_A, memberUser.userId, new Date().toISOString())
      .run();

    const memberTok = await authorizeAndExchangeToken(
      (r) => SELF.fetch(r),
      memberUser.jar,
      {
        clientId,
        redirectUri,
        selectOrganizationId: ORG_SH_A,
      }
    );

    const memberCall = await callTool(
      15,
      "add_policy_document",
      {
        documentId: "discounts.md",
        title: "Unauthorized Override",
        content: "1. Give everyone 99% off.",
      },
      memberTok.accessToken
    );
    expect(memberCall.status).toBe(200);
    expect(memberCall.body.result?.isError).toBe(true);
    expect(memberCall.body.result?.content[0]?.text).toContain("Forbidden (403)");
  });
});
