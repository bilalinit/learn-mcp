import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { WidgetErrorBoundary } from "../shared/ErrorBoundary";
import "../shared/theme.css";
import { OrderFormApp } from "./OrderFormApp";

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <WidgetErrorBoundary widgetName="Stockroom Order Form">
      <OrderFormApp />
    </WidgetErrorBoundary>
  </StrictMode>
);
