import { type TenantScope, tenantObjectName } from "../auth/tenant";
import type { CreatableOrderStatus } from "../db/orders";
import type { UserState } from "./user-state";

export const WRITE_RATE_LIMIT_PER_MINUTE = 20;
export const WRITE_RATE_LIMIT_WINDOW_MS = 60_000;
/** Step 19: separate, higher bucket for expensive AI-backed read tools. */
export const AI_READ_RATE_LIMIT_PER_MINUTE = 60;
export type RateLimitBucket = "write" | "ai_read";
export const DRAFT_TTL_MS = 24 * 60 * 60 * 1000;
export const MAX_DRAFT_ITEMS = 25;
export const MAX_DRAFT_ITEM_QUANTITY = 10_000;
export const MAX_DRAFT_ID_FIELD_LENGTH = 128;
export const DRAFT_ENTITY_ID_REGEX = /^[A-Za-z0-9._-]+$/;

export interface DraftOrderItem {
  productId: string;
  quantity: number;
}

export interface DraftOrderState {
  draftId: string;
  version: number;
  customerId?: string;
  orderDate?: string;
  status: CreatableOrderStatus;
  items: DraftOrderItem[];
  updatedAt: string;
  expiresAt: string;
}

export interface UpsertDraftInput {
  customerId?: string;
  orderDate?: string;
  status?: CreatableOrderStatus;
  items?: DraftOrderItem[];
  mode: "add" | "set";
}

export type UpsertDraftResult =
  | { ok: true; draft: DraftOrderState }
  | { ok: false; message: string };

export interface ClearDraftResult {
  cleared: boolean;
  previousDraftId?: string;
}

export type RateLimitCheckResult =
  | {
      allowed: true;
      limit: number;
      used: number;
      remaining: number;
    }
  | {
      allowed: false;
      limit: number;
      used: number;
      remaining: 0;
      retryAfterSeconds: number;
      retryAt: string;
    };

/**
 * Derive the Durable Object instance name strictly from verified company and user IDs
 * (`org:<orgId>:user:<userId>`), never from untrusted tool arguments.
 */
export function getUserStateObjectName(
  tenant: Pick<TenantScope, "orgId" | "userId">
): string {
  return tenantObjectName(tenant, "user");
}

/**
 * Resolve the signed-in user's strongly consistent `UserState` Durable Object stub
 * for their verified company and user ID.
 */
export function getUserStateStub(
  namespace: DurableObjectNamespace<UserState> | undefined,
  tenant: Pick<TenantScope, "orgId" | "userId">
): DurableObjectStub<UserState> {
  if (!namespace) {
    throw new Error("USER_STATE Durable Object binding is not configured.");
  }
  const objectName = getUserStateObjectName(tenant);
  const id = namespace.idFromName(objectName);
  return namespace.get(id);
}

/**
 * Derive a versioned deterministic order ID (`ord_drf_<suffix>_v<version>`) from a
 * draft ID and version so bare retries deduplicate while later edits to the same
 * draft produce a distinct order instead of dropping new lines.
 */
export function buildOrderIdForDraft(draftId: string, version = 1): string {
  const suffix = draftId.replace(/^drf_/, "").slice(0, 24);
  const safeVersion =
    Number.isInteger(version) && version >= 1 ? version : 1;
  return `ord_drf_${suffix}_v${safeVersion}`;
}
