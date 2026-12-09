import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { WidgetErrorBoundary } from "../shared/ErrorBoundary";
import "../shared/theme.css";
import { TaskStatusApp } from "./TaskStatusApp";

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <WidgetErrorBoundary widgetName="Stockroom Task Status">
      <TaskStatusApp />
    </WidgetErrorBoundary>
  </StrictMode>
);
