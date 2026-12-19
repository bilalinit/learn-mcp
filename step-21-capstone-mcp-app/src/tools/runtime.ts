import { InputRangeError } from "../domain/money-and-time";
import { dispatchPoChanges, recordPoIntent } from "../workflows/dispatch";
import { flushEventHints } from "../events/outbox-publisher";
import type { CallToolResult, InputRequiredResult } from "@modelcontextprotocol/server";
import type { Capability } from "../auth/permissions";
import type { TenantContext } from "../auth/tenant";
import { lookupOperation, executeIdempotentOperation, IdempotencyConflictError, type DbClient as Client } from "../db/governance";
import { forSharedTenant, type TenantDatabaseBindings } from "../db/router";
import type { UserState } from "../do/user-state";
import {
  type ConfirmationContextLike,
  type ConfirmationGate,
  canonicalArgsHash,
  confirmationNonceConsumer,
  evaluateConfirmation,
} from "../security/confirmations";
import { assertTokenScopes } from "../security/scopes";
import {
  DomainAuthorizationError,
  DomainConflictError,
  DomainNotFoundError,
  DomainValidationError,
  requireCapability,
} from "../services/authz";
import { OverBudgetApprovalRequiredError } from "../services/purchasing-service";
import {
  databaseToolError, withUntrustedDataNote,
  enforceWriteRateLimit,
  resolveLiveTenantForTool,
  toolError,
  toolErrorDetails,
} from "./errors";

export type ToolOutputPayload = {
  text: string;
  structuredContent: Record<string, unknown>;
};

export function mapDomainErrorToToolResult(error: unknown, action: string) {
  if (error instanceof DomainAuthorizationError) {
    return toolError(error.message, "forbidden");
  }
  if (error instanceof DomainValidationError || error instanceof InputRangeError) {
    return toolError(error.message, "invalid_request");
  }
  if (error instanceof DomainNotFoundError) {
    return toolError(error.message, "not_found");
  }
  if (error instanceof OverBudgetApprovalRequiredError) {
    return {
      isError: true as const,
      content: [{ type: "text" as const, text: error.message }],
      structuredContent: {
        errorType: "tool_error" as const,
        overBudgetApprovalRequired: true,
        remainingBudgetPaisa: error.remainingBudgetPaisa,
        purchaseAmountPaisa: error.purchaseAmountPaisa,
        overrunPaisa: error.overrunPaisa,
        budgetPeriodMonth: error.budgetPeriodMonth,
      },
    };
  }
  if (error instanceof DomainConflictError || error instanceof IdempotencyConflictError) {
    return toolError(error.message, "tool_error");
  }
  return databaseToolError(error, action);
}

export function viewKey(t: TenantContext) {
  return canonicalArgsHash([t.orgId,t.userId,t.businessRole]);
}

export async function runTenantReadTool<T extends ToolOutputPayload>(options: {
  db: D1Database;
  bindings: TenantDatabaseBindings;
  tenant: TenantContext;
  tokenScopes?: readonly string[];
  requiredScopes: readonly string[];
  capability: Capability;
  action: string;
  fn: (client: Client, liveTenant: TenantContext) => Promise<T>;
}): Promise<CallToolResult> {
  assertTokenScopes(options.tokenScopes, options.requiredScopes, options.action);
  const authorized = await resolveLiveTenantForTool(options.db, options.tenant);
  if (!authorized.ok) {
    return authorized.result;
  }
  const live = authorized.tenant;
  try {
    requireCapability(live, options.capability, options.action);
    const out = await forSharedTenant(options.bindings, live, (client) =>
      options.fn(client, live)
    );
    return {
      content: [{ type: "text", text: withUntrustedDataNote(out.text) }],
      structuredContent: out.structuredContent,
    };
  } catch (error) {
    return mapDomainErrorToToolResult(error, options.action);
  }
}

export async function runTenantWriteTool<T extends ToolOutputPayload>(options: {
  db: D1Database;
  bindings: TenantDatabaseBindings;
  userStateNamespace: DurableObjectNamespace<UserState> | undefined;
  tenant: TenantContext;
  tokenScopes?: readonly string[];
  requiredScopes: readonly string[];
  capability: Capability;
  action: string;
  toolName: string;
  confirmationGate?: ConfirmationGate;
  ctx?: ConfirmationContextLike;
  confirmation?: {
    semanticArgs: unknown;
    review?: (client: Client, live: TenantContext) => Promise<string>;
    confirmationToken?: string;
    confirmText?: string;
    expectedWord: string;
    summary: string;
    rowCount?: number;
  };
  workflowPurchaseOrderId?: string;
  operationArgs: Record<string, unknown>;
  idempotencyKey: string;
  fn: (
    client: Client,
    liveTenant: TenantContext,
    effectiveIdempotencyKey: string
  ) => Promise<T>;
}): Promise<CallToolResult | InputRequiredResult> {
  assertTokenScopes(options.tokenScopes, options.requiredScopes, options.action);
  const authorized = await resolveLiveTenantForTool(options.db, options.tenant);
  if (!authorized.ok) {
    return authorized.result;
  }
  const live = authorized.tenant;
  try {
    requireCapability(live, options.capability, options.action);
  } catch (error) {
    return mapDomainErrorToToolResult(error, options.action);
  }

  if (options.operationArgs.viewKey !== undefined && options.operationArgs.viewKey !== await viewKey(live)) {
    return toolError("Company or permission changed. Reopen the view.", "forbidden");
  }
  const rate = await enforceWriteRateLimit(options.userStateNamespace, live);
  if (!rate.ok) {
    return rate.result;
  }

  const { confirmationToken, confirmText, idempotencyKey, ...payload } = options.operationArgs;
  const reference = options.idempotencyKey.trim();
  if (!reference) return toolError("Operation reference is required.", "invalid_request");
  const referenceHash = await canonicalArgsHash(reference);
  const identity = {
    idempotencyKey: "mcp:" + referenceHash,
    operationType: options.toolName,
    args: { payload, businessRole: live.businessRole },
  };
  const review = options.confirmation?.review;
  let details = "";

  if (options.confirmation && (!options.confirmationGate || !options.ctx)) {
    return toolError("Confirmation context is required.", "forbidden");
  }
  if (options.confirmation && options.confirmationGate && options.ctx) {

    if (review) {
      try {
        const prior = await forSharedTenant(options.bindings, live, async client => {
          const saved = await lookupOperation<T>(client, live, identity);
          if (!saved) details = await review(client, live);
          return saved;
        });
        if (prior) return {
          content: [{type:"text", text:withUntrustedDataNote(prior.result.text)}],
          structuredContent: prior.result.structuredContent,
        };
      } catch (error) {
        return mapDomainErrorToToolResult(error, options.action);
      }
    }
    const evalRes = await evaluateConfirmation({
      gate: options.confirmationGate,
      ctx: options.ctx,
      tool: options.toolName,
      semantic: options.confirmation.semanticArgs,
      argsHash: await canonicalArgsHash({ reference, payload, details, role: live.businessRole }),
      fallbackToken: options.confirmation.confirmationToken,
      confirmTextArg: options.confirmation.confirmText,
      expectedText: options.confirmation.expectedWord,
      message: withUntrustedDataNote([options.confirmation.summary,details].join(" ").trim()),
      rowCount: options.confirmation.rowCount,
      consumeNonce: confirmationNonceConsumer(options.userStateNamespace, live),
    });
    if (evalRes.status === "required") {
      return evalRes.result;
    }
    if (evalRes.status === "refused") {
      return toolError(evalRes.message, evalRes.errorType ?? "tool_error");
    }
  }

  try {
    const receipt = await forSharedTenant(options.bindings, live, async (client) => {
      const verified = await resolveLiveTenantForTool(options.db, live);
      if (!verified.ok || verified.tenant.businessRole !== live.businessRole) {
        throw new DomainAuthorizationError("Membership or role changed.");
      }
      return executeIdempotentOperation(client, live, {
        ...identity,
        run: async operationId => {
          if (review && await review(client, live) !== details) {
            throw new DomainConflictError("The reviewed state changed. Review and confirm again.");
          }
          const result = await options.fn(client, live, "service:" + referenceHash);
          if (options.workflowPurchaseOrderId) {
            await recordPoIntent(client, live.orgId, options.workflowPurchaseOrderId, operationId);
          }
          return result;
        },
      });
    });
    await Promise.allSettled([
      dispatchPoChanges(options.bindings, live.orgId),
      flushEventHints(options.bindings, live),
    ]);
    const out = receipt.result;
    return {
      content: [{ type: "text", text: withUntrustedDataNote(out.text) }],
      structuredContent: out.structuredContent,
    };
  } catch (error) {
    if (error instanceof InputRangeError || error instanceof DomainConflictError || error instanceof DomainValidationError || error instanceof DomainNotFoundError || error instanceof DomainAuthorizationError || error instanceof OverBudgetApprovalRequiredError || error instanceof IdempotencyConflictError) {
      return mapDomainErrorToToolResult(error, options.action);
    }
    const errRes = databaseToolError(error, options.action);
    const details = toolErrorDetails(errRes);
    return toolError(details.message, details.errorType);
  }
}
