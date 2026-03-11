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
  serverProcess = spawn(pythonPath, [serverScript], {
    stdio: ['pipe', 'pipe', 'pipe']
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

function sendServerRequest(method, params) {
  if (!serverProcess) return Promise.reject(new Error('Server not running'));
  return new Promise((resolve, reject) => {
    const id    = `req-${++requestCounter}`;
    const timer = setTimeout(() => {
      pendingRequests.delete(id);
      reject(new Error('Request timeout'));
    }, 5000);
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
        'metaflow-dev: Could not find a Python environment with Metaflow installed. ' +
        'Diagnostics are disabled. Set metaflow.pythonPath in settings.'
      );
      return;
    }
    diagnosticsEnabled = true;
    startServer(pythonPath, context);
    vscode.workspace.textDocuments.forEach(scheduleAnalysis);
  });

  context.subscriptions.push(
    vscode.workspace.onDidOpenTextDocument(doc => {
      if (doc.languageId === 'python') {
        const autoOpen = vscode.workspace.getConfiguration('metaflow').get('dag.autoOpen');
        if (autoOpen) openDagPanel(doc, context);
      }
    })
  );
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
