import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { WidgetErrorBoundary } from "../shared/ErrorBoundary";
import "../shared/theme.css";
import { SalesChartApp } from "./SalesChartApp";

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <WidgetErrorBoundary widgetName="Stockroom Sales Chart">
      <SalesChartApp />
    </WidgetErrorBoundary>
  </StrictMode>
);
