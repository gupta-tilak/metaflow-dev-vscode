const vscode   = require('vscode');
const path     = require('path');
const { spawn, execFile } = require('child_process');
const readline = require('readline');

// ─────────────────────────────────────────────────────────────────────────────
// Legacy terminal state (unchanged from original)
// ─────────────────────────────────────────────────────────────────────────────
let sharedTerminal = null;

// ─────────────────────────────────────────────────────────────────────────────
// Analysis server state
// ─────────────────────────────────────────────────────────────────────────────
let serverProcess   = null;
let pendingRequests = new Map();   // id → { resolve, reject, timer }
let requestCounter  = 0;
let diagnosticsEnabled = false;
// Extra METAFLOW_* env vars injected into the server subprocess.
// Set once in activate() from the metaflow.serviceUrl setting and reused on
// auto-restart so the restarted process sees the same configuration.
let serverExtraEnv  = {};

// ─────────────────────────────────────────────────────────────────────────────
// DAG panel state
// ─────────────────────────────────────────────────────────────────────────────
let dagPanel         = null;
let dagCurrentFile   = null;
let dagDebounceTimer = null;

// ─────────────────────────────────────────────────────────────────────────────
// Python path resolution
// ─────────────────────────────────────────────────────────────────────────────

async function resolvePythonPath() {
  const cfg = vscode.workspace.getConfiguration('metaflow');
  const explicit = cfg.get('pythonPath');
  if (explicit && explicit.trim()) return explicit.trim();
  try {
    const pyExt = vscode.extensions.getExtension('ms-python.python');
    if (pyExt) {
      if (!pyExt.isActive) await pyExt.activate();
      const details = pyExt.exports?.settings?.getExecutionDetails?.();
      if (details?.execCommand?.[0]) return details.execCommand[0];
    }
  } catch (_) {}
  return 'python';
}

async function resolvePythonPathForServer() {
  const mfCfg = vscode.workspace.getConfiguration('metaflow');
  const mfPath = mfCfg.get('pythonPath');
  if (mfPath && mfPath.trim()) return mfPath.trim();

  const pyCfg = vscode.workspace.getConfiguration('python');
  const pyPath = pyCfg.get('pythonPath');
  if (pyPath && pyPath.trim() && pyPath.trim() !== 'python') return pyPath.trim();

  try {
    const pyExt = vscode.extensions.getExtension('ms-python.python');
    if (pyExt) {
      if (!pyExt.isActive) await pyExt.activate();
      const details = pyExt.exports?.settings?.getExecutionDetails?.();
      if (details?.execCommand?.[0]) return details.execCommand[0];
    }
  } catch (_) {}

  return new Promise((resolve) => {
    execFile('python3', ['--version'], (err) => {
      resolve(err ? 'python' : 'python3');
    });
  });
}

// ─────────────────────────────────────────────────────────────────────────────
// Server lifecycle
// ─────────────────────────────────────────────────────────────────────────────

function startServer(pythonPath, context) {
  const serverScript = path.join(context.extensionPath, 'server', 'analyzer.py');
  // Inherit the full VS Code process environment so that METAFLOW_HOME,
  // METAFLOW_DEFAULT_DATASTORE, and any other ambient vars are visible.
  // Overlay serverExtraEnv last so the user's metaflow.serviceUrl setting always
  // wins over whatever happens to be set in the parent process environment.
  serverProcess = spawn(pythonPath, [serverScript], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env:   { ...process.env, ...serverExtraEnv },
  });

  const rl = readline.createInterface({ input: serverProcess.stdout });
  rl.on('line', (line) => {
    try {
      const msg     = JSON.parse(line);
      const pending = pendingRequests.get(msg.id);
      if (!pending) return;
      clearTimeout(pending.timer);
      pendingRequests.delete(msg.id);
      if (msg.error) pending.reject(new Error(msg.error));
      else           pending.resolve(msg);   // full msg; callers pick .diagnostics or .dag
    } catch (e) { /* malformed line */ }
  });

  serverProcess.stderr.on('data', (data) => {
    console.error('[metaflow-server]', data.toString());
  });

  serverProcess.on('exit', (code) => {
    serverProcess = null;
    if (code !== 0 && diagnosticsEnabled) {
      setTimeout(() => startServer(pythonPath, context), 2000);
    }
  });
}

// ─────────────────────────────────────────────────────────────────────────────
// Generic server request
// ─────────────────────────────────────────────────────────────────────────────

function sendServerRequest(method, params, timeoutMs = 5000) {
  if (!serverProcess) return Promise.reject(new Error('Server not running'));
  return new Promise((resolve, reject) => {
    const id    = `req-${++requestCounter}`;
    const timer = setTimeout(() => {
      pendingRequests.delete(id);
      reject(new Error('Request timeout'));
    }, timeoutMs);
    pendingRequests.set(id, { resolve, reject, timer });
    serverProcess.stdin.write(JSON.stringify({ id, method, params }) + '\n');
  });
}

// ─────────────────────────────────────────────────────────────────────────────
// Diagnostics
// ─────────────────────────────────────────────────────────────────────────────

function analyzeDocument(document) {
  if (!serverProcess || document.languageId !== 'python') return Promise.resolve([]);
  return sendServerRequest('analyze', {
    uri:  document.uri.toString(),
    text: document.getText()
  }).then(msg => msg.diagnostics || []);
}

// ─────────────────────────────────────────────────────────────────────────────
// DAG extraction
// ─────────────────────────────────────────────────────────────────────────────

function extractDag(document) {
  if (!serverProcess || document.languageId !== 'python') {
    return Promise.reject(new Error('Server not ready'));
  }
  return sendServerRequest('extract_dag', {
    uri:  document.uri.toString(),
    text: document.getText()
  }).then(msg => msg.dag);
}

// ─────────────────────────────────────────────────────────────────────────────
// DAG Panel
// ─────────────────────────────────────────────────────────────────────────────

function openDagPanel(document, context) {
  if (!document || document.languageId !== 'python') {
    vscode.window.showWarningMessage('Metaflow: open a Python flow file first.');
    return;
  }

  dagCurrentFile = document.uri.fsPath;
  const flowName = path.basename(dagCurrentFile, '.py');

  if (dagPanel) {
    dagPanel.reveal(vscode.ViewColumn.Beside);
  } else {
    dagPanel = vscode.window.createWebviewPanel(
      'metaflowDag',
      'DAG: ' + flowName,
      vscode.ViewColumn.Beside,
      {
        enableScripts: true,
        localResourceRoots: [vscode.Uri.file(path.join(context.extensionPath, 'media'))],
        retainContextWhenHidden: true,
      }
    );

    dagPanel.webview.html = getDagWebviewHtml(dagPanel.webview, context);

    dagPanel.webview.onDidReceiveMessage(msg => {
      if (msg.type === 'ready') {
        refreshDagPanel(document);
      } else if (msg.type === 'navigateToStep') {
        if (dagCurrentFile) {
          vscode.window.showTextDocument(vscode.Uri.file(dagCurrentFile), {
            selection: new vscode.Range(msg.line, 0, msg.line, 0),
            viewColumn: vscode.ViewColumn.One,
            preserveFocus: false,
          });
        }
      } else if (msg.type === 'debugStep') {
        if (dagCurrentFile) {
          vscode.debug.startDebugging(
            vscode.workspace.getWorkspaceFolder(vscode.Uri.file(dagCurrentFile)),
            {
              type:    'python',
              name:    'Metaflow: debug ' + msg.step,
              request: 'launch',
              program: dagCurrentFile,
              args:    ['spin', msg.step],
              console: 'integratedTerminal',
            }
          );
        }
      }
    });

    dagPanel.onDidDispose(() => {
      dagPanel = null;
      dagCurrentFile = null;
    });
  }

  dagPanel.title = 'DAG: ' + flowName;
  refreshDagPanel(document);
}

function refreshDagPanel(document) {
  if (!dagPanel) return;
  dagPanel.webview.postMessage({ type: 'loading' });

  extractDag(document)
    .then(dag => {
      if (dagPanel) {
        dagPanel.title = 'DAG: ' + (dag.flow_name || path.basename(dagCurrentFile, '.py'));
        dagPanel.webview.postMessage({ type: 'dag', payload: dag });
      }
    })
    .catch(err => {
      if (dagPanel) {
        dagPanel.webview.postMessage({ type: 'error', message: String(err) });
      }
    });
}

function scheduleDagRefresh(document) {
  if (!dagPanel || document.uri.fsPath !== dagCurrentFile) return;
  clearTimeout(dagDebounceTimer);
  dagDebounceTimer = setTimeout(() => refreshDagPanel(document), 600);
}

// ─────────────────────────────────────────────────────────────────────────────
// Webview HTML
// ─────────────────────────────────────────────────────────────────────────────

function getDagWebviewHtml(webview, context) {
  const scriptUri = webview.asWebviewUri(
    vscode.Uri.file(path.join(context.extensionPath, 'media', 'dag-view.js'))
  );
  const styleUri = webview.asWebviewUri(
    vscode.Uri.file(path.join(context.extensionPath, 'media', 'dag-view.css'))
  );
  const nonce = generateNonce();
  const csp   = webview.cspSource;

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <meta http-equiv="Content-Security-Policy"
    content="default-src 'none';
             style-src ${csp} 'unsafe-inline';
             script-src 'nonce-${nonce}' ${csp};
             img-src ${csp} data:;
             font-src ${csp};">
  <link rel="stylesheet" href="${styleUri}">
  <title>Metaflow DAG</title>
</head>
<body>
  <div id="root"></div>
  <script nonce="${nonce}" src="${scriptUri}"></script>
</body>
</html>`;
}

function generateNonce() {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  let n = '';
  for (let i = 0; i < 32; i++) n += chars[Math.floor(Math.random() * chars.length)];
  return n;
}

// ─────────────────────────────────────────────────────────────────────────────
// Artifact Browser — helpers
// ─────────────────────────────────────────────────────────────────────────────

/** Stable string ID for any artifact tree node. */
function artifactNodeId(node) {
  switch (node.kind) {
    case 'flow':     return `flow:${node.flowName}`;
    case 'run':      return `run:${node.flowName}:${node.runId}`;
    case 'step':     return `step:${node.flowName}:${node.runId}:${node.stepName}`;
    case 'task':     return `task:${node.flowName}:${node.runId}:${node.stepName}:${node.taskId}`;
    case 'artifact': return `artifact:${node.flowName}:${node.runId}:${node.stepName}:${node.taskId}:${node.artifactName}`;
    default:         return `${node.kind}:${Math.random()}`;
  }
}

/** Format an ISO date string to a short human-readable date, e.g. "Mar 12, '26". */
function formatArtifactDate(isoString) {
  if (!isoString) return null;
  try {
    const d = new Date(isoString);
    return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: '2-digit' });
  } catch (_) {
    return isoString.split('T')[0] || null;
  }
}

/** VS Code ThemeIcon for a run based on its status string. */
function runThemeIcon(status) {
  switch (status) {
    case 'successful':
      return new vscode.ThemeIcon('pass-filled', new vscode.ThemeColor('testing.iconPassed'));
    case 'failed':
      return new vscode.ThemeIcon('error', new vscode.ThemeColor('testing.iconFailed'));
    case 'running':
      return new vscode.ThemeIcon('loading~spin');
    default:
      return new vscode.ThemeIcon('circle-outline');
  }
}

/** VS Code ThemeIcon for a task based on its success flag (true/false/null). */
function taskThemeIcon(successful) {
  if (successful === true)
    return new vscode.ThemeIcon('pass', new vscode.ThemeColor('testing.iconPassed'));
  if (successful === false)
    return new vscode.ThemeIcon('error', new vscode.ThemeColor('testing.iconFailed'));
  return new vscode.ThemeIcon('loading~spin');
}

// ─────────────────────────────────────────────────────────────────────────────
// Artifact Browser — TreeDataProvider
//
// Node kinds (plain objects, discriminated by `kind`):
//   flow     { kind, flowName, latestRunId }
//   run      { kind, flowName, runId, status, createdAt, finishedAt, successful }
//   step     { kind, flowName, runId, stepName, taskCount }
//   task     { kind, flowName, runId, stepName, taskId, successful, finishedAt }
//   artifact { kind, flowName, runId, stepName, taskId, artifactName }
//   loading  { kind, parentId }   — placeholder while a fetch is in-flight
//   info     { kind, message }    — empty-state label
//   error    { kind, message }    — inline error label
//
// Lazy-loading strategy
// ---------------------
// getChildren(element) always returns synchronously.  When data is not yet
// cached it returns a [loadingNode] placeholder and kicks off an async fetch.
// On completion it updates _cache and fires onDidChangeTreeData(element) so
// VS Code re-calls getChildren and receives the real data.  This avoids VS Code
// collapsing the node or stalling the UI while the Promise resolves.
// ─────────────────────────────────────────────────────────────────────────────

class ArtifactTreeProvider {
  constructor() {
    this._onDidChangeTreeData = new vscode.EventEmitter();
    /** @type {vscode.Event<any>} */
    this.onDidChangeTreeData  = this._onDidChangeTreeData.event;
    /** @type {Map<string, any[]>} cacheKey → resolved child nodes */
    this._cache   = new Map();
    /** @type {Set<string>} cacheKeys currently being fetched */
    this._loading = new Set();
  }

  /** Full tree refresh — clears every cache entry. */
  refresh() {
    this._cache.clear();
    this._loading.clear();
    this._onDidChangeTreeData.fire(undefined);
  }

  /**
   * Per-flow refresh — clears only the cache entries that belong to
   * flowNode and fires a targeted event so only that subtree re-renders.
   * The root flow list retains its cached entry (latest_run_id may be
   * stale after a per-flow refresh, which is acceptable — use the global
   * refresh button to update it).
   */
  refreshFlow(flowNode) {
    const fn = flowNode.flowName;
    for (const key of [...this._cache.keys()]) {
      if (
        key === `flow:${fn}` ||
        key.startsWith(`run:${fn}:`) ||
        key.startsWith(`step:${fn}:`) ||
        key.startsWith(`task:${fn}:`)
      ) {
        this._cache.delete(key);
        this._loading.delete(key);
      }
    }
    this._onDidChangeTreeData.fire(flowNode);
  }

  getTreeItem(node) {
    switch (node.kind) {

      case 'flow': {
        const item = new vscode.TreeItem(
          node.flowName, vscode.TreeItemCollapsibleState.Collapsed
        );
        item.id           = artifactNodeId(node);
        item.iconPath     = new vscode.ThemeIcon('symbol-class');
        item.contextValue = 'flow';
        item.description  = node.latestRunId ? `latest: ${node.latestRunId}` : 'no runs';
        item.tooltip      = new vscode.MarkdownString(
          `**Flow:** \`${node.flowName}\`\n\nLatest run: ${node.latestRunId || '—'}`
        );
        return item;
      }

      case 'run': {
        const item = new vscode.TreeItem(
          node.runId, vscode.TreeItemCollapsibleState.Collapsed
        );
        item.id           = artifactNodeId(node);
        item.iconPath     = runThemeIcon(node.status);
        item.contextValue = 'run';
        const dateStr     = formatArtifactDate(node.createdAt);
        item.description  = node.status + (dateStr ? ' · ' + dateStr : '');
        item.tooltip      = new vscode.MarkdownString(
          `**Run:** \`${node.flowName}/${node.runId}\`\n\n` +
          `Status: ${node.status}\n\n` +
          `Started: ${node.createdAt  || '—'}\n\n` +
          `Finished: ${node.finishedAt || 'running'}`
        );
        return item;
      }

      case 'step': {
        const taskLabel = node.taskCount === 1 ? '1 task' : `${node.taskCount} tasks`;
        const item = new vscode.TreeItem(
          node.stepName, vscode.TreeItemCollapsibleState.Collapsed
        );
        item.id           = artifactNodeId(node);
        item.iconPath     = new vscode.ThemeIcon('symbol-method');
        item.contextValue = 'step';
        item.description  = taskLabel;
        item.tooltip      = `Step: ${node.stepName}`;
        return item;
      }

      case 'task': {
        const item = new vscode.TreeItem(
          `task ${node.taskId}`, vscode.TreeItemCollapsibleState.Collapsed
        );
        item.id           = artifactNodeId(node);
        item.iconPath     = taskThemeIcon(node.successful);
        item.contextValue = 'task';
        const dateStr     = formatArtifactDate(node.finishedAt);
        item.description  = dateStr || (node.successful === null ? 'running' : '');
        item.tooltip      = new vscode.MarkdownString(
          `**Task:** \`${node.taskId}\`\n\nFinished: ${node.finishedAt || 'running'}`
        );
        return item;
      }

      case 'artifact': {
        const item = new vscode.TreeItem(
          node.artifactName, vscode.TreeItemCollapsibleState.None
        );
        item.id           = artifactNodeId(node);
        item.iconPath     = new vscode.ThemeIcon('symbol-variable');
        item.contextValue = 'artifact';
        item.tooltip      = new vscode.MarkdownString(
          `**Artifact:** \`${node.artifactName}\`\n\n` +
          `\`${node.flowName}/${node.runId}/${node.stepName}/${node.taskId}\`\n\n` +
          `Click to inspect value`
        );
        item.command = {
          command:   'metaflow.artifactBrowser.openArtifact',
          title:     'Open Artifact',
          arguments: [node],
        };
        return item;
      }

      case 'loading': {
        const item = new vscode.TreeItem('Loading…', vscode.TreeItemCollapsibleState.None);
        item.iconPath     = new vscode.ThemeIcon('loading~spin');
        item.contextValue = 'loading';
        return item;
      }

      case 'info': {
        const item = new vscode.TreeItem(node.message, vscode.TreeItemCollapsibleState.None);
        item.iconPath     = new vscode.ThemeIcon('info');
        item.contextValue = 'info';
        return item;
      }

      case 'error': {
        const item = new vscode.TreeItem(node.message, vscode.TreeItemCollapsibleState.None);
        item.iconPath     = new vscode.ThemeIcon('warning');
        item.contextValue = 'error';
        return item;
      }

      default:
        return new vscode.TreeItem('Unknown', vscode.TreeItemCollapsibleState.None);
    }
  }

  getChildren(element) {
    // ── root: list all flows ──────────────────────────────────────────────
    if (!element) {
      return this._getOrFetch('__root__', undefined, () =>
        sendServerRequest('list_flows', {}).then(msg => {
          if (msg.error) throw new Error(msg.error);
          return msg.flows && msg.flows.length > 0
            ? msg.flows.map(f => ({
                kind:        'flow',
                flowName:    f.name,
                latestRunId: f.latest_run_id,
              }))
            : [{
                kind: 'info',
                message:
                  'No Metaflow flows found.\n\n' +
                  'For metaflow-dev: set metaflow.metaflowHome and metaflow.metaflowProfile ' +
                  '(e.g. Home = ~/.../devtools/.devtools, Profile = local), then click ↻.\n\n' +
                  'For a remote service: set metaflow.serviceUrl (e.g. http://localhost:8080), then click ↻.',
              }];
        })
      );
    }

    // ── flow: list runs ───────────────────────────────────────────────────
    if (element.kind === 'flow') {
      const maxRuns = vscode.workspace
        .getConfiguration('metaflow')
        .get('artifactBrowser.maxRuns', 10);
      return this._getOrFetch(artifactNodeId(element), element, () =>
        sendServerRequest('list_runs', {
          flow_name: element.flowName,
          limit:     maxRuns,
        }).then(msg => {
          if (msg.error) throw new Error(msg.error);
          return msg.runs && msg.runs.length > 0
            ? msg.runs.map(r => ({
                kind:       'run',
                flowName:   element.flowName,
                runId:      r.id,
                status:     r.status,
                createdAt:  r.created_at,
                finishedAt: r.finished_at,
                successful: r.successful,
              }))
            : [{ kind: 'info', message: 'No runs found.' }];
        })
      );
    }

    // ── run: list steps ───────────────────────────────────────────────────
    if (element.kind === 'run') {
      return this._getOrFetch(artifactNodeId(element), element, () =>
        sendServerRequest('list_steps', {
          flow_name: element.flowName,
          run_id:    element.runId,
        }).then(msg => {
          if (msg.error) throw new Error(msg.error);
          return msg.steps && msg.steps.length > 0
            ? msg.steps.map(s => ({
                kind:      'step',
                flowName:  element.flowName,
                runId:     element.runId,
                stepName:  s.name,
                taskCount: s.task_count,
              }))
            : [{ kind: 'info', message: 'No steps found.' }];
        })
      );
    }

    // ── step: list tasks ──────────────────────────────────────────────────
    if (element.kind === 'step') {
      return this._getOrFetch(artifactNodeId(element), element, () =>
        sendServerRequest('list_tasks', {
          flow_name: element.flowName,
          run_id:    element.runId,
          step_name: element.stepName,
        }).then(msg => {
          if (msg.error) throw new Error(msg.error);
          return msg.tasks && msg.tasks.length > 0
            ? msg.tasks.map(t => ({
                kind:       'task',
                flowName:   element.flowName,
                runId:      element.runId,
                stepName:   element.stepName,
                taskId:     t.id,
                successful: t.successful,
                finishedAt: t.finished_at,
              }))
            : [{ kind: 'info', message: 'No tasks found.' }];
        })
      );
    }

    // ── task: list artifact names ─────────────────────────────────────────
    if (element.kind === 'task') {
      return this._getOrFetch(artifactNodeId(element), element, () =>
        sendServerRequest('list_artifacts', {
          flow_name: element.flowName,
          run_id:    element.runId,
          step_name: element.stepName,
          task_id:   element.taskId,
        }).then(msg => {
          if (msg.error) throw new Error(msg.error);
          return msg.artifacts && msg.artifacts.length > 0
            ? msg.artifacts.map(a => ({
                kind:         'artifact',
                flowName:     element.flowName,
                runId:        element.runId,
                stepName:     element.stepName,
                taskId:       element.taskId,
                artifactName: a.name,
              }))
            : [{ kind: 'info', message: 'No artifacts found.' }];
        })
      );
    }

    return [];
  }

  /**
   * Core lazy-loading helper.
   *
   * If `cacheKey` is already in the cache, returns the cached nodes.
   * If a fetch is already in-flight, returns a loading placeholder.
   * Otherwise starts fetchFn(), stores a loading placeholder immediately,
   * then updates the cache and fires onDidChangeTreeData(element) when done.
   *
   * @param {string}        cacheKey  Stable identifier for this set of children.
   * @param {any|undefined} element   The parent node (undefined for root).
   * @param {() => Promise<any[]>} fetchFn  Async supplier of child nodes.
   */
  _getOrFetch(cacheKey, element, fetchFn) {
    if (this._cache.has(cacheKey)) {
      return this._cache.get(cacheKey);
    }
    if (this._loading.has(cacheKey)) {
      return [{ kind: 'loading', parentId: cacheKey }];
    }

    this._loading.add(cacheKey);
    fetchFn()
      .then(nodes => {
        this._loading.delete(cacheKey);
        this._cache.set(cacheKey, nodes);
        this._onDidChangeTreeData.fire(element);
      })
      .catch(err => {
        this._loading.delete(cacheKey);
        const errorMsg = serverProcess
          ? `Error: ${(err && err.message) ? err.message : String(err)}`
          : 'Metaflow server not running.\n\n' +
            'Set metaflow.pythonPath to the Python interpreter that has ' +
            'Metaflow installed (e.g. /your-project/.venv/bin/python), ' +
            'then reload the window or click \u21bb.';
        this._cache.set(cacheKey, [{ kind: 'error', message: errorMsg }]);
        this._onDidChangeTreeData.fire(element);
      });

    return [{ kind: 'loading', parentId: cacheKey }];
  }

  dispose() {
    this._onDidChangeTreeData.dispose();
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Artifact Browser — TextDocumentContentProvider
//
// Serves virtual read-only documents under the URI scheme:
//   metaflow-artifact://browser/{flowName}/{runId}/{stepName}/{taskId}/{artifactName}
//
// Each path segment is encodeURIComponent-encoded so that names containing
// slashes or special characters round-trip correctly.
//
// Caching: artifact values are immutable (each URI identifies a specific
// historical artifact), so we cache the rendered text indefinitely.
// The cache is cleared when the extension deactivates.
// ─────────────────────────────────────────────────────────────────────────────

class ArtifactDocumentProvider {
  constructor() {
    this._onDidChange = new vscode.EventEmitter();
    /** @type {vscode.Event<vscode.Uri>} */
    this.onDidChange  = this._onDidChange.event;
    /** @type {Map<string, string>} uri.toString() → rendered text */
    this._cache       = new Map();
  }

  /**
   * @param {vscode.Uri} uri
   * @returns {string | Promise<string>}
   */
  provideTextDocumentContent(uri) {
    const key = uri.toString();
    if (this._cache.has(key)) {
      return this._cache.get(key);
    }

    // Parse path: /MyFlow/1234/start/1/my_artifact
    const segments = uri.path.replace(/^\//, '').split('/').map(decodeURIComponent);
    if (segments.length < 5) {
      return `# Error: malformed artifact URI\n# URI: ${uri.toString()}\n`;
    }
    const [flowName, runId, stepName, taskId, artifactName] = segments;

    // 30-second timeout — artifact.data may need to fetch from S3 / GCS / Azure.
    return sendServerRequest(
      'get_artifact_value',
      {
        flow_name:     flowName,
        run_id:        runId,
        step_name:     stepName,
        task_id:       taskId,
        artifact_name: artifactName,
      },
      30_000
    )
      .then(msg => {
        if (msg.error) throw new Error(msg.error);
        const art = msg.artifact;
        const lines = [
          '# Metaflow Artifact',
          `# Path:     ${flowName} / ${runId} / ${stepName} / ${taskId} / ${artifactName}`,
          `# Type:     ${art.type_name}`,
        ];
        if (art.truncated) {
          lines.push('# Note:     Value truncated at 50 KB. Use the Metaflow Client API to inspect the full value.');
        }
        lines.push('', '');
        const content = lines.join('\n') + art.text;
        this._cache.set(key, content);
        // Belt-and-suspenders: fire onDidChange so VS Code re-reads the
        // document if the initial Promise result was not awaited.
        this._onDidChange.fire(uri);
        return content;
      })
      .catch(err => {
        const content = `# Error fetching artifact\n# ${(err && err.message) || String(err)}\n`;
        // Do not cache errors — allow the user to retry by reopening.
        return content;
      });
  }

  dispose() {
    this._cache.clear();
    this._onDidChange.dispose();
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Artifact Browser — open artifact in a virtual document
// ─────────────────────────────────────────────────────────────────────────────

async function openArtifactDocument(node) {
  const segments = [
    node.flowName, node.runId, node.stepName, node.taskId, node.artifactName,
  ].map(encodeURIComponent);

  const uri = vscode.Uri.parse(`metaflow-artifact://browser/${segments.join('/')}`);
  const doc = await vscode.workspace.openTextDocument(uri);
  await vscode.window.showTextDocument(doc, {
    preview:       true,
    preserveFocus: false,
  });
}

// ─────────────────────────────────────────────────────────────────────────────
// Legacy terminal commands
// ─────────────────────────────────────────────────────────────────────────────

async function runPythonCommand(mode) {
  const editor = vscode.window.activeTextEditor;
  if (!editor) return;

  const doc = editor.document;
  await doc.save();

  const cursorLine = editor.selection.active.line;

  let funcName = null;
  for (let i = cursorLine; i >= 0; i--) {
    const match = doc.lineAt(i).text.match(/^\s*(?:async\s+)?def\s+(\w+)/);
    if (match) { funcName = match[1]; break; }
  }

  if (!funcName) {
    vscode.window.showErrorMessage('No enclosing Python function found.');
    return;
  }

  const filePath   = doc.uri.fsPath;
  const fileDir    = path.dirname(filePath);
  const pythonPath = await resolvePythonPath();

  const command = mode === 'run_func'
    ? `"${pythonPath}" "${filePath}" run`
    : `"${pythonPath}" "${filePath}" spin ${funcName}`;

  const serviceUrl = vscode.workspace.getConfiguration('metaflow').get('serviceUrl');
  const terminalEnv = {};
  if (serviceUrl && serviceUrl.trim()) {
    terminalEnv['METAFLOW_DEFAULT_METADATA'] = 'service';
    terminalEnv['METAFLOW_SERVICE_URL'] = serviceUrl.trim();
  }

  if (!sharedTerminal || sharedTerminal.exitStatus !== undefined) {
    sharedTerminal = vscode.window.createTerminal({ name: 'Metaflow Runner', env: terminalEnv });
  }
  sharedTerminal.show(true);
  sharedTerminal.sendText(`cd "${fileDir}" && ${command}`);
}

// ─────────────────────────────────────────────────────────────────────────────
// activate
// ─────────────────────────────────────────────────────────────────────────────

async function activate(context) {

  context.subscriptions.push(
    vscode.commands.registerCommand('extension.runPythonFunction',
      () => runPythonCommand('run_func')),
    vscode.commands.registerCommand('extension.spinPythonFunction',
      () => runPythonCommand('spin'))
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('metaflow.openDagView', () => {
      const editor = vscode.window.activeTextEditor;
      openDagPanel(editor && editor.document, context);
    })
  );

  const statusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
  statusBar.text    = '$(type-hierarchy) Metaflow';
  statusBar.command = 'metaflow.openDagView';
  statusBar.tooltip = 'Open Metaflow DAG Viewer (Ctrl+Alt+D)';
  statusBar.show();
  context.subscriptions.push(statusBar);

  const diagnosticCollection = vscode.languages.createDiagnosticCollection('metaflow');
  context.subscriptions.push(diagnosticCollection);

  let debounceTimer = null;
  function scheduleAnalysis(document) {
    if (document.languageId !== 'python') return;
    clearTimeout(debounceTimer);
    debounceTimer = setTimeout(async () => {
      try {
        const results = await analyzeDocument(document);
        const diags = results.map(d => {
          const range = new vscode.Range(d.line, d.col_start, d.line, d.col_end);
          const diag  = new vscode.Diagnostic(range, d.message,
            d.severity === 'warning'
              ? vscode.DiagnosticSeverity.Warning
              : vscode.DiagnosticSeverity.Error);
          diag.source = 'metaflow';
          diag.code   = d.rule;
          return diag;
        });
        diagnosticCollection.set(document.uri, diags);
      } catch (e) {
        diagnosticCollection.delete(document.uri);
      }
    }, 300);
  }

  context.subscriptions.push(
    vscode.workspace.onDidOpenTextDocument(doc => {
      scheduleAnalysis(doc);
    }),
    vscode.workspace.onDidChangeTextDocument(e => {
      scheduleAnalysis(e.document);
      scheduleDagRefresh(e.document);
    }),
    vscode.workspace.onDidCloseTextDocument(doc => {
      diagnosticCollection.delete(doc.uri);
    }),
    vscode.window.onDidChangeActiveTextEditor(editor => {
      if (editor && editor.document.languageId === 'python' && dagPanel) {
        dagCurrentFile = editor.document.uri.fsPath;
        dagPanel.title = 'DAG: ' + path.basename(dagCurrentFile, '.py');
        refreshDagPanel(editor.document);
      }
    })
  );

  const pythonPath = await resolvePythonPathForServer();
  execFile(pythonPath, ['-c', 'import metaflow'], (err) => {
    if (err) {
      vscode.window.showErrorMessage(
        `metaflow-dev: Metaflow not found in "${pythonPath}". ` +
        'Set metaflow.pythonPath to the Python interpreter that has Metaflow installed ' +
        '(e.g. /your-project/.venv/bin/python), then reload the window.',
        'Open Settings'
      ).then(selection => {
        if (selection === 'Open Settings') {
          vscode.commands.executeCommand(
            'workbench.action.openSettings', 'metaflow.pythonPath'
          );
        }
      });
      return;
    }
    diagnosticsEnabled = true;
    // Build the env overlay that is passed to the server subprocess.
    // Priority (highest last, so configured values always win):
    //   1. Inherited process.env (ambient shell vars)
    //   2. METAFLOW_HOME + METAFLOW_PROFILE  ← metaflow.metaflowHome / metaflowProfile
    //   3. METAFLOW_DEFAULT_METADATA + SERVICE_URL ← metaflow.serviceUrl
    const cfg     = vscode.workspace.getConfiguration('metaflow');
    const svcUrl  = cfg.get('serviceUrl',    '').trim();
    const mfHome  = cfg.get('metaflowHome',  '').trim();
    const mfProf  = cfg.get('metaflowProfile', '').trim();
    serverExtraEnv = {};
    if (mfHome)  serverExtraEnv['METAFLOW_HOME']    = mfHome;
    if (mfProf)  serverExtraEnv['METAFLOW_PROFILE'] = mfProf;
    if (svcUrl) {
      serverExtraEnv['METAFLOW_DEFAULT_METADATA'] = 'service';
      serverExtraEnv['METAFLOW_SERVICE_URL']       = svcUrl;
    }
    startServer(pythonPath, context);
    vscode.workspace.textDocuments.forEach(scheduleAnalysis);
    // artifactTreeProvider is initialised later in activate() but this callback
    // fires async, so the assignment has already run by the time we get here.
    // The 800 ms delay gives the server process time to write its first ready line.
    setTimeout(() => artifactTreeProvider.refresh(), 800);
  });

  context.subscriptions.push(
    vscode.workspace.onDidOpenTextDocument(doc => {
      if (doc.languageId === 'python') {
        const autoOpen = vscode.workspace.getConfiguration('metaflow').get('dag.autoOpen');
        if (autoOpen) openDagPanel(doc, context);
      }
    })
  );

  // ── Artifact Browser ────────────────────────────────────────────────────
  // Registered unconditionally so the sidebar is available even before
  // Metaflow is confirmed to be installed.  The tree provider surfaces a
  // friendly error node when the server is not yet running.

  const artifactDocProvider  = new ArtifactDocumentProvider();
  const artifactTreeProvider = new ArtifactTreeProvider();

  const artifactTreeView = vscode.window.createTreeView('metaflowArtifactBrowser', {
    treeDataProvider: artifactTreeProvider,
    showCollapseAll:  true,
  });

  context.subscriptions.push(
    vscode.workspace.registerTextDocumentContentProvider(
      'metaflow-artifact', artifactDocProvider
    ),
    artifactDocProvider,
    artifactTreeView,
    artifactTreeProvider,
  );

  context.subscriptions.push(
    // Global tree refresh
    vscode.commands.registerCommand('metaflow.artifactBrowser.refresh', () => {
      artifactTreeProvider.refresh();
    }),

    // Per-flow refresh (context menu on a flow node)
    vscode.commands.registerCommand('metaflow.artifactBrowser.refreshFlow', (node) => {
      if (node && node.kind === 'flow') {
        artifactTreeProvider.refreshFlow(node);
      }
    }),

    // Open artifact value in a virtual read-only editor tab
    vscode.commands.registerCommand('metaflow.artifactBrowser.openArtifact', (node) => {
      if (node && node.kind === 'artifact') {
        openArtifactDocument(node).catch(err =>
          vscode.window.showErrorMessage(
            `Metaflow: could not open artifact — ${err.message}`
          )
        );
      }
    }),

    // Copy the fully-qualified artifact path to the clipboard
    vscode.commands.registerCommand('metaflow.artifactBrowser.copyArtifactPath', (node) => {
      if (node && node.kind === 'artifact') {
        const p = `${node.flowName}/${node.runId}/${node.stepName}/${node.taskId}/${node.artifactName}`;
        vscode.env.clipboard.writeText(p).then(() =>
          vscode.window.showInformationMessage(`Copied: ${p}`)
        );
      }
    }),
  );
  // ── end Artifact Browser ─────────────────────────────────────────────────
}

// ─────────────────────────────────────────────────────────────────────────────
// deactivate
// ─────────────────────────────────────────────────────────────────────────────
function deactivate() {
  if (sharedTerminal) {
    sharedTerminal.dispose();
    sharedTerminal = null;
  }
  if (dagPanel) {
    dagPanel.dispose();
    dagPanel = null;
  }
  diagnosticsEnabled = false;
  if (serverProcess) {
    serverProcess.kill();
    serverProcess = null;
  }
}

module.exports = { activate, deactivate };
