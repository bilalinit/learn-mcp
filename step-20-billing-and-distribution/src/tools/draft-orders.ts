import {recordMutation} from "../billing/mutations";
import { uncertainWrite } from "../billing/enforce";
import { afterConfirmation } from "../billing/enforce";
import { registerBilledTool } from "../billing/register";
import { DASHBOARD_RESOURCE_URI } from "../widgets/resources";
import { type McpServer, requireScopes } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { TenantContext } from "../auth/tenant";
import { parseIsoDateString } from "../db/format";
import {
  CREATABLE_ORDER_STATUSES,
  createOrderForTenant,
  createdOrderItemSchema,
} from "../db/orders";
import type { TenantDatabaseBindings } from "../db/router";
import { logTenantError } from "../db/redact";
import type { UserState } from "../do/user-state";
import {
  buildOrderIdForDraft,
  DRAFT_ENTITY_ID_REGEX,
  getUserStateStub,
  MAX_DRAFT_ID_FIELD_LENGTH,
  MAX_DRAFT_ITEM_QUANTITY,
  MAX_DRAFT_ITEMS,
  type DraftOrderState,
} from "../do/user-state-helpers";
import { publishEventSeqs } from "../events/outbox-publisher";
import {
  type ConfirmationGate,
  canonicalArgsHash,
  confirmTextInputField,
  confirmationNonceConsumer,
  confirmationTokenInputField,
  evaluateConfirmation,
} from "../security/confirmations";
import { formatCreateOrderText } from "./create-order";
import {
  enforceWriteRateLimit,
  executeForLiveTenantInPostgres,
  resolveLiveTenantForTool,
  toolError,
  toolErrorDetails,
  withUntrustedDataNote,
} from "./errors";

const draftItemSchema = z.strictObject({
  productId: z
    .string()
    .trim()
    .min(1)
    .max(MAX_DRAFT_ID_FIELD_LENGTH)
    .regex(
      DRAFT_ENTITY_ID_REGEX,
      "productId may contain only letters, digits, '.', '_', or '-'."
    )
    .describe("ID of an active catalog product belonging to your company."),
  quantity: z
    .number()
    .int()
    .min(0)
    .max(MAX_DRAFT_ITEM_QUANTITY)
    .describe(
      `Integer quantity (1 to ${MAX_DRAFT_ITEM_QUANTITY}, or 0 with mode="set" to remove the item).`
    ),
});

const draftOutputShape = z.object({
  draftId: z.string(),
  version: z.number().int().min(1),
  customerId: z.string().optional(),
  orderDate: z.string().optional(),
  status: z.enum(CREATABLE_ORDER_STATUSES),
  items: z.array(
    z.object({
      productId: z.string(),
      quantity: z.number().int().min(1),
    })
  ),
  updatedAt: z.string(),
  expiresAt: z.string(),
});

function summarizeDraft(tenant: TenantContext, draft: DraftOrderState): string {
  const totalQty = draft.items.reduce((sum, item) => sum + item.quantity, 0);
  const lines =
    draft.items.length === 0
      ? ["(no line items yet)"]
      : draft.items.map((item) => `- ${item.productId}: qty ${item.quantity}`);
  return [
    `[${tenant.companyName}] Draft ${draft.draftId} (${draft.status}, customer=${draft.customerId ?? "unset"}${draft.orderDate ? `, orderDate=${draft.orderDate}` : ""})`,
    `Items (${draft.items.length} line(s), ${totalQty} unit(s)):`,
    ...lines,
    `Auto-expires if untouched until ${draft.expiresAt}.`,
  ].join("\n");
}

function getStubOrError(
  userStateNamespace: DurableObjectNamespace<UserState> | undefined,
  tenant: TenantContext
) {
  try {
    return {
      ok: true as const,
      stub: getUserStateStub(userStateNamespace, tenant),
    };
  } catch (error) {
    logTenantError("Missing USER_STATE Durable Object binding:", tenant, error);
    return {
      ok: false as const,
      result: toolError(
        "User state Durable Object binding (USER_STATE) is not configured."
      ),
    };
  }
}

/**
 * Register the four per-user draft order tools backed by the `UserState`
 * Durable Object (`add_to_draft`, `view_draft`, `clear_draft`, `submit_draft`).
 */
export function registerDraftOrderTools(
  server: McpServer,
  db: D1Database,
  bindings: TenantDatabaseBindings,
  userStateNamespace: DurableObjectNamespace<UserState> | undefined,
  eventsQueue: Queue | undefined,
  tenant: TenantContext,
  confirmationGate: ConfirmationGate
): void {
  registerBilledTool(server, "add_to_draft", "call",
    {
      title: "Add to Draft Order",
      description:
        "Add or update line items, customerId, orderDate, or status on the signed-in user's strongly consistent draft order in UserState (Durable Object). Refreshes the 24-hour inactivity cleanup alarm on every update. Consumes 1 write-tool quota call (limit 20/min).",
      inputSchema: z.strictObject({
        customerId: z
          .string()
          .trim()
          .min(1)
          .max(MAX_DRAFT_ID_FIELD_LENGTH)
          .regex(
            DRAFT_ENTITY_ID_REGEX,
            "customerId may contain only letters, digits, '.', '_', or '-'."
          )
          .optional()
          .describe("Optional customer ID belonging to your company."),
        orderDate: z
          .string()
          .trim()
          .regex(/^\d{4}-\d{2}-\d{2}$/, "Expected YYYY-MM-DD date.")
          .optional()
          .describe("Optional order date in YYYY-MM-DD format."),
        status: z
          .enum(CREATABLE_ORDER_STATUSES)
          .optional()
          .describe("Optional order status (pending or confirmed)."),
        items: z
          .array(draftItemSchema)
          .min(1)
          .max(MAX_DRAFT_ITEMS)
          .optional()
          .describe("Line items to add or update on the draft (1 to 25 lines)."),
        mode: z
          .enum(["add", "set"])
          .default("add")
          .describe(
            "How to apply items: 'add' (default) increments quantities for matching productIds; 'set' sets the exact quantity (use quantity 0 with 'set' to remove a single item)."
          ),
      }),
      outputSchema: z.object({
        companyId: z.string(),
        companyName: z.string(),
        userId: z.string(),
        draft: draftOutputShape,
        itemCount: z.number().int().min(0),
        totalQuantity: z.number().int().min(0),
        summary: z.string(),
      }),
      scopeChallenge: requireScopes("tools:write"),
      annotations: {
        title: "Add to Draft Order",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ customerId, orderDate, status, items, mode }) => {
      const authorized = await resolveLiveTenantForTool(db, tenant);
      if (!authorized.ok) {
        return authorized.result;
      }
      const live = authorized.tenant;

      const rate = await enforceWriteRateLimit(userStateNamespace, live);
      if (!rate.ok) {
        return rate.result;
      }

      if (
        customerId === undefined &&
        orderDate === undefined &&
        status === undefined &&
        items === undefined
      ) {
        return toolError(
          "Provide at least one field to update the draft: customerId, orderDate, status, or items."
        );
      }

      if (orderDate !== undefined && !parseIsoDateString(orderDate)) {
        return toolError(
          `Invalid orderDate "${orderDate}". Expected a valid YYYY-MM-DD calendar date.`
        );
      }

      if (items) {
        const seen = new Set<string>();
        for (const item of items) {
          if (mode === "add" && item.quantity === 0) {
            return toolError(
              `Quantity 0 for product "${item.productId}" is only allowed with mode="set" to remove that item.`
            );
          }
          if (seen.has(item.productId)) {
            return toolError(
              `Duplicate productId "${item.productId}" in a single add_to_draft call. Combine quantities into one line per productId.`
            );
          }
          seen.add(item.productId);
        }
      }

      const resolvedStub = getStubOrError(userStateNamespace, live);
      if (!resolvedStub.ok) {
        return resolvedStub.result;
      }

      try {
        const result = await resolvedStub.stub.upsertDraft({
          customerId,
          orderDate,
          status,
          items,
          mode,
        });
        if (!result.ok) {
          return toolError(result.message);
        }

        const draft = result.draft;
        const totalQuantity = draft.items.reduce(
          (sum, item) => sum + item.quantity,
          0
        );
        const summary = summarizeDraft(live, draft);
        const output = {
          companyId: live.orgId,
          companyName: live.companyName,
          userId: live.userId,
          draft,
          itemCount: draft.items.length,
          totalQuantity,
          summary,
        };

        return {
          content: [{ type: "text", text: withUntrustedDataNote(summary) }],
          structuredContent: output,
        };
      } catch (error) {
        uncertainWrite();
        logTenantError("Failed to update UserState draft:", live, error);
        return toolError(
          "Temporary user-state error while updating your draft order. Please retry in a moment."
        );
      }
    }
  );

  const draftWidget = registerBilledTool(server, "view_draft", "call",
    {
      title: "View Draft Order",
      description:
        "Read-only view of your current draft order from UserState. Use with get_import_status when asked for both draft and import status. Does not spend write quota or submit the draft.",
      inputSchema: z.strictObject({}),
      outputSchema: z.object({
        companyId: z.string(),
        companyName: z.string(),
        userId: z.string(),
        hasDraft: z.boolean(),
        draft: draftOutputShape.optional(),
        itemCount: z.number().int().min(0),
        totalQuantity: z.number().int().min(0),
        summary: z.string(),
      }),
      _meta: { ui: { resourceUri: DASHBOARD_RESOURCE_URI } },
      annotations: {
        title: "View Draft Order",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => {
      const authorized = await resolveLiveTenantForTool(db, tenant);
      if (!authorized.ok) {
        return authorized.result;
      }
      const live = authorized.tenant;

      const resolvedStub = getStubOrError(userStateNamespace, live);
      if (!resolvedStub.ok) {
        return resolvedStub.result;
      }

      try {
        const draft = await resolvedStub.stub.getDraft();
        if (!draft) {
          const summary = `[${live.companyName}] You have no active draft order.`;
          return {
            content: [{ type: "text", text: withUntrustedDataNote(summary) }],
            structuredContent: {
              companyId: live.orgId,
              companyName: live.companyName,
              userId: live.userId,
              hasDraft: false,
              itemCount: 0,
              totalQuantity: 0,
              summary,
            },
          };
        }

        const totalQuantity = draft.items.reduce(
          (sum, item) => sum + item.quantity,
          0
        );
        const summary = summarizeDraft(live, draft);
        return {
          content: [{ type: "text", text: withUntrustedDataNote(summary) }],
          structuredContent: {
            companyId: live.orgId,
            companyName: live.companyName,
            userId: live.userId,
            hasDraft: true,
            draft,
            itemCount: draft.items.length,
            totalQuantity,
            summary,
          },
        };
      } catch (error) {
        logTenantError("Failed to read UserState draft:", live, error);
        return toolError(
          "Temporary user-state error while reading your draft order. Please retry in a moment."
        );
      }
    }, true
  );

  draftWidget.update({ scopeChallenge: requireScopes("tools:read") });

  registerBilledTool(server, "clear_draft", "call",
    {
      title: "Clear Draft Order",
      description:
        "Clear the signed-in user's current draft order from UserState and cancel its 24-hour cleanup alarm. Consumes 1 write-tool quota call (limit 20/min).",
      scopeChallenge: requireScopes("tools:write", "tools:destructive"),
      inputSchema: z.strictObject({
        confirmationToken: confirmationTokenInputField,
        confirmText: confirmTextInputField,
      }),
      // Success fields are optional so the two-call fallback's
      // confirmation-required result fits the same output schema.
      outputSchema: z.object({
        companyId: z.string().optional(),
        companyName: z.string().optional(),
        userId: z.string().optional(),
        cleared: z.boolean().optional(),
        previousDraftId: z.string().optional(),
        summary: z.string().optional(),
        confirmationRequired: z.boolean().optional(),
        confirmationToken: z.string().max(8192).optional(),
      }),
      annotations: {
        title: "Clear Draft Order",
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ confirmationToken, confirmText }, ctx) => {
      const authorized = await resolveLiveTenantForTool(db, tenant);
      if (!authorized.ok) {
        return authorized.result;
      }
      const live = authorized.tenant;

      const resolvedStub = getStubOrError(userStateNamespace, live);
      if (!resolvedStub.ok) {
        return resolvedStub.result;
      }

      let currentDraft: DraftOrderState | null;
      try {
        currentDraft = await resolvedStub.stub.getDraft();
      } catch (error) {
        logTenantError("Failed to read UserState draft before clear:", live, error);
        return toolError(
          "Temporary user-state error while reading your draft order. Please retry in a moment."
        );
      }

      // Step 20: clearing a draft needs the user's own typed confirmation,
      // bound to the exact draft (id + version) seen at ask time.
      const expectedText = currentDraft?.draftId ?? "CLEAR";
      const gate = await evaluateConfirmation({
        ctx,
        gate: confirmationGate,
        tool: "clear_draft",
        semantic: {
          draftId: currentDraft?.draftId ?? null,
          version: currentDraft?.version ?? null,
        },
        argsHash: await canonicalArgsHash({
          draftId: currentDraft?.draftId ?? null,
          version: currentDraft?.version ?? null,
        }),
        expectedText,
        message: currentDraft
          ? `Clear draft order ${currentDraft.draftId} (${currentDraft.items.length} item(s))? The draft will be permanently discarded.`
          : `Clear your (empty) draft order? Nothing is currently drafted.`,
        fallbackToken: confirmationToken,
        confirmTextArg: confirmText,
        consumeNonce: confirmationNonceConsumer(userStateNamespace, live),
        // L6: charge the write quota before burning the nonce, so a
        // rate-limit refusal leaves the confirmation usable.
        beforeNonceConsume: async () => {
          const rate = await enforceWriteRateLimit(userStateNamespace, live);
          return rate.ok ? undefined : toolErrorDetails(rate.result);
        },
      });
      if (gate.status === "required") {
        return gate.result;
      }
      if (gate.status === "refused") {
        return toolError(gate.message, gate.errorType ?? "invalid_request");
      }
      await afterConfirmation();

      try {
        // M5 (TOCTOU): clear only the exact draft version confirmed. If the
        // draft changed after the handler read it, clearDraftIfMatches
        // refuses instead of discarding newer, unconfirmed edits.
        let cleared: Awaited<
          ReturnType<typeof resolvedStub.stub.clearDraft>
        >;
        if (currentDraft) {
          cleared = await resolvedStub.stub.clearDraftIfMatches(
            currentDraft.draftId,
            currentDraft.version
          );
          if (!cleared.cleared) {
            return toolError(
              "Draft changed before the confirmation completed, so nothing was cleared. Call view_draft to see the current draft, then confirm clearing that exact draft again."
            );
          }
        } else {
          const appeared = await resolvedStub.stub.getDraft();
          if (appeared) {
            return toolError(
              "A draft appeared before the confirmation completed, so nothing was cleared. Call view_draft to see it, then confirm clearing that exact draft again."
            );
          }
          cleared = await resolvedStub.stub.clearDraft();
        }
        const summary = cleared.cleared
          ? `[${live.companyName}] Cleared draft order ${cleared.previousDraftId}.`
          : `[${live.companyName}] No active draft order to clear.`;
        return {
          content: [{ type: "text", text: withUntrustedDataNote(summary) }],
          structuredContent: {
            companyId: live.orgId,
            companyName: live.companyName,
            userId: live.userId,
            cleared: cleared.cleared,
            ...(cleared.previousDraftId
              ? { previousDraftId: cleared.previousDraftId }
              : {}),
            summary,
          },
        };
      } catch (error) {
        uncertainWrite();
        logTenantError("Failed to clear UserState draft:", live, error);
        return toolError(
          "Temporary user-state error while clearing your draft order. Please retry in a moment."
        );
      }
    }
  );

  registerBilledTool(server, "submit_draft", "call",
    {
      title: "Submit Draft Order",
      description:
        "Confirm customer, items, and quantities with the user before calling. Validate the signed-in user's non-empty draft order in UserState, save it to Neon PostgreSQL idempotently (using the draft ID and version so bare retries do not create duplicate orders), and clear the draft only after the Neon write succeeds. Consumes 1 write-tool quota call (limit 20/min).",
      inputSchema: z.strictObject({
        customerId: z
          .string()
          .trim()
          .min(1)
          .max(MAX_DRAFT_ID_FIELD_LENGTH)
          .regex(
            DRAFT_ENTITY_ID_REGEX,
            "customerId may contain only letters, digits, '.', '_', or '-'."
          )
          .optional()
          .describe(
            "Optional customer ID to set or override on the draft right before submission."
          ),
        orderDate: z
          .string()
          .trim()
          .regex(/^\d{4}-\d{2}-\d{2}$/, "Expected YYYY-MM-DD date.")
          .optional()
          .describe("Optional order date (YYYY-MM-DD) override."),
        status: z
          .enum(CREATABLE_ORDER_STATUSES)
          .optional()
          .describe("Optional order status (pending or confirmed) override."),
        confirmationToken: confirmationTokenInputField,
        confirmText: confirmTextInputField,
      }),
      // Success fields are optional so the two-call fallback's
      // confirmation-required result fits the same output schema.
      outputSchema: z.object({
        companyId: z.string().optional(),
        companyName: z.string().optional(),
        draftId: z.string().optional(),
        orderId: z.string().optional(),
        orderDate: z.string().optional(),
        status: z.enum(CREATABLE_ORDER_STATUSES).optional(),
        customerId: z.string().optional(),
        customerName: z.string().optional(),
        lineCount: z.number().int().min(1).optional(),
        totalQuantity: z.number().int().min(1).optional(),
        orderTotal: z.number().min(0).optional(),
        items: z.array(createdOrderItemSchema).optional(),
        deduplicated: z.boolean().optional(),
        draftCleared: z.boolean().optional(),
        summary: z.string().optional(),
        confirmationRequired: z.boolean().optional(),
        confirmationToken: z.string().max(8192).optional(),
      }),
      scopeChallenge: requireScopes("tools:write", "tools:destructive"),
      annotations: {
        title: "Submit Draft Order",
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (
      { customerId, orderDate, status, confirmationToken, confirmText },
      ctx
    ) => {
      const authorized = await resolveLiveTenantForTool(db, tenant);
      if (!authorized.ok) {
        return authorized.result;
      }
      const live = authorized.tenant;

      const resolvedStub = getStubOrError(userStateNamespace, live);
      if (!resolvedStub.ok) {
        return resolvedStub.result;
      }

      let draft: DraftOrderState | null;
      try {
        draft = await resolvedStub.stub.getDraft();
      } catch (error) {
        logTenantError("Failed to read UserState draft for submit:", live, error);
        return toolError(
          "Temporary user-state error while loading your draft order. Please retry in a moment."
        );
      }

      if (!draft || draft.items.length === 0) {
        return toolError(
          "Your draft order is empty. Call add_to_draft with at least one product item before calling submit_draft."
        );
      }

      const finalCustomerId = customerId ?? draft.customerId;
      if (!finalCustomerId) {
        return toolError(
          "Draft order is missing customerId. Provide customerId in add_to_draft or submit_draft before submitting."
        );
      }

      const finalOrderDate = orderDate ?? draft.orderDate;
      if (finalOrderDate !== undefined && !parseIsoDateString(finalOrderDate)) {
        return toolError(
          `Invalid orderDate "${finalOrderDate}". Expected a valid YYYY-MM-DD calendar date.`
        );
      }

      const finalStatus = status ?? draft.status ?? "pending";

      // Step 20: submitting creates a real order and cannot be undone here,
      // so it needs the user's own typed confirmation, bound to this exact
      // draft version and the resolved customer/date/status/items.
      const gateSemantic = {
        customerId: finalCustomerId,
        orderDate: finalOrderDate ?? null,
        status: finalStatus,
        draftId: draft.draftId,
        draftVersion: draft.version,
        items: draft.items,
      };
      const submitGate = await evaluateConfirmation({
        ctx,
        gate: confirmationGate,
        tool: "submit_draft",
        semantic: gateSemantic,
        argsHash: await canonicalArgsHash(gateSemantic),
        expectedText: draft.draftId,
        message: `Submit draft ${draft.draftId} as a real order for customer ${finalCustomerId} (${draft.items.length} line(s), total quantity ${draft.items.reduce(
          (sum, item) => sum + item.quantity,
          0
        )})? The order will be saved and the draft cleared.`,
        fallbackToken: confirmationToken,
        confirmTextArg: confirmText,
        consumeNonce: confirmationNonceConsumer(userStateNamespace, live),
        // L6: charge the write quota before burning the nonce.
        beforeNonceConsume: async () => {
          const rate = await enforceWriteRateLimit(userStateNamespace, live);
          return rate.ok ? undefined : toolErrorDetails(rate.result);
        },
      });
      if (submitGate.status === "required") {
        return submitGate.result;
      }
      if (submitGate.status === "refused") {
        return toolError(submitGate.message, submitGate.errorType ?? "invalid_request");
      }
      await afterConfirmation();

      const idempotencyOrderId = buildOrderIdForDraft(
        draft.draftId,
        draft.version
      );

      const outcome = await executeForLiveTenantInPostgres(
        db,
        bindings,
        live,
        "submitting draft order",
        (client, verifiedLive) =>
          recordMutation(client,createOrderForTenant(client, verifiedLive, {
            customerId: finalCustomerId,
            orderDate: finalOrderDate,
            status: finalStatus,
            items: draft.items,
            idempotencyOrderId,
          }),true),
        {
          transientRetryHint:
            "Your draft was preserved in UserState; retry submit_draft safely without creating duplicate orders.",
        }
      );

      if (!outcome.ok) {
        return outcome.result;
      }
      if (!outcome.data.ok) {
        return toolError(outcome.data.message);
      }

      // Post-commit best-effort publish of any Step 20 events this submit
      // committed (absent when the idempotent order already existed).
      await publishEventSeqs(eventsQueue, outcome.tenant, outcome.data.eventSeqs);

      const saved = outcome.data.data;
      let draftCleared = false;
      try {
        const clearRes = await resolvedStub.stub.clearDraftIfMatches(
          draft.draftId,
          draft.version
        );
        draftCleared = clearRes.cleared;
      } catch (error) {
        uncertainWrite();
        logTenantError(
          "Failed to clear UserState draft after Neon commit:",
          live,
          error
        );
      }

      const partialClearNote = draftCleared
        ? ""
        : " Notice: the order was created from the draft at submission, but the draft still holds newer unsubmitted changes. Call view_draft to inspect the remaining draft before submitting again.";

      const summary = `${saved.summary}${partialClearNote}`;
      const output = {
        companyId: saved.companyId,
        companyName: saved.companyName,
        draftId: draft.draftId,
        orderId: saved.orderId,
        orderDate: saved.orderDate,
        status: saved.status,
        customerId: saved.customerId,
        customerName: saved.customerName,
        lineCount: saved.lineCount,
        totalQuantity: saved.totalQuantity,
        orderTotal: saved.orderTotal,
        items: saved.items,
        deduplicated: Boolean(saved.alreadyExisted),
        draftCleared,
        summary,
      };

      return {
        content: [
          {
            type: "text",
            text: withUntrustedDataNote(`${formatCreateOrderText(saved)}${partialClearNote}`),
          },
        ],
        structuredContent: output,
      };
    }
  );
}
