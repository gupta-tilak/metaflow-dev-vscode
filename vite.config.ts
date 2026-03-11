import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import path from "path";

// Vite config for the DAG webview panel.
// Output goes to media/ so dag-panel.provider.ts can reference it via extensionUri.
export default defineConfig({
  plugins: [react()],
  build: {
    outDir: "media",
    emptyOutDir: false,
    rollupOptions: {
      input: path.resolve(__dirname, "webview/src/main.tsx"),
      output: {
        // Single deterministic bundle name the extension host references
        entryFileNames: "dag-view.js",
        chunkFileNames: "dag-view-[hash].js",
        assetFileNames: (assetInfo) => {
          if (assetInfo.name && assetInfo.name.endsWith(".css")) {
            return "dag-view.css";
          }
          return "[name]-[hash][extname]";
        },
      },
    },
    // Keep the worker for elkjs that requires a separate chunk
    target: "es2020",
    sourcemap: process.env.NODE_ENV !== "production",
  },
  resolve: {
    alias: {
      "elkjs/lib/elk.bundled.js": path.resolve(
        __dirname,
        "node_modules/elkjs/lib/elk.bundled.js"
      ),
    },
  },
});
