import { type TenantScope, tenantObjectName } from "../auth/tenant";
import type { UserState } from "./user-state";

export const WRITE_RATE_LIMIT_PER_MINUTE = 20;
export const WRITE_RATE_LIMIT_WINDOW_MS = 60_000;
export type RateLimitBucket = "write";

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
