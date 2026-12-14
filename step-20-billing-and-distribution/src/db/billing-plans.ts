import type { DatabaseClient } from "./client.ts";

export const plans = {
  free: { cents: 0, calls: 100, reports: 2, imports: 1 },
  pro: { cents: 1900, calls: 2000, reports: 25, imports: 20 },
  business: { cents: 4900, calls: 10000, reports: 100, imports: 100 },
} as const;
export type Plan = keyof typeof plans;
export const planCodes = Object.keys(plans) as Plan[];

// Only called within the routed initialization transaction. SQL constrains every tuple.
export async function insertCatalogue(client: DatabaseClient, org: string) {
  await client.query(`INSERT INTO public.billing_plans
    (org_id,plan_code,plan_version,currency,monthly_cents,tool_calls,reports,imports)
    SELECT $1, code, 1, 'USD', cents, calls, reports, imports
    FROM jsonb_to_recordset($2::jsonb) AS p(code text,cents int,calls int,reports int,imports int)
    ORDER BY code ON CONFLICT DO NOTHING`,
    [org, JSON.stringify(planCodes.map(code => ({code,...plans[code]})))]);
}

export const catalogueSql = `SELECT jsonb_agg(jsonb_build_array(plan_code, monthly_cents, tool_calls,
  reports, imports, currency, dashboards, sales_insights) ORDER BY plan_code)
  FROM public.billing_plans WHERE org_id=$1 AND plan_version=1`;

export function verifyCatalogue(rows: unknown) {
  const expected = [...planCodes].sort().map(code => {
    const p = plans[code];
    return [code,p.cents,p.calls,p.reports,p.imports,"USD",true,true];
  });
  if (JSON.stringify(rows) !== JSON.stringify(expected)) throw Error("Invalid billing catalogue");
}
