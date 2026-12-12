import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { WidgetErrorBoundary } from "../shared/ErrorBoundary";
import "../shared/theme.css";
import { DashboardApp } from "./DashboardApp";

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <WidgetErrorBoundary widgetName="Stockroom Dashboard"><DashboardApp /></WidgetErrorBoundary>
  </StrictMode>
);
