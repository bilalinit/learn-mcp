import type { McpUiResourceMeta } from "@modelcontextprotocol/ext-apps";
import type { McpServer } from "@modelcontextprotocol/server";
import {
  RESOURCE_MIME_TYPE,
  registerAppResource,
} from "@modelcontextprotocol/ext-apps/server";
import {
  ORDER_FORM_HTML,
  ORDERS_TABLE_HTML,
  SALES_CHART_HTML,
} from "./bundles.generated";

export const ORDERS_TABLE_RESOURCE_URI = "ui://stockroom/orders-table.html";
export const SALES_CHART_RESOURCE_URI = "ui://stockroom/sales-chart.html";
export const ORDER_FORM_RESOURCE_URI = "ui://stockroom/order-form.html";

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
];

/**
 * Register the three self-contained MCP Apps `ui://` HTML/JS widget resources
 * with restrictive CSP metadata and zero embedded tenant data.
 */
export function registerWidgetResources(server: McpServer): void {
  for (const widget of WIDGET_RESOURCES) {
    registerAppResource(
      server,
      widget.name,
      widget.uri,
      {
        description: widget.description,
        _meta: {
          ui: WIDGET_RESOURCE_META,
        },
      },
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
