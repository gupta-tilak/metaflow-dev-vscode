/**
 * run-main.tsx — Entry point for the Metaflow Run Configuration webview.
 * Compiled by Vite into media/run-view.js.
 */
import React from "react";
import { createRoot } from "react-dom/client";
import App from "./run-panel";

const container = document.getElementById("root");
if (container) {
  createRoot(container).render(
    <React.StrictMode>
      <App />
    </React.StrictMode>
  );
}
