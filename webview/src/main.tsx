/**
 * webview/src/main.tsx — Webview entry point
 * Renders the DAG viewer React app into the #root div injected by dag-panel.provider.ts
 */
import React from "react";
import { createRoot } from "react-dom/client";
import App from "./dag-view";
import "./dag-view.css";

const container = document.getElementById("root");
if (container) {
  createRoot(container).render(
    <React.StrictMode>
      <App />
    </React.StrictMode>
  );
}
