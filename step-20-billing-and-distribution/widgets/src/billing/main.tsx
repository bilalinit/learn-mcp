import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { WidgetErrorBoundary } from "../shared/ErrorBoundary";
import "../shared/theme.css";
import { BillingApp } from "./BillingApp";

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <WidgetErrorBoundary widgetName="Stockroom Usage">
      <BillingApp />
    </WidgetErrorBoundary>
  </StrictMode>,
);
import "./billing.css";
