import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { WidgetErrorBoundary } from "../shared/ErrorBoundary";
import "../shared/theme.css";
import { OrdersTableApp } from "./OrdersTableApp";

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <WidgetErrorBoundary widgetName="Stockroom Orders Table">
      <OrdersTableApp />
    </WidgetErrorBoundary>
  </StrictMode>
);
