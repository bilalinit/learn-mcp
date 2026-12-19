/// <reference types="@cloudflare/vitest-plugin/types" />
import { env, SELF, applyD1Migrations, type D1Migration } from "cloudflare:test";
import { expect, it } from "vitest";
import { buildMcpRequest, callTool, provisionUserWithToken } from "./helpers/mcp-oauth";

it("requires authentication and returns model-readable dashboard and history through local OAuth", async () => {
  const local = env as unknown as {DB:D1Database; TEST_MIGRATIONS:D1Migration[]};
  await applyD1Migrations(local.DB,local.TEST_MIGRATIONS);
  const name = "get_dashboard_summary";
  const req = buildMcpRequest(1,"tools/call",{name,arguments:{}},undefined,name);
  expect((await SELF.fetch(req)).status).toBe(401);
  const {accessToken} = await provisionUserWithToken({
    name:"Read Test",email:"read-test@example.com",companyName:"Read Test Company",
  });
  const dashboard = await callTool(2,name,{},accessToken);
  expect(dashboard.status).toBe(200);
  expect(dashboard.body.result?.content[0].text).toContain("limit PKR");
  expect(dashboard.body.result?.structuredContent?.screen).toBe("dashboard");
  const history = await callTool(3,"list_audit_and_events",{},accessToken);
  expect(history.body.result?.content[0].text).toContain("No records found.");
});
