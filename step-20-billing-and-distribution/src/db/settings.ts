import type { Client } from "pg";
import { z } from "zod";
import {
  type TenantContext,
  tenantKey,
  validateTenantSegment,
} from "../auth/tenant";
import { logTenantError } from "./redact";

export const DEFAULT_CURRENCY = "USD";
export const DEFAULT_FISCAL_YEAR_START = 1;
export const DEFAULT_SALES_THRESHOLD = 1000;

export const companySettingsValueSchema = z.object({
  currency: z.string().regex(/^[A-Z]{3}$/),
  fiscalYearStart: z.number().int().min(1).max(12),
  salesThreshold: z.number().min(0),
  configured: z.boolean(),
  updatedBy: z.string().optional(),
  updatedAt: z.string().optional(),
});

export type CompanySettingsValue = z.infer<typeof companySettingsValueSchema>;

export interface UpdateCompanySettingsInput {
  currency?: string;
  fiscalYearStart?: number;
  salesThreshold?: number;
}

function defaultSettings(): CompanySettingsValue {
  return {
    currency: DEFAULT_COMPANY_SETTINGS.currency,
    fiscalYearStart: DEFAULT_COMPANY_SETTINGS.fiscalYearStart,
    salesThreshold: DEFAULT_COMPANY_SETTINGS.salesThreshold,
    configured: false,
  };
}

export const DEFAULT_COMPANY_SETTINGS = {
  currency: DEFAULT_CURRENCY,
  fiscalYearStart: DEFAULT_FISCAL_YEAR_START,
  salesThreshold: DEFAULT_SALES_THRESHOLD,
} as const;

/**
 * Load per-company settings from Postgres inside the active RLS transaction.
 */
export async function getCompanySettingsForTenant(
  client: Client,
  tenant: Pick<TenantContext, "orgId">
): Promise<CompanySettingsValue> {
  const safeOrgId = validateTenantSegment("orgId", tenant.orgId);
  const res = await client.query<{
    currency: string;
    fiscal_year_start: number;
    sales_threshold: number;
    updated_by: string;
    updated_at: Date | string;
  }>(
    `SELECT
       currency::text AS currency,
       fiscal_year_start,
       sales_threshold::float8 AS sales_threshold,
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
    currency: row.currency.trim().toUpperCase(),
    fiscalYearStart: Number(row.fiscal_year_start),
    salesThreshold: Number(row.sales_threshold),
    configured: true,
    updatedBy: row.updated_by,
    updatedAt:
      row.updated_at instanceof Date
        ? row.updated_at.toISOString()
        : new Date(row.updated_at).toISOString(),
  };
}

/**
 * Upsert per-company settings inside the active RLS transaction, preserving any
 * omitted fields from the existing row (or defaults).
 */
export async function upsertCompanySettingsForTenant(
  client: Client,
  tenant: Pick<TenantContext, "orgId" | "userId">,
  input: UpdateCompanySettingsInput
): Promise<CompanySettingsValue> {
  const safeOrgId = validateTenantSegment("orgId", tenant.orgId);
  const safeUserId = validateTenantSegment("userId", tenant.userId);
  const current = await getCompanySettingsForTenant(client, { orgId: safeOrgId });

  const nextCurrency = (input.currency ?? current.currency).trim().toUpperCase();
  const nextFiscalYearStart = input.fiscalYearStart ?? current.fiscalYearStart;
  const nextSalesThreshold =
    Math.round((input.salesThreshold ?? current.salesThreshold) * 100) / 100;

  const res = await client.query<{
    currency: string;
    fiscal_year_start: number;
    sales_threshold: number;
    updated_by: string;
    updated_at: Date | string;
  }>(
    `INSERT INTO public.company_settings (
       org_id,
       currency,
       fiscal_year_start,
       sales_threshold,
       updated_by,
       updated_at
     )
     VALUES ($1, $2, $3, $4, $5, now())
     ON CONFLICT (org_id) DO UPDATE SET
       currency = EXCLUDED.currency,
       fiscal_year_start = EXCLUDED.fiscal_year_start,
       sales_threshold = EXCLUDED.sales_threshold,
       updated_by = EXCLUDED.updated_by,
       updated_at = now()
     RETURNING
       currency::text AS currency,
       fiscal_year_start,
       sales_threshold::float8 AS sales_threshold,
       updated_by,
       updated_at`,
    [safeOrgId, nextCurrency, nextFiscalYearStart, nextSalesThreshold, safeUserId]
  );

  const row = res.rows[0]!;
  return {
    currency: row.currency.trim().toUpperCase(),
    fiscalYearStart: Number(row.fiscal_year_start),
    salesThreshold: Number(row.sales_threshold),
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
