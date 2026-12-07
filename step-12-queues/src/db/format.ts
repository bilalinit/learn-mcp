import type { Client } from "pg";
import { validateTenantSegment, type TenantContext } from "../auth/tenant";

/**
 * Coerce node-postgres numeric/bigint strings and numbers into finite JS numbers.
 */
export function toFiniteNumber(value: unknown, fieldName: string): number {
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new TypeError(`Expected finite number for ${fieldName}, received ${value}.`);
    }
    return value;
  }
  if (typeof value === "bigint") {
    const converted = Number(value);
    if (!Number.isFinite(converted)) {
      throw new TypeError(`BigInt overflow converting ${fieldName}.`);
    }
    return converted;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed.length === 0) {
      throw new TypeError(`Expected numeric string for ${fieldName}, received empty string.`);
    }
    const parsed = Number(trimmed);
    if (!Number.isFinite(parsed)) {
      throw new TypeError(`Invalid numeric string for ${fieldName}: "${trimmed}".`);
    }
    return parsed;
  }
  throw new TypeError(`Expected numeric value for ${fieldName}, received ${typeof value}.`);
}

export function toFiniteInt(value: unknown, fieldName: string): number {
  const num = toFiniteNumber(value, fieldName);
  if (!Number.isSafeInteger(num)) {
    throw new TypeError(`Expected safe integer for ${fieldName}, received ${num}.`);
  }
  return num;
}

export const MAX_QUERY_LIMIT = 25;

export function normalizeRowLimit(limit: number): number {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_QUERY_LIMIT) {
    throw new RangeError(
      `Expected integer limit between 1 and ${MAX_QUERY_LIMIT}, received ${limit}.`
    );
  }
  return limit;
}

export function roundMoney(value: unknown, fieldName: string): number {
  return Math.round(toFiniteNumber(value, fieldName) * 100) / 100;
}

export function formatUsd(value: number): string {
  return `$${(Math.round(value * 100) / 100).toFixed(2)}`;
}

export function cancelledScopeLabel(includeCancelled: boolean): string {
  return includeCancelled ? "including cancelled" : "excluding cancelled";
}

const ISO_DATE_REGEX = /^(\d{4})-(\d{2})-(\d{2})$/;

/**
 * Validate a strict `YYYY-MM-DD` calendar date string (rejecting e.g. `2026-02-30`).
 */
export function parseIsoDateString(raw: string): string | null {
  const trimmed = raw.trim();
  const match = ISO_DATE_REGEX.exec(trimmed);
  if (!match) {
    return null;
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const utc = new Date(Date.UTC(year, month - 1, day));
  if (
    utc.getUTCFullYear() !== year ||
    utc.getUTCMonth() + 1 !== month ||
    utc.getUTCDate() !== day
  ) {
    return null;
  }
  return trimmed;
}

/**
 * Validate optional `startDate` / `endDate` filters (`YYYY-MM-DD`) and enforce `startDate <= endDate`.
 */
export function parseIsoDateRange(
  rawStartDate?: string,
  rawEndDate?: string
):
  | { ok: true; startDate?: string; endDate?: string }
  | { ok: false; message: string } {
  let startDate: string | undefined;
  if (rawStartDate !== undefined) {
    const parsed = parseIsoDateString(rawStartDate);
    if (!parsed) {
      return {
        ok: false,
        message: `Invalid startDate "${rawStartDate}". Expected a valid YYYY-MM-DD calendar date.`,
      };
    }
    startDate = parsed;
  }

  let endDate: string | undefined;
  if (rawEndDate !== undefined) {
    const parsed = parseIsoDateString(rawEndDate);
    if (!parsed) {
      return {
        ok: false,
        message: `Invalid endDate "${rawEndDate}". Expected a valid YYYY-MM-DD calendar date.`,
      };
    }
    endDate = parsed;
  }

  if (startDate && endDate && startDate > endDate) {
    return {
      ok: false,
      message: `Invalid date range: startDate (${startDate}) must be on or before endDate (${endDate}).`,
    };
  }

  return { ok: true, startDate, endDate };
}

export function buildUnseededHint(tenant: TenantContext): string {
  return `No seeded sales rows found in Neon Postgres for company "${tenant.companyName}" (${tenant.orgId}). Call who_am_i to confirm your orgId, then run: npm run db:seed -- --org-id ${tenant.orgId}`;
}

/**
 * Validate `orgId` format and check whether the signed-in company has seeded data.
 */
export async function companyHasSeededSalesData(
  client: Client,
  orgId: string,
  includeStagingCheck: boolean
): Promise<boolean> {
  const safeOrgId = validateTenantSegment("orgId", orgId);
  const result = await client.query<{ has_data: boolean }>(
    `SELECT (
       EXISTS (SELECT 1 FROM public.orders WHERE org_id = $1)
       OR EXISTS (SELECT 1 FROM public.products WHERE org_id = $1)
       OR ($2::boolean AND EXISTS (SELECT 1 FROM staging.flat_sales WHERE org_id = $1))
     ) AS has_data`,
    [safeOrgId, includeStagingCheck]
  );
  return Boolean(result.rows[0]?.has_data);
}
