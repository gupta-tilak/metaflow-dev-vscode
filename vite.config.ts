import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import path from "path";

// Vite config for the DAG webview panel and Run Configuration panel.
// Output goes to media/ so extension host providers can reference via extensionUri.
export default defineConfig({
  plugins: [react()],
  build: {
    outDir: "media",
    emptyOutDir: false,
    rollupOptions: {
      input: {
        // Each key becomes the [name] token in entryFileNames.
        // dag  → media/dag-view.js
        // run  → media/run-view.js
        dag: path.resolve(__dirname, "webview/src/main.tsx"),
        run: path.resolve(__dirname, "webview/src/run-main.tsx"),
      },
      output: {
        entryFileNames: "[name]-view.js",
        chunkFileNames: "[name]-[hash].js",
        assetFileNames: (assetInfo) => {
          // With multiple entry points Vite names CSS after the entry key
          // (dag.css, run.css). Map them to the names the extension host expects.
          if (assetInfo.name === "dag.css" || assetInfo.name === "dag-view.css")
            return "dag-view.css";
          if (assetInfo.name === "run.css" || assetInfo.name === "run-panel.css")
            return "run-view.css";
          if (assetInfo.name && assetInfo.name.endsWith(".css"))
            return "[name][extname]";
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
