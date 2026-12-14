import {clearBilling} from "../helpers/billing";
/// <reference types="@cloudflare/vitest-plugin/types" />
import {
  type D1Migration,
  applyD1Migrations,
  env,
  SELF,
} from "cloudflare:test";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { tenantKey } from "../../src/auth/tenant";
import { formatPgVectorLiteral, testEmbedText } from "../../src/ai/embed";
import {
  forTenantOnClient,
  resolveDatabaseUrl,
  withHyperdriveClient,
  withPgClient,
} from "../../src/db/client";
import { forRoutedTenant } from "../../src/db/router";
import { seedOrgFromDemo } from "../../src/db/seed";
import { expectedTools } from "../fixtures/step-20-contract";
import {
  type CallToolResult,
  authorizeAndExchangeToken,
  clearAuthDb,
  createDeterministicOrgToken,
  postMcp,
  registerDcrClient,
  signUpUser,
} from "../helpers/mcp-oauth";

const ORG_A_SHARED = "org_tenancy_sh_a" + "_" + crypto.randomUUID().slice(0,8);
const ORG_C_SHARED = "org_tenancy_sh_c" + "_" + crypto.randomUUID().slice(0,8);
const ORG_B_ENT = "org_tenancy_ent_b" + "_" + crypto.randomUUID().slice(0,8);
const ORG_D_ENT_OTHER = "org_tenancy_ent_d" + "_" + crypto.randomUUID().slice(0,8);

async function cleanupTenancyOrgs(
  sharedUrl: string,
  enterpriseUrl: string
): Promise<void> {
  const pairs: Array<[string, string[]]> = [
    [sharedUrl, [ORG_A_SHARED, ORG_C_SHARED]],
    [enterpriseUrl, [ORG_B_ENT, ORG_D_ENT_OTHER]],
  ];

  for (const [dbUrl, orgIds] of pairs) {
    await withPgClient(dbUrl, async (client) => {
      for (const orgId of orgIds) {
        await forTenantOnClient(client, orgId, async () => {
          await clearBilling(client,orgId);
          await client.query("DELETE FROM public.policy_passages WHERE org_id = $1", [orgId]);
          await client.query("DELETE FROM public.policy_documents WHERE org_id = $1", [orgId]);
          await client.query("DELETE FROM public.company_playbooks WHERE org_id = $1", [orgId]);
          await client.query("DELETE FROM public.company_settings WHERE org_id = $1", [orgId]);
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

async function seedCustomCompanySales(
  dbUrl: string,
  orgId: string,
  prefix: string
): Promise<{ customerId: string; productId: string; orderId: string }> {
  const categoryId = `cat_${prefix}`;
  const customerId = `cust_${prefix}`;
  const productId = `prod_${prefix}`;
  const orderId = `ord_${prefix}_001`;

  await withPgClient(dbUrl, async (client) => {
    await forTenantOnClient(client, orgId, async () => {
      await client.query(
        `INSERT INTO public.categories (org_id, category_id, name, tax_rate)
         VALUES ($1, $2, $3, 0.0800)`,
        [orgId, categoryId, `Category ${prefix}`]
      );
      await client.query(
        `INSERT INTO public.customers (org_id, customer_id, name, email, city)
         VALUES ($1, $2, $3, $4, 'Karachi')`,
        [orgId, customerId, `Customer ${prefix}`, `${prefix}@example.test`]
      );
      await client.query(
        `INSERT INTO public.products (org_id, product_id, category_id, sku, name, catalog_price, is_active)
         VALUES ($1, $2, $3, $4, $5, 120.00, true)`,
        [orgId, productId, categoryId, `SKU-${prefix.toUpperCase()}`, `Product ${prefix}`]
      );
      await client.query(
        `INSERT INTO public.orders (org_id, order_id, customer_id, order_date, status)
         VALUES ($1, $2, $3, '2026-12-01', 'confirmed')`,
        [orgId, orderId, customerId]
      );
      await client.query(
        `INSERT INTO public.order_items (org_id, order_id, line_number, product_id, quantity, unit_price)
         VALUES ($1, $2, 1, $3, 3, 120.00)`,
        [orgId, orderId, productId]
      );
      const passageVec = formatPgVectorLiteral(
        testEmbedText(`Policy rule for ${prefix}: standard discount 10%.`)
      );
      await client.query(
        `INSERT INTO public.policy_documents (org_id, document_id, title, updated_by)
         VALUES ($1, 'discounts.md', $2, 'isolation-test')`,
        [orgId, `Discounts ${prefix}`]
      );
      await client.query(
        `INSERT INTO public.policy_passages (org_id, document_id, line, content, embedding)
         VALUES ($1, 'discounts.md', 1, $2, $3::vector(1024))`,
        [orgId, `1. Policy rule for ${prefix}: standard discount 10%.`, passageVec]
      );
    });
  });

  return { customerId, productId, orderId };
}

describe("Step 07 Cross-Tenant Isolation Suite (shared HYPERDRIVE vs dedicated HYPERDRIVE_ENTERPRISE)", () => {
  const testEnv = env as unknown as {
    DB: D1Database;
    TENANT_SETTINGS: KVNamespace;
    HYPERDRIVE?: Hyperdrive;
    HYPERDRIVE_ENTERPRISE?: Hyperdrive;
    TEST_DATABASE_URL?: string;
    TEST_ENTERPRISE_DATABASE_URL?: string;
    TEST_MIGRATIONS: D1Migration[];
  };

  let sharedOwnerUrl = "";
  let enterpriseOwnerUrl = "";
  let tokenA = "";
  let userIdA = "";
  let tokenB = "";
  let userIdB = "";
  let entFixtures: { customerId: string; productId: string; orderId: string };
  let sharedDecoyFixtures: { customerId: string; productId: string; orderId: string };
  let entDecoyFixtures: { customerId: string; productId: string; orderId: string };

  beforeAll(async () => {
    await applyD1Migrations(testEnv.DB, testEnv.TEST_MIGRATIONS);
    await clearAuthDb(testEnv.DB);
    const kvKeys = await testEnv.TENANT_SETTINGS.list();
    for (const key of kvKeys.keys) {
      await testEnv.TENANT_SETTINGS.delete(key.name);
    }

    sharedOwnerUrl = resolveDatabaseUrl({ DATABASE_URL: testEnv.TEST_DATABASE_URL });
    enterpriseOwnerUrl = resolveDatabaseUrl({
      DATABASE_URL: testEnv.TEST_ENTERPRISE_DATABASE_URL,
    });

    await cleanupTenancyOrgs(sharedOwnerUrl, enterpriseOwnerUrl);

    // Seed shared DB with Company A + decoy Company C.
    await withPgClient(sharedOwnerUrl, async (client) => {
      await seedOrgFromDemo(client, ORG_A_SHARED);
      await forTenantOnClient(client, ORG_A_SHARED, async () => {
        const passageVec = formatPgVectorLiteral(
          testEmbedText("Policy rule for shared_a: standard discount 15%.")
        );
        await client.query(
          `INSERT INTO public.policy_documents (org_id, document_id, title, updated_by)
           VALUES ($1, 'discounts.md', 'Discounts Shared A', 'isolation-test')`,
          [ORG_A_SHARED]
        );
        await client.query(
          `INSERT INTO public.policy_passages (org_id, document_id, line, content, embedding)
           VALUES ($1, 'discounts.md', 1, '1. Policy rule for shared_a: standard discount 15%.', $2::vector(1024))`,
          [ORG_A_SHARED, passageVec]
        );
      });
    });
    sharedDecoyFixtures = await seedCustomCompanySales(
      sharedOwnerUrl,
      ORG_C_SHARED,
      "shared_c"
    );

    // Seed enterprise DB with Company B + decoy Company D.
    entFixtures = await seedCustomCompanySales(
      enterpriseOwnerUrl,
      ORG_B_ENT,
      "ent_b"
    );
    entDecoyFixtures = await seedCustomCompanySales(
      enterpriseOwnerUrl,
      ORG_D_ENT_OTHER,
      "ent_d"
    );

    const authA = await createDeterministicOrgToken(testEnv.DB, {
      name: "Ayesha Shared",
      email: "ayesha-sh@stockroom.example",
      orgId: ORG_A_SHARED,
      companyName: "Shared Distributors A",
      role: "admin",
    });
    tokenA = authA.accessToken;
    userIdA = authA.userId;

    const authB = await createDeterministicOrgToken(testEnv.DB, {
      name: "Bilal Enterprise",
      email: "bilal-ent@stockroom.example",
      orgId: ORG_B_ENT,
      companyName: "Enterprise Retail B",
      role: "admin",
    });
    tokenB = authB.accessToken;
    userIdB = authB.userId;

    // Set Company B to enterprise tier in D1 tenants table.
    await testEnv.DB.prepare(
      `INSERT INTO "tenants" ("org_id", "tier", "db_binding_name", "created_at", "updated_at")
       VALUES (?, 'enterprise', 'HYPERDRIVE_ENTERPRISE', ?, ?)
       ON CONFLICT ("org_id") DO UPDATE SET
         "tier" = 'enterprise',
         "db_binding_name" = 'HYPERDRIVE_ENTERPRISE',
         "updated_at" = excluded."updated_at"`
    )
      .bind(ORG_B_ENT, new Date().toISOString(), new Date().toISOString())
      .run();
  });

  afterAll(async () => {
    await cleanupTenancyOrgs(sharedOwnerUrl, enterpriseOwnerUrl);
  });

  it("blocks guessed order/customer/product IDs across shared and enterprise tiers with oracle-free errors", async () => {
    // Company A (shared) querying with Company B's (enterprise) customer/product IDs returns 0 orders.
    const aListByBCust = await postMcp<CallToolResult>(
      1,
      "tools/call",
      { name: "list_orders", arguments: { customerId: entFixtures.customerId } },
      tokenA,
      "list_orders"
    );
    expect(aListByBCust.body.result?.structuredContent).toMatchObject({
      companyId: ORG_A_SHARED,
      returned: 0,
      orders: [],
    });

    const aListByBProd = await postMcp<CallToolResult>(
      2,
      "tools/call",
      { name: "list_orders", arguments: { productId: entFixtures.productId } },
      tokenA,
      "list_orders"
    );
    expect(aListByBProd.body.result?.structuredContent).toMatchObject({
      companyId: ORG_A_SHARED,
      returned: 0,
      orders: [],
    });

    // Company A calling create_order with Company B's IDs gets identical error to nonexistent IDs.
    const aCreateCrossCust = await postMcp<CallToolResult>(
      3,
      "tools/call",
      {
        name: "create_order",
        arguments: {
          customerId: entFixtures.customerId,
          items: [{ productId: "prod_sku_101", quantity: 1 }],
        },
      },
      tokenA,
      "create_order"
    );
    const aCreateMissingCust = await postMcp<CallToolResult>(
      4,
      "tools/call",
      {
        name: "create_order",
        arguments: {
          customerId: "cust_definitely_does_not_exist",
          items: [{ productId: "prod_sku_101", quantity: 1 }],
        },
      },
      tokenA,
      "create_order"
    );
    expect(aCreateCrossCust.body.result?.isError).toBe(true);
    expect(aCreateMissingCust.body.result?.isError).toBe(true);
    expect(aCreateCrossCust.body.result?.content[0]?.text).toBe(
      aCreateMissingCust.body.result?.content[0]?.text?.replace(
        "cust_definitely_does_not_exist",
        entFixtures.customerId
      )
    );

    // Company B (enterprise) querying with Company A's (shared) IDs returns 0 orders and identical create_order error.
    const bListByACust = await postMcp<CallToolResult>(
      5,
      "tools/call",
      { name: "list_orders", arguments: { customerId: "cust_karachi_foods" } },
      tokenB,
      "list_orders"
    );
    expect(bListByACust.body.result?.structuredContent).toMatchObject({
      companyId: ORG_B_ENT,
      returned: 0,
      orders: [],
    });

    const bCreateCrossProd = await postMcp<CallToolResult>(
      6,
      "tools/call",
      {
        name: "create_order",
        arguments: {
          customerId: entFixtures.customerId,
          items: [{ productId: "prod_sku_101", quantity: 1 }],
        },
      },
      tokenB,
      "create_order"
    );
    const bCreateMissingProd = await postMcp<CallToolResult>(
      7,
      "tools/call",
      {
        name: "create_order",
        arguments: {
          customerId: entFixtures.customerId,
          items: [{ productId: "prod_missing_999", quantity: 1 }],
        },
      },
      tokenB,
      "create_order"
    );
    expect(bCreateCrossProd.body.result?.isError).toBe(true);
    expect(bCreateMissingProd.body.result?.isError).toBe(true);
    expect(bCreateCrossProd.body.result?.content[0]?.text).toBe(
      bCreateMissingProd.body.result?.content[0]?.text?.replace(
        "prod_missing_999",
        "prod_sku_101"
      )
    );

    // Same-DB decoy isolation: Company A probing Company C (both in neondb) and
    // Company B probing Company D (both in neondb_enterprise) return 0 rows and oracle-free errors.
    const aListSameDbDecoy = await postMcp<CallToolResult>(
      8,
      "tools/call",
      { name: "list_orders", arguments: { customerId: sharedDecoyFixtures.customerId } },
      tokenA,
      "list_orders"
    );
    expect(aListSameDbDecoy.body.result?.structuredContent).toMatchObject({
      companyId: ORG_A_SHARED,
      returned: 0,
      orders: [],
    });

    const aCreateSameDbDecoy = await postMcp<CallToolResult>(
      9,
      "tools/call",
      {
        name: "create_order",
        arguments: {
          customerId: sharedDecoyFixtures.customerId,
          items: [{ productId: sharedDecoyFixtures.productId, quantity: 1 }],
        },
      },
      tokenA,
      "create_order"
    );
    expect(aCreateSameDbDecoy.body.result?.isError).toBe(true);
    expect(aCreateSameDbDecoy.body.result?.content[0]?.text).toBe(
      `Customer "${sharedDecoyFixtures.customerId}" was not found for your company.`
    );

    const bListSameDbDecoy = await postMcp<CallToolResult>(
      10,
      "tools/call",
      { name: "list_orders", arguments: { productId: entDecoyFixtures.productId } },
      tokenB,
      "list_orders"
    );
    expect(bListSameDbDecoy.body.result?.structuredContent).toMatchObject({
      companyId: ORG_B_ENT,
      returned: 0,
      orders: [],
    });

    const bCreateSameDbDecoy = await postMcp<CallToolResult>(
      11,
      "tools/call",
      {
        name: "create_order",
        arguments: {
          customerId: entFixtures.customerId,
          items: [{ productId: entDecoyFixtures.productId, quantity: 1 }],
        },
      },
      tokenB,
      "create_order"
    );
    expect(bCreateSameDbDecoy.body.result?.isError).toBe(true);
    expect(bCreateSameDbDecoy.body.result?.content[0]?.text).toBe(
      `One or more products were not found or are inactive for your company: ${entDecoyFixtures.productId}.`
    );
  });

  it("rejects forged org_id/user_id inputs on every tool and keeps resources/prompts/switch_company closed", async () => {
    const listRes = await postMcp<{ tools: Array<{ name: string }> }>(
      10,
      "tools/list",
      {},
      tokenA
    );
    const toolNames = (listRes.body.result?.tools ?? []).map((t) => t.name);
    expect(toolNames.sort()).toEqual(Object.keys(expectedTools).sort());

    const forgedPayloads: Array<[string, Record<string, unknown>]> = [
      ["get_my_plan",{orgId:ORG_B_ENT}],["upgrade_plan",{plan:"pro",orgId:ORG_B_ENT}],
      ["who_am_i", { orgId: ORG_B_ENT }],
      ["list_my_companies", { userId: userIdB }],
      ["list_company_members", { org_id: ORG_B_ENT }],
      ["get_company_settings", { orgId: ORG_B_ENT }],
      ["update_company_settings", { org_id: ORG_B_ENT, currency: "EUR" }],
      ["update_company_playbook", { org_id: ORG_B_ENT, salesTargets: "Forged" }],
      ["invite_member", { orgId: ORG_B_ENT, email: "x@example.test", role: "member" }],
      ["remove_member", { user_id: userIdB, email: "bilal-ent@stockroom.example" }],
      ["describe_schema", { orgId: ORG_B_ENT }],
      ["answer_business_question", { org_id: ORG_B_ENT, question: "monthly_revenue" }],
      ["compare_designs", { orgId: ORG_B_ENT, comparison: "revenue_by_city" }],
      ["list_orders", { org_id: ORG_B_ENT }],
      ["list_recent_events", { orgId: ORG_B_ENT }],
      ["open_order_form", { orgId: ORG_B_ENT }],
      ["get_sales_summary", { orgId: ORG_B_ENT, groupBy: "month" }],
      ["get_sales_insights", { org_id: ORG_B_ENT, kind: "comparison", month: "2026-02" }],
      [
        "create_order",
        {
          org_id: ORG_B_ENT,
          customerId: "cust_karachi_foods",
          items: [{ productId: "prod_sku_101", quantity: 1 }],
        },
      ],
      [
        "add_to_draft",
        {
          org_id: ORG_B_ENT,
          customerId: "cust_karachi_foods",
          items: [{ productId: "prod_sku_101", quantity: 1 }],
        },
      ],
      ["view_draft", { user_id: userIdB }],
      ["clear_draft", { orgId: ORG_B_ENT }],
      ["submit_draft", { org_id: ORG_B_ENT }],
      ["search_sales_policy", { org_id: ORG_B_ENT, question: "discount limit" }],
      ["find_products", { orgId: ORG_B_ENT, query: "vaccines cold" }],
      [
        "add_policy_document",
        {
          org_id: ORG_B_ENT,
          documentId: "discounts.md",
          title: "Forged",
          content: "1. Rule.",
        },
      ],
      [
        "bulk_import_orders",
        {
          org_id: ORG_B_ENT,
          csv: "customer_id,product_id,quantity\ncust_a,prod_a,1",
        },
      ],
      ["get_import_status", { org_id: ORG_B_ENT, importId: "imp_fake" }],
      ["start_sales_report", { org_id: ORG_B_ENT, reportYear: 2026 }],
      ["generate_sales_report", { org_id: ORG_B_ENT, reportYear: 2026 }],
      ["get_report_status", { org_id: ORG_B_ENT, runId: "rpt_fake" }],
      ["approve_report", { org_id: ORG_B_ENT, runId: "rpt_fake" }],
    ];

    expect(forgedPayloads.map(([name]) => name).sort()).toEqual(toolNames);
    for (const [name, args] of forgedPayloads) {
      const res = await postMcp<CallToolResult>(
        11,
        "tools/call",
        { name, arguments: args },
        tokenA,
        name
      );
      expect(res.body.result?.isError, `${name} must reject forged tenant arg`).toBe(true);
      expect(res.body.result?.content[0]?.text, name).toContain("Unrecognized key");
    }

    // Resource URIs and prompts are not exposed and must never leak another company's URI.
    const resRead = await postMcp<unknown>(
      12,
      "resources/read",
      { uri: `stockroom://org/${ORG_B_ENT}/settings` },
      tokenA
    );
    expect(resRead.body.error).toBeDefined();
    expect(JSON.stringify(resRead.body)).not.toContain("Enterprise Retail B");

    const promptGet = await postMcp<unknown>(
      13,
      "prompts/get",
      { name: "company_summary", arguments: { orgId: ORG_B_ENT } },
      tokenA
    );
    expect(promptGet.body.error).toBeDefined();
  });

  it("isolates KV TENANT_SETTINGS keys and proves RLS blocks un-WHERE'd queries on shared and enterprise DBs", async () => {
    await postMcp<CallToolResult>(
      20,
      "tools/call",
      {
        name: "update_company_settings",
        arguments: { currency: "EUR", fiscalYearStart: 4, salesThreshold: 500 },
      },
      tokenA,
      "update_company_settings"
    );
    await postMcp<CallToolResult>(
      21,
      "tools/call",
      {
        name: "update_company_settings",
        arguments: { currency: "PKR", fiscalYearStart: 7, salesThreshold: 2500 },
      },
      tokenB,
      "update_company_settings"
    );

    // Populate both KV keys via get_company_settings.
    await postMcp<CallToolResult>(
      22,
      "tools/call",
      { name: "get_company_settings", arguments: {} },
      tokenA,
      "get_company_settings"
    );
    await postMcp<CallToolResult>(
      23,
      "tools/call",
      { name: "get_company_settings", arguments: {} },
      tokenB,
      "get_company_settings"
    );

    expect(await testEnv.TENANT_SETTINGS.get("settings")).toBeNull();
    expect(
      await testEnv.TENANT_SETTINGS.get(tenantKey(ORG_A_SHARED, "settings"), "json")
    ).toMatchObject({ currency: "EUR" });
    expect(
      await testEnv.TENANT_SETTINGS.get(tenantKey(ORG_B_ENT, "settings"), "json")
    ).toMatchObject({ currency: "PKR" });

    // Updating A clears only A's KV key, leaving B's intact.
    await postMcp<CallToolResult>(
      24,
      "tools/call",
      { name: "update_company_settings", arguments: { currency: "GBP" } },
      tokenA,
      "update_company_settings"
    );
    expect(
      await testEnv.TENANT_SETTINGS.get(tenantKey(ORG_A_SHARED, "settings"))
    ).toBeNull();
    expect(
      await testEnv.TENANT_SETTINGS.get(tenantKey(ORG_B_ENT, "settings"), "json")
    ).toMatchObject({ currency: "PKR" });

    // Query with WHERE clause intentionally removed: RLS still blocks decoy rows on BOTH shared and enterprise DBs.
    const bindings = {
      HYPERDRIVE: testEnv.HYPERDRIVE,
      HYPERDRIVE_ENTERPRISE: testEnv.HYPERDRIVE_ENTERPRISE,
    };

    const sharedContext = {
      orgId: ORG_A_SHARED,
      userId: userIdA,
      role: "admin" as const,
      tier: "shared" as const,
      dbBindingName: "HYPERDRIVE" as const,
      requestId: "req_rls_shared",
      userName: "Ayesha Shared",
      companyName: "Shared Distributors A",
    };

    const sharedUnfiltered = await forRoutedTenant(
      bindings,
      sharedContext,
      async (client) => {
        const ordersRes = await client.query<{ org_id: string; order_id: string }>(
          "SELECT org_id, order_id FROM public.orders"
        );
        const docsRes = await client.query<{ org_id: string; document_id: string }>(
          "SELECT org_id, document_id FROM public.policy_documents"
        );
        const passagesRes = await client.query<{ org_id: string; document_id: string; line: number }>(
          "SELECT org_id, document_id, line FROM public.policy_passages"
        );
        return {
          orders: ordersRes.rows,
          docs: docsRes.rows,
          passages: passagesRes.rows,
        };
      }
    );
    expect(sharedUnfiltered.orders.length).toBeGreaterThan(0);
    expect(sharedUnfiltered.orders.every((r) => r.org_id === ORG_A_SHARED)).toBe(true);
    expect(sharedUnfiltered.orders.some((r) => r.org_id === ORG_C_SHARED)).toBe(false);
    expect(sharedUnfiltered.docs).toEqual([
      { org_id: ORG_A_SHARED, document_id: "discounts.md" },
    ]);
    expect(sharedUnfiltered.passages).toEqual([
      { org_id: ORG_A_SHARED, document_id: "discounts.md", line: 1 },
    ]);

    const enterpriseContext = {
      orgId: ORG_B_ENT,
      userId: userIdB,
      role: "admin" as const,
      tier: "enterprise" as const,
      dbBindingName: "HYPERDRIVE_ENTERPRISE" as const,
      requestId: "req_rls_ent",
      userName: "Bilal Enterprise",
      companyName: "Enterprise Retail B",
    };

    const enterpriseUnfiltered = await forRoutedTenant(
      bindings,
      enterpriseContext,
      async (client) => {
        const ordersRes = await client.query<{ org_id: string; order_id: string }>(
          "SELECT org_id, order_id FROM public.orders"
        );
        const docsRes = await client.query<{ org_id: string; document_id: string }>(
          "SELECT org_id, document_id FROM public.policy_documents"
        );
        const passagesRes = await client.query<{ org_id: string; document_id: string; line: number }>(
          "SELECT org_id, document_id, line FROM public.policy_passages"
        );
        return {
          orders: ordersRes.rows,
          docs: docsRes.rows,
          passages: passagesRes.rows,
        };
      }
    );
    expect(enterpriseUnfiltered.orders).toEqual([
      { org_id: ORG_B_ENT, order_id: entFixtures.orderId },
    ]);
    expect(enterpriseUnfiltered.docs).toEqual([
      { org_id: ORG_B_ENT, document_id: "discounts.md" },
    ]);
    expect(enterpriseUnfiltered.passages).toEqual([
      { org_id: ORG_B_ENT, document_id: "discounts.md", line: 1 },
    ]);

    // Cross-company INSERT probe into policy_documents must fail WITH CHECK (42501) on both DBs.
    for (const [ctx, targetOrg] of [
      [sharedContext, ORG_C_SHARED],
      [enterpriseContext, ORG_D_ENT_OTHER],
    ] as const) {
      let pgCode = "";
      try {
        await forRoutedTenant(bindings, ctx, async (client) => {
          await client.query(
            `INSERT INTO public.policy_documents (org_id, document_id, title, updated_by)
             VALUES ($1, 'forged.md', 'Forged Policy', 'attacker')`,
            [targetOrg]
          );
        });
      } catch (err) {
        pgCode = (err as { code?: string }).code ?? "";
      }
      expect(pgCode, `cross-company INSERT probe for ${targetOrg}`).toBe("42501");
    }

    // Unset app.tenant_id returns 0 rows on both Hyperdrive configs across settings & vector tables.
    for (const hd of [testEnv.HYPERDRIVE, testEnv.HYPERDRIVE_ENTERPRISE]) {
      const counts = await withHyperdriveClient(hd, async (client) => {
        const s = await client.query("SELECT org_id FROM public.company_settings");
        const d = await client.query("SELECT org_id FROM public.policy_documents");
        const p = await client.query("SELECT org_id FROM public.policy_passages");
        return [s.rows.length, d.rows.length, p.rows.length];
      });
      expect(counts).toEqual([0, 0, 0]);
    }
  });

  it("blocks switching to a non-member company, demoted admin calls, removed member access, and unverified/mismatched invitations", async () => {
    // 1. User signed into personal workspace cannot switch activeOrganizationId to ORG_B_ENT.
    const { userId: outsiderId, jar: outsiderJar } = await signUpUser(
      (r) => SELF.fetch(r),
      {
        name: "Outsider Omar",
        email: "omar-outsider@stockroom.example",
        password: "StrongPass!2026",
      }
    );

    const switchRes = await SELF.fetch(
      "http://localhost/api/auth/organization/set-active",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: "http://localhost",
          Cookie: outsiderJar.toHeader(),
        },
        body: JSON.stringify({ organizationId: ORG_B_ENT }),
      }
    );
    expect(switchRes.ok).toBe(false);

    const sessionCheck = await testEnv.DB.prepare(
      `SELECT "activeOrganizationId" FROM "session" WHERE "userId" = ?`
    )
      .bind(outsiderId)
      .first<{ activeOrganizationId: string | null }>();
    expect(sessionCheck?.activeOrganizationId).not.toBe(ORG_B_ENT);

    // 2. Invitation checks: unverified and mismatched emails fail on GET and POST /accept-invitation.
    const invRes = await postMcp<CallToolResult>(
      30,
      "tools/call",
      {
        name: "invite_member",
        arguments: { email: "omar-outsider@stockroom.example", role: "member" },
      },
      tokenA,
      "invite_member"
    );
    const invId = String(invRes.body.result?.structuredContent?.invitationId);

    const unverifiedGet = await SELF.fetch(
      `http://localhost/accept-invitation?id=${encodeURIComponent(invId)}`,
      { headers: { Cookie: outsiderJar.toHeader() } }
    );
    expect(unverifiedGet.status).toBe(403);

    // Better Auth's stock /organization/accept-invitation endpoint must also reject unverified users (403).
    const stockUnverifiedAccept = await SELF.fetch(
      "http://localhost/api/auth/organization/accept-invitation",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: "http://localhost",
          Cookie: outsiderJar.toHeader(),
        },
        body: JSON.stringify({ invitationId: invId }),
      }
    );
    expect(stockUnverifiedAccept.status).toBe(403);
    const stockAcceptBody = (await stockUnverifiedAccept.json()) as {
      code?: string;
      message?: string;
    };
    expect(stockAcceptBody.code).toBe(
      "EMAIL_VERIFICATION_REQUIRED_BEFORE_ACCEPTING_OR_REJECTING_INVITATION"
    );

    const { jar: mismatchJar } = await signUpUser((r) => SELF.fetch(r), {
      name: "Mismatch User",
      email: "mismatch@stockroom.example",
      password: "StrongPass!2026",
    });
    await testEnv.DB.prepare(
      `UPDATE "user" SET "emailVerified" = 1 WHERE "email" IN (?, ?)`
    )
      .bind("omar-outsider@stockroom.example", "mismatch@stockroom.example")
      .run();

    const mismatchGet = await SELF.fetch(
      `http://localhost/accept-invitation?id=${encodeURIComponent(invId)}`,
      { headers: { Cookie: mismatchJar.toHeader() } }
    );
    expect(mismatchGet.status).toBe(403);
    expect(await mismatchGet.text()).not.toContain("Shared Distributors A");

    const mismatchPost = await SELF.fetch("http://localhost/accept-invitation", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Cookie: mismatchJar.toHeader(),
      },
      body: JSON.stringify({ id: invId }),
    });
    expect(mismatchPost.status).toBe(403);

    // 3. Demoted admin loses admin tool access immediately on the next call, and removal revokes all tools.
    const clientA2 = await registerDcrClient(
      (r) => SELF.fetch(r),
      "https://claude.ai/api/mcp/auth_callback",
      "Claude Admin A2"
    );
    const { userId: adminA2Id, jar: jarA2 } = await signUpUser(
      (r) => SELF.fetch(r),
      {
        name: "Admin Two",
        email: "admin-a2@stockroom.example",
        password: "StrongPass!2026",
      }
    );
    await testEnv.DB.prepare(
      `INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt")
       VALUES (?, ?, ?, 'admin', ?)`
    )
      .bind(
        "mem_a2_" + crypto.randomUUID().slice(0, 8),
        ORG_A_SHARED,
        adminA2Id,
        new Date().toISOString()
      )
      .run();

    const adminA2 = await authorizeAndExchangeToken(
      (r) => SELF.fetch(r),
      jarA2,
      {
        clientId: clientA2,
        redirectUri: "https://claude.ai/api/mcp/auth_callback",
        selectOrganizationId: ORG_A_SHARED,
      }
    );
    expect(adminA2.orgId).toBe(ORG_A_SHARED);

    // Demote adminA2 -> member in D1.
    await testEnv.DB.prepare(
      `UPDATE "member" SET "role" = 'member' WHERE "userId" = ? AND "organizationId" = ?`
    )
      .bind(adminA2.userId, ORG_A_SHARED)
      .run();

    for (const [toolName, args] of [
      ["list_company_members", {}],
      ["update_company_settings", { currency: "USD" }],
      ["invite_member", { email: "new@example.test", role: "member" }],
      ["remove_member", { email: "ayesha-sh@stockroom.example" }],
    ] as const) {
      const res = await postMcp<CallToolResult>(
        31,
        "tools/call",
        { name: toolName, arguments: args },
        adminA2.accessToken,
        toolName
      );
      expect(res.body.result?.isError, `${toolName} must reject demoted admin`).toBe(
        true
      );
      expect(res.body.result?.content[0]?.text).toContain("403");
    }

    // Remove adminA2 via primary admin tokenA -> immediate 403 on ANY tool call.
    const rmRes = await postMcp<CallToolResult>(
      32,
      "tools/call",
      {
        name: "remove_member",
        arguments: { email: "admin-a2@stockroom.example" },
      },
      tokenA,
      "remove_member"
    );
    expect(rmRes.body.result?.isError).not.toBe(true);

    for (const [toolName, args] of [
      ["who_am_i", {}],
      ["list_my_companies", {}],
      ["get_company_settings", {}],
      ["list_orders", {}],
    ] as const) {
      const denied = await postMcp<CallToolResult>(
        33,
        "tools/call",
        { name: toolName, arguments: args },
        adminA2.accessToken,
        toolName
      );
      expect(denied.status).toBe(403);
    }

    // Refresh token issued for the removed member also fails immediately.
    expect(adminA2.refreshToken).toBeTruthy();
    const refreshRes = await SELF.fetch("http://localhost/api/auth/oauth2/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: adminA2.refreshToken!,
        client_id: adminA2.clientId,
      }).toString(),
    });
    expect(refreshRes.ok).toBe(false);
  });

  it("refuses a task ID from another company exactly like a missing one over MCP", async () => {
    const foreignSharedId = "rpt_iso_foreign_shared";
    const foreignEnterpriseId = "rpt_iso_foreign_ent";
    const missingId = "rpt_iso_missing";

    await withPgClient(sharedOwnerUrl, (client) =>
      forTenantOnClient(client, ORG_C_SHARED, () =>
        client.query(
          `INSERT INTO public.sales_reports
             (org_id, run_id, starter_user_id, report_year, window_start, window_end, status, current_step)
           VALUES ($1, $2, $3, 2026, '2026-01-01', '2027-01-01', 'running', 'queued')
           ON CONFLICT (org_id, run_id) DO NOTHING`,
          [ORG_C_SHARED, foreignSharedId, userIdA]
        )
      )
    );
    await withPgClient(enterpriseOwnerUrl, (client) =>
      forTenantOnClient(client, ORG_B_ENT, () =>
        client.query(
          `INSERT INTO public.sales_reports
             (org_id, run_id, starter_user_id, report_year, window_start, window_end, status, current_step)
           VALUES ($1, $2, $3, 2026, '2026-01-01', '2027-01-01', 'running', 'queued')
           ON CONFLICT (org_id, run_id) DO NOTHING`,
          [ORG_B_ENT, foreignEnterpriseId, userIdB]
        )
      )
    );

    try {
      for (const method of ["tasks/get", "tasks/cancel", "tasks/update"] as const) {
        for (const foreignId of [foreignSharedId, foreignEnterpriseId]) {
          const extra = method === "tasks/update" ? { inputResponses: {} } : {};
          // tasks/* mirror params.taskId into the Mcp-Name header.
          const foreign = await postMcp<unknown>(
            40,
            method,
            { taskId: foreignId, ...extra },
            tokenA,
            foreignId
          );
          const missing = await postMcp<unknown>(
            41,
            method,
            { taskId: missingId, ...extra },
            tokenA,
            missingId
          );
          expect(foreign.body.error?.code).toBe(-32602);
          expect(foreign.body.error?.message).toBe(`Task "${foreignId}" was not found.`);
          expect(missing.body.error?.code).toBe(-32602);
          expect(missing.body.error?.message).toBe(`Task "${missingId}" was not found.`);
        }
      }

      // Neither foreign row was cancelled or changed.
      await withPgClient(sharedOwnerUrl, (client) =>
        forTenantOnClient(client, ORG_C_SHARED, async () => {
          const row = await client.query(
            "SELECT status FROM public.sales_reports WHERE org_id = $1 AND run_id = $2",
            [ORG_C_SHARED, foreignSharedId]
          );
          expect(row.rows[0]?.status).toBe("running");
        })
      );
    } finally {
      await withPgClient(sharedOwnerUrl, (client) =>
        forTenantOnClient(client, ORG_C_SHARED, () =>
          client.query("DELETE FROM public.sales_reports WHERE org_id = $1", [ORG_C_SHARED])
        )
      );
      await withPgClient(enterpriseOwnerUrl, (client) =>
        forTenantOnClient(client, ORG_B_ENT, () =>
          client.query("DELETE FROM public.sales_reports WHERE org_id = $1", [ORG_B_ENT])
        )
      );
    }
  });
});
