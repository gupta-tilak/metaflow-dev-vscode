/**
 * dag-panel.provider.ts
 * ─────────────────────────────────────────────────────────────────────────
 * Manages the VS Code WebviewPanel that renders the interactive DAG.
 *
 * Design Decision: WebviewPanel vs. WebviewView vs. Custom Editor
 * ─────────────────────────────────────────────────────────────────
 *  • WebviewPanel (chosen): Opens in an editor column alongside code.
 *    Provides maximum screen real estate, can be opened/closed on demand,
 *    standard "split view" paradigm users expect for previews.
 *    Exactly how Markdown Preview works — familiar UX.
 *  • WebviewView (sidebar): Always visible in activity bar but limited
 *    vertical space. Good for the Artifact Browser (see artifact-view),
 *    not ideal for a graph that needs breathing room.
 *  • Custom Editor: Takes over the .py file itself — bad because users
 *    still want standard Python editing; not an alternative viewer.
 *
 * Design Decision: Live update trigger — onDidChangeTextDocument vs. FileSystemWatcher
 * ─────────────────────────────────────────────────────────────────────────────────────
 *  • onDidChangeTextDocument (chosen for in-memory updates): Fires on every
 *    keystroke, so we debounce 600ms. Uses the in-memory document buffer,
 *    meaning changes are reflected before the file is saved to disk.
 *  • FileSystemWatcher: Only fires on disk writes — misses unsaved changes.
 *    Used as a secondary trigger for external file changes (e.g. git checkout).
 *
 * We combine both: TextDocument for live typing feedback + FileSystemWatcher
 * for external modifications.
 */

import * as vscode from "vscode";
import * as path from "path";
import * as fs from "fs";
import { DagExtractorService, DagDescriptor } from "./dag-extractor.service";

export class DagPanelProvider implements vscode.Disposable {
  private panel: vscode.WebviewPanel | undefined;
  private currentFile: string | undefined;
  private debounceTimer: ReturnType<typeof setTimeout> | undefined;
  private fileWatcher: vscode.FileSystemWatcher | undefined;
  private disposables: vscode.Disposable[] = [];

  // ── Run-status polling ────────────────────────────────────────────────────
  private pollingInterval: ReturnType<typeof setInterval> | undefined;
  /** Cached run status, keyed by step name; re-injected on typing refreshes */
  private cachedStepStatus = new Map<string, DagDescriptor['steps'][number]['run_status']>();
  private cachedRunMeta: DagDescriptor['latest_run'] | undefined;

  constructor(
    private readonly extensionUri: vscode.Uri,
    private readonly extractor: DagExtractorService
  ) {}

  // ── Public Commands ──────────────────────────────────────────────────────

  /** Open or reveal the DAG panel for the active Python file. */
  async openForActiveEditor(): Promise<void> {
    const editor = vscode.window.activeTextEditor;
    if (!editor || editor.document.languageId !== "python") {
      vscode.window.showWarningMessage(
        "Metaflow DAG: Open a Python flow file first."
      );
      return;
    }
    await this.openForFile(editor.document.uri.fsPath);
  }

  async openForFile(filePath: string): Promise<void> {
    this.currentFile = filePath;
    this.ensurePanel(filePath);
    await this.refreshDag(filePath);
    this.attachFileWatcher(filePath);
  }

  /** Begin polling run status every `intervalMs` ms. Stops automatically when run finishes. */
  startPolling(intervalMs = 2000): void {
    this.stopPolling();
    // Open/reveal the panel so the user sees the animation
    if (this.currentFile) {
      this.ensurePanel(this.currentFile);
    }
    this.pollingInterval = setInterval(() => {
      if (this.currentFile) this.pollRunStatus();
    }, intervalMs);
  }

  stopPolling(): void {
    if (this.pollingInterval !== undefined) {
      clearInterval(this.pollingInterval);
      this.pollingInterval = undefined;
    }
  }

  private async pollRunStatus(): Promise<void> {
    if (!this.currentFile || !this.panel) return;
    try {
      const dag = await this.extractor.extract(this.currentFile, /* enrich= */ true);
      // Update caches so typing refreshes don't wipe run states
      if (dag.latest_run) this.cachedRunMeta = dag.latest_run;
      for (const step of dag.steps) {
        if (step.run_status) this.cachedStepStatus.set(step.name, step.run_status);
      }
      this.postDagToWebview(dag);
      // Stop once the run has finished
      if (dag.latest_run?.finished) this.stopPolling();
    } catch {
      // silently ignore transient poll errors
    }
  }

  dispose(): void {
    clearTimeout(this.debounceTimer);
    this.stopPolling();
    this.panel?.dispose();
    this.fileWatcher?.dispose();
    this.disposables.forEach((d) => d.dispose());
  }

  // ── Panel lifecycle ──────────────────────────────────────────────────────

  private ensurePanel(filePath: string): void {
    if (this.panel) {
      this.panel.reveal(vscode.ViewColumn.Beside);
      return;
    }

    const flowName = path.basename(filePath, ".py");
    this.panel = vscode.window.createWebviewPanel(
      "metaflowDag",
      `DAG: ${flowName}`,
      vscode.ViewColumn.Beside,
      {
        enableScripts: true,
        localResourceRoots: [
          vscode.Uri.joinPath(this.extensionUri, "media"),
        ],
        // Retain state when hidden — keeps graph scroll position
        retainContextWhenHidden: true,
      }
    );

    this.panel.webview.html = this.buildLoadingHtml();

    // Handle messages from the webview (navigate to line, etc.)
    this.panel.webview.onDidReceiveMessage(
      (msg) => this.handleWebviewMessage(msg),
      null,
      this.disposables
    );

    this.panel.onDidDispose(() => {
      this.panel = undefined;
      this.fileWatcher?.dispose();
    }, null, this.disposables);

    // Re-render when the active editor changes to a flow file
    vscode.window.onDidChangeActiveTextEditor(
      (editor) => {
        if (editor?.document.languageId === "python" && this.panel) {
          const newFile = editor.document.uri.fsPath;
          if (newFile !== this.currentFile) {
            this.openForFile(newFile);
          }
        }
      },
      null,
      this.disposables
    );

    // Live update on typing (debounced)
    vscode.workspace.onDidChangeTextDocument(
      (event) => {
        if (
          event.document.uri.fsPath === this.currentFile &&
          this.panel
        ) {
          this.scheduleDebouncedRefresh(event.document.uri.fsPath);
        }
      },
      null,
      this.disposables
    );
  }

  private attachFileWatcher(filePath: string): void {
    this.fileWatcher?.dispose();
    this.fileWatcher = vscode.workspace.createFileSystemWatcher(filePath);
    this.fileWatcher.onDidChange(() => {
      if (this.currentFile) this.refreshDag(this.currentFile);
    });
  }

  // ── Refresh pipeline ─────────────────────────────────────────────────────

  private scheduleDebouncedRefresh(filePath: string): void {
    clearTimeout(this.debounceTimer);
    this.debounceTimer = setTimeout(() => {
      this.refreshDagFromDocument(filePath);
    }, 600); // 600ms debounce — responsive but not thrashing
  }

  /** Refresh from in-memory document buffer (unsaved changes). */
  private async refreshDagFromDocument(filePath: string): Promise<void> {
    const doc = vscode.workspace.textDocuments.find(
      (d) => d.uri.fsPath === filePath
    );
    if (!doc) return;

    // Write to a temp file so the Python extractor can read it
    const tmpPath = filePath + ".mftmp";
    try {
      fs.writeFileSync(tmpPath, doc.getText(), "utf-8");
      const dag = await this.extractor.extract(tmpPath);
      dag.file = filePath; // restore original path for display

      // Re-inject cached run status so that typing doesn't wipe live states
      if (this.cachedRunMeta) dag.latest_run = this.cachedRunMeta;
      for (const step of dag.steps) {
        const cached = this.cachedStepStatus.get(step.name);
        if (cached) step.run_status = cached;
      }

      this.postDagToWebview(dag);
    } finally {
      try { fs.unlinkSync(tmpPath); } catch { /* ignore */ }
    }
  }

  private async refreshDag(filePath: string): Promise<void> {
    if (!this.panel) return;
    this.panel.webview.postMessage({ type: "loading" });
    try {
      const dag = await this.extractor.extract(filePath, /* enrich= */ true);
      this.postDagToWebview(dag);
    } catch (err) {
      this.panel.webview.postMessage({
        type: "error",
        message: String(err),
      });
    }
  }

  private postDagToWebview(dag: DagDescriptor): void {
    if (!this.panel) return;
    // Update panel title
    if (dag.flow_name) {
      this.panel.title = `DAG: ${dag.flow_name}`;
    }
    this.panel.webview.postMessage({ type: "dag", payload: dag });
  }

  // ── Webview messages from graph (user interactions) ──────────────────────

  private handleWebviewMessage(msg: { type: string; step?: string; line?: number }): void {
    switch (msg.type) {
      case "navigateToStep": {
        // User clicked a node — jump to that step's definition in editor
        if (this.currentFile && msg.line) {
          vscode.window.showTextDocument(
            vscode.Uri.file(this.currentFile),
            {
              selection: new vscode.Range(
                new vscode.Position(msg.line - 1, 0),
                new vscode.Position(msg.line - 1, 0)
              ),
              viewColumn: vscode.ViewColumn.One,
            }
          );
        }
        break;
      }
      case "debugStep": {
        // Inject a launch.json configuration and start debugging the step
        if (this.currentFile && msg.step) {
          this.launchStepDebugger(this.currentFile, msg.step);
        }
        break;
      }
      case "ready": {
        // Webview finished loading — send current DAG immediately
        if (this.currentFile) this.refreshDag(this.currentFile);
        break;
      }
    }
  }

  /** Programmatically create a launch configuration for a step. */
  private async launchStepDebugger(filePath: string, stepName: string): Promise<void> {
    const config: vscode.DebugConfiguration = {
      type: "python",
      name: `Debug: ${stepName}`,
      request: "launch",
      program: filePath,
      args: ["spin", stepName],
      console: "integratedTerminal",
      justMyCode: false,
    };
    await vscode.debug.startDebugging(
      vscode.workspace.getWorkspaceFolder(vscode.Uri.file(filePath)),
      config
    );
  }

  // ── HTML skeleton (actual rendering logic lives in the webview React app) ─

  private buildLoadingHtml(): string {
    const nonce = getNonce();
    const cspSource = this.panel!.webview.cspSource;

    // The webview loads the bundled React app from the media/ directory.
    // The bundle includes ELKjs for layout and D3 for SVG rendering.
    const scriptUri = this.panel!.webview.asWebviewUri(
      vscode.Uri.joinPath(this.extensionUri, "media", "dag-view.js")
    );
    const styleUri = this.panel!.webview.asWebviewUri(
      vscode.Uri.joinPath(this.extensionUri, "media", "dag-view.css")
    );

    return /* html */ `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <meta http-equiv="Content-Security-Policy"
    content="default-src 'none';
             style-src ${cspSource} 'unsafe-inline';
             script-src 'nonce-${nonce}' ${cspSource};
             img-src ${cspSource} data:;
             font-src ${cspSource};">
  <link rel="stylesheet" href="${styleUri}">
  <title>Metaflow DAG</title>
</head>
<body>
  <div id="root"></div>
  <script nonce="${nonce}" src="${scriptUri}"></script>
</body>
</html>`;
  }
}

function getNonce(): string {
  const chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
  return Array.from({ length: 32 }, () =>
    chars[Math.floor(Math.random() * chars.length)]
  ).join("");
}
