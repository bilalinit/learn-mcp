import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { z } from "zod";

type TimeResult =
  | {
      ok: true;
      timezone: string;
      iso: string;
      formatted: string;
    }
  | {
      ok: false;
      message: string;
    };

/**
 * Format the current instant in an IANA time zone, returning a recoverable
 * failure object instead of throwing when the time zone identifier is invalid.
 */
function formatCurrentTime(timezone: string): TimeResult {
  try {
    const now = new Date();
    const formatter = new Intl.DateTimeFormat("en-US", {
      timeZone: timezone,
      dateStyle: "full",
      timeStyle: "long",
    });

    return {
      ok: true,
      timezone,
      iso: now.toISOString(),
      formatted: formatter.format(now),
    };
  } catch {
    return {
      ok: false,
      message: `Invalid IANA timezone "${timezone}". Use a standard identifier such as "UTC", "Asia/Karachi", or "America/New_York".`,
    };
  }
}

/**
 * Factory called by createMcpHandler on every incoming request so no
 * McpServer instance or request state is shared across concurrent calls.
 */
function createServer(): McpServer {
  const server = new McpServer({
    name: "learn-mcp-step-01",
    version: "0.1.0",
  });

  server.registerTool(
    "greet",
    {
      title: "Greet User",
      description:
        "Return a friendly greeting for a person's name. Does not look up account records or check the time—use get_time for the current time.",
      inputSchema: z.object({
        name: z
          .string()
          .trim()
          .min(1)
          .max(100)
          .describe("The person's name to greet (1 to 100 characters)."),
      }),
      outputSchema: z.object({
        greeting: z.string(),
        name: z.string(),
      }),
      annotations: {
        title: "Greet User",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ name }) => {
      const output = {
        greeting: `Hello, ${name}! Welcome to Stockroom.`,
        name,
      };

      return {
        content: [{ type: "text", text: output.greeting }],
        structuredContent: output,
      };
    }
  );

  server.registerTool(
    "get_time",
    {
      title: "Get Current Time",
      description:
        "Return the current date and time formatted for an optional IANA time zone (for example, 'Asia/Karachi' or 'UTC'). Defaults to 'UTC' when omitted. Does not greet users—use greet for greetings.",
      inputSchema: z.object({
        timezone: z
          .string()
          .trim()
          .min(1)
          .max(64)
          .optional()
          .describe(
            "Optional IANA time zone identifier such as 'Asia/Karachi', 'America/New_York', or 'UTC'. Defaults to 'UTC'."
          ),
      }),
      outputSchema: z.object({
        timezone: z.string(),
        iso: z.string(),
        formatted: z.string(),
      }),
      annotations: {
        title: "Get Current Time",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ timezone }) => {
      const zone = timezone ?? "UTC";
      const result = formatCurrentTime(zone);

      if (!result.ok) {
        return {
          isError: true,
          content: [{ type: "text", text: result.message }],
        };
      }

      const output = {
        timezone: result.timezone,
        iso: result.iso,
        formatted: result.formatted,
      };

      return {
        content: [
          {
            type: "text",
            text: `Current time in ${output.timezone}: ${output.formatted}`,
          },
        ],
        structuredContent: output,
      };
    }
  );

  return server;
}

// Create the stateless Streamable HTTP handler once at module level; each
// incoming request invokes createServer() to get its own isolated McpServer.
const handler = createMcpHandler(createServer, {
  route: "/mcp",
});

export default {
  fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    return handler(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;
