import type { McpUiResourceMeta } from "@modelcontextprotocol/ext-apps";
import { type McpServer, requireScopes } from "@modelcontextprotocol/server";
import {
  RESOURCE_MIME_TYPE,
  registerAppResource,
} from "@modelcontextprotocol/ext-apps/server";
import {
  DASHBOARD_HTML,
  ORDER_FORM_HTML,
  ORDERS_TABLE_HTML,
  SALES_CHART_HTML,
  TASK_STATUS_HTML,
  BILLING_HTML,
} from "./bundles.generated";

export const ORDERS_TABLE_RESOURCE_URI = "ui://stockroom/orders-table.html";
export const SALES_CHART_RESOURCE_URI = "ui://stockroom/sales-chart.html";
export const ORDER_FORM_RESOURCE_URI = "ui://stockroom/order-form.html";
export const BILLING_RESOURCE_URI="ui://stockroom/billing.html";
export const TASK_STATUS_RESOURCE_URI = "ui://stockroom/task-status.html";
export const DASHBOARD_RESOURCE_URI = "ui://stockroom/dashboard.html";

export const WIDGET_RESOURCE_META: McpUiResourceMeta = {
  prefersBorder: true,
  csp: {
    connectDomains: [],
    resourceDomains: [],
    baseUriDomains: [],
  },
};

interface WidgetResourceDef {
  name: string;
  uri: string;
  description: string;
  html: string;
}

const WIDGET_RESOURCES: readonly WidgetResourceDef[] = [
  {name:"Company usage",uri:BILLING_RESOURCE_URI,description:"Monthly company capacity and UTC reset.",html:BILLING_HTML},
  {
    name: "Stockroom Dashboard",
    uri: DASHBOARD_RESOURCE_URI,
    description: "The calling tool determines the single view displayed. view_draft shows only the signed-in user's draft order. Other tools show a sales comparison or forecast, import status, activity timeline, or cited policy evidence.",
    html: DASHBOARD_HTML,
  },
  {
    name: "Stockroom Orders Table",
    uri: ORDERS_TABLE_RESOURCE_URI,
    description:
      "Interactive React orders table widget for browsing, filtering, and paginating the signed-in company's sales orders (linked to list_orders).",
    html: ORDERS_TABLE_HTML,
  },
  {
    name: "Stockroom Sales Chart",
    uri: SALES_CHART_RESOURCE_URI,
    description:
      "Interactive React SVG bar chart and breakdown widget for revenue and units sold grouped by month, product, or customer (linked to get_sales_summary).",
    html: SALES_CHART_HTML,
  },
  {
    name: "Stockroom Order Form",
    uri: ORDER_FORM_RESOURCE_URI,
    description:
      "Interactive React order-entry form widget preloaded with the signed-in company's customers and active products, calling create_order through the host (linked to open_order_form).",
    html: ORDER_FORM_HTML,
  },
  {
    name: "Stockroom Task Status",
    uri: TASK_STATUS_RESOURCE_URI,
    description:
      "React task-status widget that follows a durable sales report task from its Workflow progress to the finished report, refreshing through get_report_status when the host allows server tools (linked to generate_sales_report).",
    html: TASK_STATUS_HTML,
  },
];

/**
 * Register the self-contained MCP Apps `ui://` HTML/JS widget resources
 * with restrictive CSP metadata and zero embedded tenant data.
 */
export function registerWidgetResources(server: McpServer, includeBilling=true): void {
  for (const widget of WIDGET_RESOURCES) {
    if(!includeBilling && widget.uri===BILLING_RESOURCE_URI) continue;
    registerAppResource(
      server,
      widget.name,
      widget.uri,
      {
        description: widget.description,
        // Step 20: widget HTML is static (no tenant data), but reading it
        // still requires the read scope. `registerAppResource`'s config type
        // does not name `scopeChallenge`, yet it forwards the config object
        // verbatim to `registerResource`, which honours it — hence the cast.
        scopeChallenge: requireScopes("tools:read"),
        _meta: {
          ui: WIDGET_RESOURCE_META,
        },
      } as Parameters<typeof registerAppResource>[3],
      async () => ({
        contents: [
          {
            uri: widget.uri,
            mimeType: RESOURCE_MIME_TYPE,
            text: widget.html,
            _meta: {
              ui: WIDGET_RESOURCE_META,
            },
          },
        ],
      })
    );
  }
}
