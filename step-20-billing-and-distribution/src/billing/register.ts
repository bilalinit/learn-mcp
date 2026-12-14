import type {
  McpServer,
  ToolCallback,
  ServerContext,
  CallToolResult,
  InputRequiredResult,
} from "@modelcontextprotocol/server";
import { registerAppTool, type McpUiAppToolConfig } from "@modelcontextprotocol/ext-apps/server";
import type { Operation } from "../do/company-usage";
import type { z } from "zod";
import { enforceBilling, checkPolicy, type BillingContext, type Name, type policies } from "./enforce";

// Each server belongs to one authenticated request. Its registrations capture that context.
const contexts = new WeakMap<McpServer, BillingContext>();
export function bindBilling(server: McpServer, context: BillingContext) {
  if (contexts.has(server)) throw Error("Duplicate billing binding");
  contexts.set(server, context);
}

export function registerBilledTool<N extends Name, I extends z.ZodObject>(
  server: McpServer,
  toolName: N,
  kind: (typeof policies)[N],
  config: Omit<Parameters<McpServer["registerTool"]>[1], "inputSchema" | "outputSchema"> & {
    inputSchema: I;
    outputSchema?: z.ZodType;
  },
  handler: (args: z.output<I>, ctx: ServerContext) => Promise<CallToolResult | InputRequiredResult>,
  app = false,
) {
  checkPolicy(toolName, kind);
  const context = contexts.get(server);
  if (!context) throw Error("No verified billing context");
  // Only SDK retries with the same server context share an identity. A new
  // HTTP request always owns a new context, even with identical JSON-RPC data.
  const intents = new WeakMap<ServerContext, { identity?: Promise<Operation> }>();
  const run = async (args: z.output<I>, ctx: ServerContext) => {
    const intent = ctx && (intents.get(ctx) ?? {});
    if (ctx) intents.set(ctx, intent);
    return enforceBilling(context, toolName, kind, args, () => handler(args, ctx), intent, ctx);
  };
  // SDK validation precedes the callback. Apps uses the same SDK callback at runtime.
  if (app) {
    if (!config._meta?.ui) throw Error("Missing widget metadata");
    return registerAppTool<z.ZodType, I>(
      server,
      toolName,
      config as typeof config & McpUiAppToolConfig,
      run as ToolCallback<I>,
    );
  }
  return server.registerTool<z.ZodType, I>(toolName, config, run as ToolCallback<I>);
}
