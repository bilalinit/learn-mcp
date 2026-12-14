import type { Client } from "pg";
import { z } from "zod";
import { type TenantContext, validateTenantSegment } from "../auth/tenant";
import { ClientSafeDatabaseError } from "./client";

export const MAX_PLAYBOOK_FIELD_LENGTH = 500;

export const DEFAULT_COMPANY_PLAYBOOK = {
  salesTargets:
    "No custom company sales targets configured yet. Review total revenue, order count, and average order value against prior months.",
  productTerms:
    "Use standard Stockroom catalog SKUs and historical order unit prices.",
  signOffSteps:
    "Share the draft summary with a company admin for final approval before external distribution.",
} as const;

export const companyPlaybookValueSchema = z.object({
  salesTargets: z.string().max(MAX_PLAYBOOK_FIELD_LENGTH),
  productTerms: z.string().max(MAX_PLAYBOOK_FIELD_LENGTH),
  signOffSteps: z.string().max(MAX_PLAYBOOK_FIELD_LENGTH),
  configured: z.boolean(),
  updatedBy: z.string().optional(),
  updatedAt: z.string().optional(),
});

export type CompanyPlaybookValue = z.infer<typeof companyPlaybookValueSchema>;

export interface UpdateCompanyPlaybookInput {
  salesTargets?: string;
  productTerms?: string;
  signOffSteps?: string;
}

// Explicit invisible Unicode fillers and variation selectors that belong to \p{L} or \p{M}.
const INVISIBLE_FILLERS_AND_SELECTORS_RE =
  /[\u115F\u1160\u17B4\u17B5\u2800\u3164\uFFA0\uFE00-\uFE0F\u{E0100}-\u{E01EF}]/gu;

// Visible-character allow-list: letters, combining marks, numbers, punctuation, symbols, spaces, tabs, newlines.
const NON_VISIBLE_CHAR_RE = /[^\p{L}\p{M}\p{N}\p{P}\p{S} \t\n]/gu;

/**
 * Normalize line endings and keep only visible characters (letters, marks, numbers,
 * punctuation, symbols, spaces, tabs, and newlines), stripping invisible Unicode tags,
 * fillers, soft hyphens, variation selectors, and bidi controls.
 */
export function sanitizePlaybookPlainText(raw: string): string {
  return raw
    .replace(/\r\n?/g, "\n")
    .replace(/[\u2028\u2029]/g, "\n")
    .replace(/\p{Zs}/gu, " ")
    .replace(INVISIBLE_FILLERS_AND_SELECTORS_RE, "")
    .replace(NON_VISIBLE_CHAR_RE, "")
    .trim();
}

function defaultPlaybook(): CompanyPlaybookValue {
  return {
    salesTargets: DEFAULT_COMPANY_PLAYBOOK.salesTargets,
    productTerms: DEFAULT_COMPANY_PLAYBOOK.productTerms,
    signOffSteps: DEFAULT_COMPANY_PLAYBOOK.signOffSteps,
    configured: false,
  };
}

/**
 * Load per-company playbook data from Postgres inside the active RLS transaction.
 */
export async function getCompanyPlaybookForTenant(
  client: Client,
  tenant: Pick<TenantContext, "orgId">
): Promise<CompanyPlaybookValue> {
  const safeOrgId = validateTenantSegment("orgId", tenant.orgId);
  const res = await client.query<{
    sales_targets: string;
    product_terms: string;
    sign_off_steps: string;
    updated_by: string;
    updated_at: Date | string;
  }>(
    `SELECT
       sales_targets,
       product_terms,
       sign_off_steps,
       updated_by,
       updated_at
     FROM public.company_playbooks
     WHERE org_id = $1
     LIMIT 1`,
    [safeOrgId]
  );

  const row = res.rows[0];
  if (!row) {
    return defaultPlaybook();
  }

  return {
    salesTargets: row.sales_targets,
    productTerms: row.product_terms,
    signOffSteps: row.sign_off_steps,
    configured: true,
    updatedBy: row.updated_by,
    updatedAt:
      row.updated_at instanceof Date
        ? row.updated_at.toISOString()
        : new Date(row.updated_at).toISOString(),
  };
}

function validateOptionalPlaybookField(
  fieldName: string,
  raw: string | undefined
): string | null {
  if (raw === undefined) {
    return null;
  }
  const clean = sanitizePlaybookPlainText(raw);
  if (clean.length === 0 || clean.length > MAX_PLAYBOOK_FIELD_LENGTH) {
    throw new ClientSafeDatabaseError(
      `${fieldName} must contain 1 to ${MAX_PLAYBOOK_FIELD_LENGTH} printable characters.`
    );
  }
  return clean;
}

/**
 * Upsert per-company playbook data inside the active RLS transaction, passing
 * NULL for omitted fields and merging atomically in SQL with COALESCE so
 * concurrent updates to distinct fields never overwrite each other.
 */
export async function upsertCompanyPlaybookForTenant(
  client: Client,
  tenant: Pick<TenantContext, "orgId" | "userId">,
  input: UpdateCompanyPlaybookInput
): Promise<CompanyPlaybookValue> {
  const safeOrgId = validateTenantSegment("orgId", tenant.orgId);
  const safeUserId = validateTenantSegment("userId", tenant.userId);

  const nextSalesTargets = validateOptionalPlaybookField(
    "salesTargets",
    input.salesTargets
  );
  const nextProductTerms = validateOptionalPlaybookField(
    "productTerms",
    input.productTerms
  );
  const nextSignOffSteps = validateOptionalPlaybookField(
    "signOffSteps",
    input.signOffSteps
  );

  const res = await client.query<{
    sales_targets: string;
    product_terms: string;
    sign_off_steps: string;
    updated_by: string;
    updated_at: Date | string;
  }>(
    `INSERT INTO public.company_playbooks (
       org_id,
       sales_targets,
       product_terms,
       sign_off_steps,
       updated_by,
       updated_at
     )
     VALUES (
       $1,
       COALESCE($2::text, $5),
       COALESCE($3::text, $6),
       COALESCE($4::text, $7),
       $8,
       now()
     )
     ON CONFLICT (org_id) DO UPDATE SET
       sales_targets = COALESCE($2::text, public.company_playbooks.sales_targets),
       product_terms = COALESCE($3::text, public.company_playbooks.product_terms),
       sign_off_steps = COALESCE($4::text, public.company_playbooks.sign_off_steps),
       updated_by = EXCLUDED.updated_by,
       updated_at = now()
     RETURNING
       sales_targets,
       product_terms,
       sign_off_steps,
       updated_by,
       updated_at`,
    [
      safeOrgId,
      nextSalesTargets,
      nextProductTerms,
      nextSignOffSteps,
      DEFAULT_COMPANY_PLAYBOOK.salesTargets,
      DEFAULT_COMPANY_PLAYBOOK.productTerms,
      DEFAULT_COMPANY_PLAYBOOK.signOffSteps,
      safeUserId,
    ]
  );

  const row = res.rows[0]!;
  return {
    salesTargets: row.sales_targets,
    productTerms: row.product_terms,
    signOffSteps: row.sign_off_steps,
    configured: true,
    updatedBy: row.updated_by,
    updatedAt:
      row.updated_at instanceof Date
        ? row.updated_at.toISOString()
        : new Date(row.updated_at).toISOString(),
  };
}
