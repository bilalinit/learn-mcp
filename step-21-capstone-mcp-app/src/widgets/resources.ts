import { assertTokenScopes } from "../security/scopes";
import { stockroom } from "./bundles.generated";
import { toolsByScreen } from "./contracts";

import { McpServer, requireScopes } from "@modelcontextprotocol/server";
import { RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps/server";

export interface WidgetResourceDescriptor {
  uri: string;
  name: string;
  title: string;
  description: string;
  html: string;
}

export const WIDGET_RESOURCES: readonly WidgetResourceDescriptor[] = Object.entries(toolsByScreen).map(
  ([screen, name]) => ({
    uri: "ui://stockroom/" + screen + ".html",
    name,
    title: "Stockroom · " + screen,
    description: "Interactive Stockroom view for " + name,
    html: stockroom,
  }),
);

/**
 * Register any configured MCP App HTML widget resources on the server.
 */
export function registerWidgetResources(server: McpServer, tokenScopes?: readonly string[]): void {
  for (const widget of WIDGET_RESOURCES) {
    server.registerResource(
      widget.name,
      widget.uri,
      {
        title: widget.title,
        description: widget.description,
        mimeType: RESOURCE_MIME_TYPE,
        _meta: { ui: { csp: { connectDomains: [], resourceDomains: [] } } },
        scopeChallenge: requireScopes("tools:read"),
      },
      async () => {
        assertTokenScopes(tokenScopes, ["tools:read"], "resources/read");
        return {
          contents: [
            {
              uri: widget.uri,
              mimeType: RESOURCE_MIME_TYPE,
              text: widget.html,
              _meta: { ui: { csp: { connectDomains: [], resourceDomains: [] } } },
            },
          ],
        };
      },
    );
  }
}
