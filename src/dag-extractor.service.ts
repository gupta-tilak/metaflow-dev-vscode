/**
 * dag-extractor.service.ts
 * ─────────────────────────────────────────────────────────────────────────
 * Manages the long-lived Python child process that runs dag_extractor.py
 * in --server mode.  The VS Code extension communicates with it via
 * newline-delimited JSON (NDJSON) over stdio — no TCP port, no race
 * conditions, no firewall issues.
 *
 * Design Decision: stdio NDJSON vs. REST microserver
 * ─────────────────────────────────────────────────────
 *  • stdio NDJSON (chosen): spawned once, no port allocation, works in
 *    containers/remote SSH contexts, clean lifecycle with the extension
 *    host process, zero-config for users.
 *  • REST on localhost:  Port conflicts, requires health-check polling,
 *    lingering processes if extension crashes, blocked by strict firewall
 *    rules in corporate environments.
 *  • VS Code Language Server Protocol (LSP): Would require full LSP
 *    server implementation in Python — heavyweight for DAG extraction.
 *    Good future direction if we add diagnostics/completion.
 */

import * as vscode from "vscode";
import * as cp from "child_process";
import * as path from "path";
import { EventEmitter } from "events";

export interface DagStep {
  name: string;
  line: number;
  line_end: number;
  rank: number;
  decorators: string[];
  is_async: boolean;
  docstring: string | null;
  run_status?: {
    successful: boolean | null;
    finished: boolean;
    finished_at: string | null;
    task_id: string | null;
  };
}

export interface DagEdge {
  from: string;
  to: string;
  type: "linear" | "branch" | "foreach";
  foreach_var?: string;
}

export interface DagParameter {
  kind: "Parameter" | "IncludeFile";
  name: string;
  artifact_name: string;
  default?: unknown;
  help?: string;
  type?: string;
  required?: boolean;
}

export interface DagDescriptor {
  flow_name: string;
  file: string;
  steps: DagStep[];
  edges: DagEdge[];
  parameters: DagParameter[];
  latest_run?: {
    run_id: string;
    created_at: string;
    successful: boolean;
    finished: boolean;
    tags: string[];
  };
  error?: string;
}

type PendingRequest = {
  resolve: (dag: DagDescriptor) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
};

export class DagExtractorService extends EventEmitter implements vscode.Disposable {
  private proc: cp.ChildProcess | null = null;
  private buffer = "";
  private reqCounter = 0;
  private pending = new Map<number, PendingRequest>();
  private readonly scriptPath: string;
  private restarting = false;
  private readonly outputChannel: vscode.OutputChannel;

  constructor(private readonly extensionUri: vscode.Uri) {
    super();
    this.scriptPath = path.join(extensionUri.fsPath, "python", "dag_extractor.py");
    this.outputChannel = vscode.window.createOutputChannel("Metaflow DAG Extractor");
  }

  // ── Lifecycle ────────────────────────────────────────────────────────────

  async start(): Promise<void> {
    const pythonPath = this.resolvePythonPath();
    this.outputChannel.appendLine(`[DagExtractor] Starting with python: ${pythonPath}`);

    this.proc = cp.spawn(pythonPath, [this.scriptPath, "--server"], {
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env },
    });

    this.proc.stdout!.on("data", (chunk: Buffer) => {
      this.buffer += chunk.toString("utf-8");
      this.flushBuffer();
    });

    this.proc.stderr!.on("data", (chunk: Buffer) => {
      this.outputChannel.appendLine(`[Python stderr] ${chunk.toString("utf-8").trim()}`);
    });

    this.proc.on("exit", (code) => {
      this.outputChannel.appendLine(`[DagExtractor] Process exited with code ${code}`);
      if (!this.restarting) {
        this.scheduleRestart();
      }
    });

    // Verify the server is alive
    await this.ping();
    this.outputChannel.appendLine("[DagExtractor] Server ready.");
  }

  dispose(): void {
    this.restarting = true;
    this.proc?.kill();
    this.outputChannel.dispose();
    this.pending.forEach((p) => p.reject(new Error("Service disposed")));
    this.pending.clear();
  }

  // ── Public API ───────────────────────────────────────────────────────────

  /**
   * Extract DAG from a Python file. Returns a DagDescriptor.
   * Pass enrich=true to overlay Metaflow Client API run status
   * (requires metaflow to be installed in the active Python env).
   */
  async extract(filePath: string, enrich = false): Promise<DagDescriptor> {
    if (!this.proc || this.proc.exitCode !== null) {
      await this.start();
    }
    return this.sendRequest({ cmd: "extract", file: filePath, enrich });
  }

  // ── Internal ────────────────────────────────────────────────────────────

  private async ping(): Promise<void> {
    await this.sendRequest({ cmd: "ping" });
  }

  private sendRequest(payload: Record<string, unknown>): Promise<DagDescriptor> {
    const id = ++this.reqCounter;
    const line = JSON.stringify({ id, ...payload }) + "\n";

    return new Promise<DagDescriptor>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`DAG extraction timed out for request ${id}`));
      }, 15_000);

      this.pending.set(id, { resolve, reject, timer });
      this.proc!.stdin!.write(line, "utf-8");
    });
  }

  private flushBuffer(): void {
    let newline: number;
    while ((newline = this.buffer.indexOf("\n")) !== -1) {
      const line = this.buffer.slice(0, newline).trim();
      this.buffer = this.buffer.slice(newline + 1);
      if (!line) continue;
      try {
        const resp = JSON.parse(line) as { id: number; dag?: DagDescriptor; pong?: boolean; error?: string };
        const pending = this.pending.get(resp.id);
        if (!pending) continue;
        clearTimeout(pending.timer);
        this.pending.delete(resp.id);
        if (resp.error) {
          pending.reject(new Error(resp.error));
        } else {
          pending.resolve((resp.dag ?? resp) as DagDescriptor);
        }
      } catch {
        this.outputChannel.appendLine(`[DagExtractor] JSON parse error: ${line}`);
      }
    }
  }

  private scheduleRestart(): void {
    this.outputChannel.appendLine("[DagExtractor] Restarting in 2s...");
    setTimeout(() => {
      this.restarting = false;
      this.start().catch((e) =>
        this.outputChannel.appendLine(`[DagExtractor] Restart failed: ${e}`)
      );
    }, 2000);
  }

  /**
   * Resolve the Python executable path.
   *
   * Priority order (why this order matters):
   *  1. python.defaultInterpreterPath  — user's explicit choice in VS Code
   *  2. Active virtualenv / conda from ms-python extension
   *  3. System python3 / python fallback
   *
   * We do NOT hardcode "python3" because on Windows it may not exist
   * and on some systems python3 points to Python 2.x.
   */
  private resolvePythonPath(): string {
    const config = vscode.workspace.getConfiguration("python");
    const explicit = config.get<string>("defaultInterpreterPath");
    if (explicit && explicit !== "python") {
      return explicit;
    }
    // Try to get from ms-python extension's active interpreter
    const pyExt = vscode.extensions.getExtension("ms-python.python");
    if (pyExt?.isActive) {
      const api = pyExt.exports as { settings?: { getExecutionDetails?: () => { execCommand?: string[] } } };
      const exec = api.settings?.getExecutionDetails?.()?.execCommand;
      if (exec?.[0]) return exec[0];
    }
    return process.platform === "win32" ? "python" : "python3";
  }
}
