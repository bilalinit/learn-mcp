import type { Client } from "pg";
import { z } from "zod";
import {
  type TenantContext,
  tenantKey,
  validateTenantSegment,
} from "../auth/tenant";
import { logTenantError } from "./redact";

export const DEFAULT_CURRENCY = "PKR";
export const DEFAULT_TIMEZONE = "Asia/Karachi";
export const DEFAULT_ROUTINE_PO_LIMIT_PAISA = 10_000_000; // PKR 100,000.00
export const DEFAULT_MONTHLY_BUDGET_PAISA = 300_000_000; // PKR 3,000,000.00

export const companySettingsValueSchema = z.object({
  currency: z.literal("PKR"),
  timezone: z.string().min(1).max(64),
  routinePoLimitPaisa: z.number().int().min(0),
  monthlyBudgetPaisa: z.number().int().min(0),
  configured: z.boolean(),
  updatedBy: z.string().optional(),
  updatedAt: z.string().optional(),
});

export type CompanySettingsValue = z.infer<typeof companySettingsValueSchema>;

export interface UpdateCompanySettingsInput {
  timezone?: string;
  routinePoLimitPaisa?: number;
  monthlyBudgetPaisa?: number;
}

export const DEFAULT_COMPANY_SETTINGS = {
  currency: DEFAULT_CURRENCY,
  timezone: DEFAULT_TIMEZONE,
  routinePoLimitPaisa: DEFAULT_ROUTINE_PO_LIMIT_PAISA,
  monthlyBudgetPaisa: DEFAULT_MONTHLY_BUDGET_PAISA,
} as const;

function defaultSettings(): CompanySettingsValue {
  return {
    currency: DEFAULT_COMPANY_SETTINGS.currency,
    timezone: DEFAULT_COMPANY_SETTINGS.timezone,
    routinePoLimitPaisa: DEFAULT_COMPANY_SETTINGS.routinePoLimitPaisa,
    monthlyBudgetPaisa: DEFAULT_COMPANY_SETTINGS.monthlyBudgetPaisa,
    configured: false,
  };
}

/**
 * Load per-company purchasing policy settings from Postgres inside the active RLS transaction.
 */
export async function getCompanySettingsForTenant(
  client: Client,
  tenant: Pick<TenantContext, "orgId">
): Promise<CompanySettingsValue> {
  const safeOrgId = validateTenantSegment("orgId", tenant.orgId);
  const res = await client.query<{
    timezone: string;
    routine_po_limit_paisa: number | string;
    monthly_budget_paisa: number | string;
    updated_by: string;
    updated_at: Date | string;
  }>(
    `SELECT
       timezone,
       routine_po_limit_paisa,
       monthly_budget_paisa,
       updated_by,
       updated_at
     FROM public.company_settings
     WHERE org_id = $1
     LIMIT 1`,
    [safeOrgId]
  );

  const row = res.rows[0];
  if (!row) {
    return defaultSettings();
  }

  return {
    currency: DEFAULT_CURRENCY,
    timezone: row.timezone.trim() || DEFAULT_TIMEZONE,
    routinePoLimitPaisa: Number(row.routine_po_limit_paisa),
    monthlyBudgetPaisa: Number(row.monthly_budget_paisa),
    configured: true,
    updatedBy: row.updated_by,
    updatedAt:
      row.updated_at instanceof Date
        ? row.updated_at.toISOString()
        : new Date(row.updated_at).toISOString(),
  };
}

/**
 * Upsert per-company purchasing policy settings inside the active RLS transaction.
 */
export async function upsertCompanySettingsForTenant(
  client: Client,
  tenant: Pick<TenantContext, "orgId" | "userId">,
  input: UpdateCompanySettingsInput
): Promise<CompanySettingsValue> {
  const safeOrgId = validateTenantSegment("orgId", tenant.orgId);
  const safeUserId = validateTenantSegment("userId", tenant.userId);
  // Pair with the financial confirmation read even before a settings row exists.
  await client.query("SELECT pg_advisory_xact_lock(hashtext($1),hashtext('purchasing_policy'))",[safeOrgId]);
  const current = await getCompanySettingsForTenant(client, { orgId: safeOrgId });

  const nextTimezone = (input.timezone ?? current.timezone).trim() || DEFAULT_TIMEZONE;
  const nextRoutineLimit = Math.trunc(
    input.routinePoLimitPaisa ?? current.routinePoLimitPaisa
  );
  const nextMonthlyBudget = Math.trunc(
    input.monthlyBudgetPaisa ?? current.monthlyBudgetPaisa
  );

  const res = await client.query<{
    timezone: string;
    routine_po_limit_paisa: number | string;
    monthly_budget_paisa: number | string;
    updated_by: string;
    updated_at: Date | string;
  }>(
    `INSERT INTO public.company_settings (
       org_id,
       currency,
       timezone,
       routine_po_limit_paisa,
       monthly_budget_paisa,
       updated_by,
       updated_at
     )
     VALUES ($1, 'PKR', $2, $3, $4, $5, now())
     ON CONFLICT (org_id) DO UPDATE SET
       timezone = EXCLUDED.timezone,
       routine_po_limit_paisa = EXCLUDED.routine_po_limit_paisa,
       monthly_budget_paisa = EXCLUDED.monthly_budget_paisa,
       updated_by = EXCLUDED.updated_by,
       updated_at = now()
     RETURNING
       timezone,
       routine_po_limit_paisa,
       monthly_budget_paisa,
       updated_by,
       updated_at`,
    [safeOrgId, nextTimezone, nextRoutineLimit, nextMonthlyBudget, safeUserId]
  );

  const row = res.rows[0]!;
  return {
    currency: DEFAULT_CURRENCY,
    timezone: row.timezone.trim() || DEFAULT_TIMEZONE,
    routinePoLimitPaisa: Number(row.routine_po_limit_paisa),
    monthlyBudgetPaisa: Number(row.monthly_budget_paisa),
    configured: true,
    updatedBy: row.updated_by,
    updatedAt:
      row.updated_at instanceof Date
        ? row.updated_at.toISOString()
        : new Date(row.updated_at).toISOString(),
  };
}

export async function readCachedCompanySettings(
  kv: KVNamespace | undefined,
  tenant: Pick<TenantContext, "orgId" | "userId" | "requestId" | "tier">
): Promise<CompanySettingsValue | null> {
  if (!kv) {
    return null;
  }
  const key = tenantKey(tenant, "settings");
  try {
    const raw = await kv.get(key, "json");
    if (raw === null) {
      return null;
    }
    const parsed = companySettingsValueSchema.safeParse(raw);
    return parsed.success ? parsed.data : null;
  } catch (error) {
    logTenantError("Failed to read TENANT_SETTINGS cache:", tenant, error);
    return null;
  }
}

export async function writeCachedCompanySettings(
  kv: KVNamespace | undefined,
  tenant: Pick<TenantContext, "orgId" | "userId" | "requestId" | "tier">,
  settings: CompanySettingsValue
): Promise<void> {
  if (!kv) {
    return;
  }
  const key = tenantKey(tenant, "settings");
  try {
    await kv.put(key, JSON.stringify(settings), { expirationTtl: 60 });
  } catch (error) {
    logTenantError("Failed to write TENANT_SETTINGS cache:", tenant, error);
  }
}

export async function clearCachedCompanySettings(
  kv: KVNamespace | undefined,
  tenant: Pick<TenantContext, "orgId" | "userId" | "requestId" | "tier">
): Promise<boolean> {
  if (!kv) {
    return false;
  }
  const key = tenantKey(tenant, "settings");
  try {
    await kv.delete(key);
    return true;
  } catch (error) {
    logTenantError("Failed to clear TENANT_SETTINGS cache:", tenant, error);
    return false;
  }
}
