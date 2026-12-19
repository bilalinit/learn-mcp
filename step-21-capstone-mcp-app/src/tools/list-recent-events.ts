import { McpServer, requireScopes } from "@modelcontextprotocol/server";
import { z } from "zod";
import { canReceiveEvent } from "../auth/permissions";
import type { TenantContext } from "../auth/tenant";
import {
  listRecentOutboxEvents,
  outboxRowToOccurrence,
} from "../db/events";
import type { TenantDatabaseBindings } from "../db/router";
import {
  decodeEventCursor,
  encodeEventCursor,
  EVENT_NAMES,
  eventNameSchema,
  projectEventForTenant,
} from "../events/payloads";
import {
  executeForLiveTenantInPostgres,
  requireLiveCapabilityForTool,
  toolError,
  withUntrustedDataNote,
} from "./errors";

const recentEventItemSchema = z.object({
  eventId: z.string(),
  name: eventNameSchema,
  timestamp: z.string(),
  data: z.record(z.string(), z.unknown()),
  cursor: z.string().optional(),
});

export interface ListRecentEventsResult {
  companyId: string;
  returned: number;
  hasMore: boolean;
  nextCursor?: string;
  events: z.infer<typeof recentEventItemSchema>[];
  summary: string;
}

export function formatListRecentEventsText(result: ListRecentEventsResult): string {
  const lines = result.events.map((event) => {
    const summaryPairs = Object.entries(event.data)
      .filter(([key]) => key !== "requestedBy" && key !== "reason")
      .map(([k, v]) => `${k}=${String(v)}`)
      .join(" ");
    return `- [${event.timestamp}] ${event.name} (${summaryPairs}) eventId=${event.eventId}`;
  });
  const footer =
    result.hasMore && result.nextCursor
      ? `\nMore events available. Pass cursor "${result.nextCursor}" to list_recent_events for the next page.`
      : "";
  return `${result.summary}\n${lines.join("\n") || "Returned: 0."}${footer}`;
}

/**
 * Register the read-only `list_recent_events` fallback tool for MCP clients
 * without native MCP Events support.
 */
export function registerListRecentEventsTool(
  server: McpServer,
  db: D1Database,
  bindings: TenantDatabaseBindings,
  tenant: TenantContext
): void {
  server.registerTool(
    "list_recent_events",
    {
      title: "List Recent Events",
      description:
        "Return recent inventory and purchasing events for the caller's verified company (newest first). This is the fallback for clients without native MCP Events support. Confidential pricing fields are redacted when your role does not permit supplier price access.",
      inputSchema: z.strictObject({
        limit: z
          .number()
          .int()
          .min(1)
          .max(50)
          .default(20)
          .describe("Maximum number of events to return per page (1 to 50). Defaults to 20."),
        cursor: z
          .string()
          .trim()
          .min(1)
          .max(256)
          .optional()
          .describe(
            "Opaque pagination cursor returned as nextCursor by a previous list_recent_events call. Omit for the first page."
          ),
        eventName: eventNameSchema
          .optional()
          .describe(
            `Optional event type filter: ${EVENT_NAMES.join(", ")}. Omit to return all types.`
          ),
      }),
      outputSchema: z.object({
        companyId: z.string(),
        returned: z.number().int().min(0),
        hasMore: z.boolean(),
        nextCursor: z.string().optional(),
        events: z.array(recentEventItemSchema),
        summary: z.string(),
      }),
      scopeChallenge: requireScopes("tools:read"),
      annotations: {
        title: "List Recent Events",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ limit, cursor, eventName }) => {
      const capCheck = await requireLiveCapabilityForTool(
        db,
        tenant,
        "audit_events:read",
        "list_recent_events"
      );
      if (!capCheck.ok) {
        return capCheck.result;
      }
      if (eventName !== undefined && !canReceiveEvent(capCheck.tenant, eventName)) {
        return toolError(
          `Forbidden (403): Role "${capCheck.tenant.businessRole}" is not permitted to view "${eventName}" events.`,
          "forbidden"
        );
      }

      let beforeSeq: number | undefined;
      if (cursor !== undefined) {
        const decoded = decodeEventCursor(cursor);
        if (decoded === null) {
          return toolError(
            "Invalid pagination cursor. Omit cursor to start from the first page of list_recent_events."
          );
        }
        beforeSeq = decoded;
      }

      const outcome = await executeForLiveTenantInPostgres(
        db,
        bindings,
        capCheck.tenant,
        "listing recent events",
        async (client, live) => {
          const rows = await listRecentOutboxEvents(client, live.orgId, {
            name: eventName,
            beforeSeq,
            limit: limit + 1,
          });
          const hasMore = rows.length > limit;
          const page = hasMore ? rows.slice(0, limit) : rows;
          const events = page
            .map((row) => projectEventForTenant(outboxRowToOccurrence(row), live))
            .filter((occ): occ is NonNullable<typeof occ> => occ !== null)
            .map((occurrence) => ({
              eventId: occurrence.eventId,
              name: occurrence.name,
              timestamp: occurrence.timestamp,
              data: occurrence.data,
              ...(occurrence.cursor ? { cursor: occurrence.cursor } : {}),
            }));
          const last = page[page.length - 1];
          const output: ListRecentEventsResult = {
            companyId: live.orgId,
            returned: events.length,
            hasMore,
            ...(hasMore && last
              ? { nextCursor: encodeEventCursor(last.seq) }
              : {}),
            events,
            summary:
              events.length === 0
                ? `[${live.companyName}] No visible events on this page.`
                : `[${live.companyName}] Returned ${events.length} recent event(s), newest first.`,
          };
          return output;
        }
      );
      if (!outcome.ok) {
        return outcome.result;
      }

      const output = outcome.data;
      return {
        content: [
          {
            type: "text",
            text: withUntrustedDataNote(formatListRecentEventsText(output)),
          },
        ],
        structuredContent: output,
      };
    }
  );
}
