/**
 * run-panel.tsx — Metaflow Run Configuration Panel
 *
 * A React webview that lets users discover flows, configure parameters and
 * compute back-ends, then launch or debug runs — all without leaving VS Code.
 *
 * Messaging protocol (webview ↔ extension host):
 *   OUT  { type: "ready" }
 *   OUT  { type: "discoverFlows" }
 *   OUT  { type: "getParameters",        uri }
 *   OUT  { type: "getBackendDecorators", uri }
 *   OUT  { type: "loadConfig",           uri }
 *   OUT  { type: "saveConfig",           uri, config }
 *   OUT  { type: "runFlow",              uri, className, params, backend, backendOpts }
 *   OUT  { type: "debugFlow",            uri, className, params, backend, backendOpts }
 *   OUT  { type: "getSteps",             uri }
 *   OUT  { type: "debugStep",            uri, className, stepName }
 *   OUT  { type: "openDagView",          uri }
 *   OUT  { type: "openArtifactBrowser" }
 *
 *   IN   { type: "flows",            flows, activeUri? }
 *   IN   { type: "steps",            steps, uri }
 *   IN   { type: "parameters",       parameters, uri }
 *   IN   { type: "backendDecorators",decorators, uri }
 *   IN   { type: "savedConfig",      config, uri }
 *   IN   { type: "runStatus",        status: "running"|"success"|"error", message? }
 */

import React, {
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import "./run-panel.css";

// VS Code API bridge — injected by the webview host at runtime.
declare function acquireVsCodeApi(): {
  postMessage: (msg: unknown) => void;
  getState:    () => unknown;
  setState:    (state: unknown) => void;
};

const vscode = acquireVsCodeApi();

// ── Types ─────────────────────────────────────────────────────────────────────

interface FlowEntry {
  file:       string;
  class_name: string;
  label:      string;
}

interface ParameterDef {
  kind:          "Parameter" | "IncludeFile";
  name:          string;
  artifact_name: string;
  default:       string | number | boolean | null;
  help:          string | null;
  type:          "str" | "int" | "float" | "bool" | null;
}

type Backend = "local" | "batch" | "kubernetes";

interface RunConfig {
  paramValues: Record<string, string>;
  backend:     Backend;
  profile:     string;
  tags:        string;
}

type StatusKind = "idle" | "running" | "success" | "error" | "validating";

interface StatusMsg {
  kind:     StatusKind;
  message?: string;
}

// ── Helpers ───────────────────────────────────────────────────────────────────

function defaultValueStr(p: ParameterDef): string {
  if (p.default === null || p.default === undefined) return "";
  if (p.type === "bool") return p.default ? "true" : "false";
  return String(p.default);
}

function paramTypeLabel(p: ParameterDef): string {
  if (p.type) return p.type;
  if (p.kind === "IncludeFile") return "file";
  return "str";
}

function isJsonDefault(p: ParameterDef): boolean {
  if (typeof p.default !== "string") return false;
  const trimmed = p.default.trim();
  return trimmed.startsWith("{") || trimmed.startsWith("[");
}

// ── ParameterField ────────────────────────────────────────────────────────────

interface ParameterFieldProps {
  param:    ParameterDef;
  value:    string;
  onChange: (name: string, val: string) => void;
}

function ParameterField({ param, value, onChange }: ParameterFieldProps) {
  const { type } = param;
  const defaultStr = param.default !== null && param.default !== undefined
    ? String(param.default) : "";

  // Boolean → checkbox
  if (type === "bool") {
    return (
      <div className="param-row">
        <label className="param-label" title={param.help ?? ""}>
          <span className="param-name">{param.name}</span>
          <span className="param-type">bool</span>
        </label>
        <div className="param-control">
          <input
            type="checkbox"
            className="param-checkbox"
            checked={value === "true"}
            onChange={(e) => onChange(param.name, e.target.checked ? "true" : "false")}
          />
          {defaultStr && (
            <span className="param-default">default: {defaultStr}</span>
          )}
        </div>
        {param.help && <div className="param-help">{param.help}</div>}
      </div>
    );
  }

  // Numeric → number input
  if (type === "int" || type === "float") {
    return (
      <div className="param-row">
        <label className="param-label" title={param.help ?? ""}>
          <span className="param-name">{param.name}</span>
          <span className="param-type">{type}</span>
        </label>
        <div className="param-control">
          <input
            type="number"
            className="param-input param-input-number"
            value={value}
            step={type === "float" ? "any" : "1"}
            placeholder={defaultStr}
            onChange={(e) => onChange(param.name, e.target.value)}
          />
        </div>
        {param.help && <div className="param-help">{param.help}</div>}
      </div>
    );
  }

  // String / file / unknown — JSON-like defaults get a textarea
  const multiline = isJsonDefault(param);

  return (
    <div className="param-row">
      <label className="param-label" title={param.help ?? ""}>
        <span className="param-name">{param.name}</span>
        <span className="param-type">{paramTypeLabel(param)}</span>
      </label>
      <div className="param-control">
        {multiline ? (
          <textarea
            className="param-input param-input-json"
            value={value}
            rows={3}
            placeholder={defaultStr || "{}"}
            onChange={(e) => onChange(param.name, e.target.value)}
          />
        ) : (
          <input
            type="text"
            className="param-input"
            value={value}
            placeholder={defaultStr}
            onChange={(e) => onChange(param.name, e.target.value)}
          />
        )}
      </div>
      {param.help && <div className="param-help">{param.help}</div>}
    </div>
  );
}

// ── App ───────────────────────────────────────────────────────────────────────

export default function App() {
  const [flows,             setFlows]             = useState<FlowEntry[]>([]);
  const [selectedIdx,       setSelectedIdx]       = useState<number>(-1);
  const [parameters,        setParameters]        = useState<ParameterDef[]>([]);
  const [paramValues,       setParamValues]       = useState<Record<string, string>>({});
  const [backendDecorators, setBackendDecorators] = useState<string[]>([]);
  const [backend,           setBackend]           = useState<Backend>("local");
  const [profile,           setProfile]           = useState<string>("");
  const [tags,              setTags]              = useState<string>("");
  const [status,            setStatus]            = useState<StatusMsg>({ kind: "idle" });
  const [loading,           setLoading]           = useState<boolean>(true);
  const [configDirty,       setConfigDirty]       = useState<boolean>(false);
  const [dagSteps,          setDagSteps]          = useState<{ name: string; decorators: string[] }[]>([]);
  const [selectedStep,      setSelectedStep]      = useState<string>('');

  // Stable URI ref so async callbacks can guard against stale state.
  const selectedUriRef = useRef<string | null>(null);

  const selectedFlow =
    selectedIdx >= 0 && selectedIdx < flows.length ? flows[selectedIdx] : null;

  // ── Message bus ─────────────────────────────────────────────────────────────
  useEffect(() => {
    function onMessage(event: MessageEvent) {
      const msg = event.data as Record<string, unknown>;
      switch (msg.type) {

        case "flows": {
          const incoming = (msg.flows as FlowEntry[]) ?? [];
          setFlows(incoming);
          setLoading(false);

          // Prefer the file that was active when the panel was opened.
          const activeUri = msg.activeUri as string | null;
          const activeIdx = activeUri
            ? incoming.findIndex((f) => f.file === activeUri)
            : -1;
          const initIdx = activeIdx >= 0 ? activeIdx : (incoming.length > 0 ? 0 : -1);

          setSelectedIdx(initIdx);
          if (initIdx >= 0) {
            const uri = incoming[initIdx].file;
            selectedUriRef.current = uri;
            vscode.postMessage({ type: "getParameters",        uri });
            vscode.postMessage({ type: "getBackendDecorators", uri });
            vscode.postMessage({ type: "loadConfig",           uri });
            vscode.postMessage({ type: "getSteps",             uri });
          } else {
            setParameters([]);
            setParamValues({});
          }
          break;
        }

        case "parameters": {
          if ((msg.uri as string) !== selectedUriRef.current) break;
          const incoming = (msg.parameters as ParameterDef[]) ?? [];
          setParameters(incoming);
          // Seed default values, but keep any value the user already typed.
          setParamValues((prev) => {
            const next: Record<string, string> = {};
            for (const p of incoming) {
              next[p.name] = p.name in prev ? prev[p.name] : defaultValueStr(p);
            }
            return next;
          });
          break;
        }

        case "backendDecorators": {
          if ((msg.uri as string) !== selectedUriRef.current) break;
          setBackendDecorators((msg.decorators as string[]) ?? []);
          break;
        }

        case "savedConfig": {
          if ((msg.uri as string) !== selectedUriRef.current) break;
          if (!msg.config) break;
          const cfg = msg.config as RunConfig;
          if (cfg.paramValues) setParamValues(cfg.paramValues);
          if (cfg.backend)     setBackend(cfg.backend);
          if (cfg.profile !== undefined) setProfile(cfg.profile);
          if (cfg.tags    !== undefined) setTags(cfg.tags);
          setConfigDirty(false);
          break;
        }

        case "steps": {
          if ((msg.uri as string) !== selectedUriRef.current) break;
          const incoming = (msg.steps as { name: string; decorators: string[] }[]) ?? [];
          setDagSteps(incoming);
          setSelectedStep(incoming[0]?.name ?? '');
          break;
        }

        case "runStatus": {
          setStatus({
            kind:    msg.status as StatusKind,
            message: msg.message as string | undefined,
          });
          break;
        }
      }
    }

    window.addEventListener("message", onMessage);
    // Signal readiness — extension responds with the initial flow list.
    vscode.postMessage({ type: "ready" });
    return () => window.removeEventListener("message", onMessage);
  }, []);

  // ── Flow selection ───────────────────────────────────────────────────────────
  function handleFlowChange(e: React.ChangeEvent<HTMLSelectElement>) {
    const idx = Number(e.target.value);
    setSelectedIdx(idx);
    setParameters([]);
    setParamValues({});
    setBackendDecorators([]);
    setBackend("local");
    setProfile("");
    setTags("");
    setConfigDirty(false);
    setDagSteps([]);
    setSelectedStep('');
    if (idx >= 0 && idx < flows.length) {
      const uri = flows[idx].file;
      selectedUriRef.current = uri;
      vscode.postMessage({ type: "getParameters",        uri });
      vscode.postMessage({ type: "getBackendDecorators", uri });
      vscode.postMessage({ type: "loadConfig",           uri });
      vscode.postMessage({ type: "getSteps",             uri });
    }
  }

  // ── Param changes ────────────────────────────────────────────────────────────
  const handleParamChange = useCallback((name: string, val: string) => {
    setParamValues((prev) => ({ ...prev, [name]: val }));
    setConfigDirty(true);
  }, []);

  // ── Toolbar actions ──────────────────────────────────────────────────────────
  function handleReload() {
    setLoading(true);
    setFlows([]);
    setSelectedIdx(-1);
    setParameters([]);
    setParamValues({});
    vscode.postMessage({ type: "discoverFlows" });
  }

  function handleSave() {
    if (!selectedFlow) return;
    const config: RunConfig = { paramValues, backend, profile, tags };
    vscode.postMessage({ type: "saveConfig", uri: selectedFlow.file, config });
    setConfigDirty(false);
    setStatus({ kind: "success", message: "Configuration saved." });
    setTimeout(() => setStatus({ kind: "idle" }), 2000);
  }

  function handleViewDag() {
    if (!selectedFlow) return;
    vscode.postMessage({ type: "openDagView", uri: selectedFlow.file });
  }

  function handleOpenArtifacts() {
    vscode.postMessage({ type: "openArtifactBrowser" });
  }

  // ── Build params payload sent to extension host ───────────────────────────────
  function buildParamsPayload() {
    return parameters.map((p) => ({
      name:  p.name,
      value: paramValues[p.name] ?? "",
      type:  p.type,
    }));
  }

  // ── Launch ───────────────────────────────────────────────────────────────────
  function handleRun() {
    if (!selectedFlow) return;
    setStatus({ kind: "running", message: "Launching flow…" });
    vscode.postMessage({
      type:        "runFlow",
      uri:         selectedFlow.file,
      className:   selectedFlow.class_name,
      params:      buildParamsPayload(),
      backend,
      backendOpts: { profile, tags },
    });
  }

  function handleDebug() {
    if (!selectedFlow) return;
    setStatus({ kind: "running", message: "Starting debug session…" });
    vscode.postMessage({
      type:        "debugFlow",
      uri:         selectedFlow.file,
      className:   selectedFlow.class_name,
      params:      buildParamsPayload(),
      backend,
      backendOpts: { profile, tags },
    });
  }

  // ── Render ───────────────────────────────────────────────────────────────────
  const batchAvailable = backendDecorators.includes("batch");
  const k8sAvailable   = backendDecorators.includes("kubernetes");
  const isRunning      = status.kind === "running";

  return (
    <div className="run-panel">

      {/* ── Header / flow selector ─────────────────────────────────────────── */}
      <div className="run-section run-header">
        <div className="run-header-top">
          <h2 className="run-title">
            <span className="run-title-icon">▶</span>
            Metaflow Run Configuration
          </h2>
        </div>

        <div className="flow-selector-row">
          <label className="flow-selector-label">Flow</label>
          <select
            className="flow-select"
            value={selectedIdx}
            onChange={handleFlowChange}
            disabled={loading}
          >
            {loading && <option value={-1}>Discovering flows…</option>}
            {!loading && flows.length === 0 && (
              <option value={-1}>No flows found in workspace</option>
            )}
            {flows.map((f, i) => (
              <option key={`${f.file}::${f.class_name}`} value={i}>
                {f.label}
              </option>
            ))}
          </select>

          <div className="flow-actions">
            <button
              className="btn btn-icon"
              title="Reload flow list"
              onClick={handleReload}
              disabled={loading}
            >
              ↻ Reload
            </button>
            <button
              className="btn btn-icon"
              title={configDirty ? "Save configuration (unsaved changes)" : "Save configuration"}
              onClick={handleSave}
              disabled={!selectedFlow}
            >
              {configDirty ? "● Save" : "Save"}
            </button>
            <button
              className="btn btn-icon"
              title="Open DAG viewer for this flow"
              onClick={handleViewDag}
              disabled={!selectedFlow}
            >
              ⬡ DAG
            </button>
            <button
              className="btn btn-icon"
              title="Open Artifact Browser"
              onClick={handleOpenArtifacts}
            >
              ◈ Artifacts
            </button>
          </div>
        </div>
      </div>

      {/* ── Parameters ────────────────────────────────────────────────────── */}
      <div className="run-section">
        <div className="section-header">
          <span className="section-title">Parameters</span>
          {parameters.length > 0 && (
            <span className="section-badge">{parameters.length}</span>
          )}
        </div>

        {!selectedFlow ? (
          <div className="empty-state">Select a flow to configure parameters.</div>
        ) : parameters.length === 0 ? (
          <div className="empty-state">No parameters defined for this flow.</div>
        ) : (
          <div className="params-list">
            {parameters.map((p) => (
              <ParameterField
                key={p.name}
                param={p}
                value={paramValues[p.name] ?? defaultValueStr(p)}
                onChange={handleParamChange}
              />
            ))}
          </div>
        )}
      </div>

      {/* ── Backend selector ──────────────────────────────────────────────── */}
      <div className="run-section">
        <div className="section-header">
          <span className="section-title">Backend</span>
        </div>

        <div className="backend-options">
          {/* Local */}
          <label className={`backend-option${backend === "local" ? " selected" : ""}`}>
            <input
              type="radio"
              name="backend"
              value="local"
              checked={backend === "local"}
              onChange={() => { setBackend("local"); setConfigDirty(true); }}
            />
            <span className="backend-label">
              <span className="backend-name">Local</span>
              <span className="backend-desc">Run on this machine</span>
            </span>
          </label>

          {/* AWS Batch */}
          <label
            className={`backend-option${backend === "batch" ? " selected" : ""}${!batchAvailable ? " gated" : ""}`}
            title={!batchAvailable ? "Add @batch to at least one step to enable this option" : ""}
          >
            <input
              type="radio"
              name="backend"
              value="batch"
              checked={backend === "batch"}
              disabled={!batchAvailable}
              onChange={() => { setBackend("batch"); setConfigDirty(true); }}
            />
            <span className="backend-label">
              <span className="backend-name">
                AWS Batch
                {!batchAvailable && (
                  <span className="backend-gate-hint"> (no @batch decorator)</span>
                )}
              </span>
              <span className="backend-desc">
                Runs remote steps with <code>@batch</code> decorator
              </span>
            </span>
          </label>

          {/* Kubernetes */}
          <label
            className={`backend-option${backend === "kubernetes" ? " selected" : ""}${!k8sAvailable ? " gated" : ""}`}
            title={!k8sAvailable ? "Add @kubernetes to at least one step to enable this option" : ""}
          >
            <input
              type="radio"
              name="backend"
              value="kubernetes"
              checked={backend === "kubernetes"}
              disabled={!k8sAvailable}
              onChange={() => { setBackend("kubernetes"); setConfigDirty(true); }}
            />
            <span className="backend-label">
              <span className="backend-name">
                Kubernetes
                {!k8sAvailable && (
                  <span className="backend-gate-hint"> (no @kubernetes decorator)</span>
                )}
              </span>
              <span className="backend-desc">
                Runs remote steps with <code>@kubernetes</code> decorator
              </span>
            </span>
          </label>
        </div>

        {/* Profile & Tags */}
        <div className="backend-opts-row">
          <div className="backend-opt-field">
            <label className="opt-label">Profile</label>
            <input
              type="text"
              className="opt-input"
              placeholder="default"
              value={profile}
              onChange={(e) => { setProfile(e.target.value); setConfigDirty(true); }}
            />
          </div>
          <div className="backend-opt-field">
            <label className="opt-label">Tags</label>
            <input
              type="text"
              className="opt-input"
              placeholder="tag1, tag2"
              value={tags}
              onChange={(e) => { setTags(e.target.value); setConfigDirty(true); }}
            />
          </div>
        </div>
      </div>

      {/* ── Action buttons ─────────────────────────────────────────────────── */}
      <div className="run-actions">
        <button
          className="btn btn-primary run-btn"
          onClick={handleRun}
          disabled={!selectedFlow || isRunning}
        >
          {isRunning ? "⏳ Running…" : "▶ Run Flow"}
        </button>
        <button
          className="btn btn-secondary debug-btn"
          onClick={handleDebug}
          disabled={!selectedFlow || isRunning}
        >
          🐛 Run w/ Debugger
        </button>
        {dagSteps.length > 0 && (
          <div className="step-debug-row">
            <select
              className="step-select"
              value={selectedStep}
              onChange={e => setSelectedStep(e.target.value)}
            >
              {dagSteps.map(s => (
                <option key={s.name} value={s.name}>
                  {s.name}{s.decorators.length > 0 ? ` (${s.decorators.map(d => `@${d}`).join(' ')})` : ''}
                </option>
              ))}
            </select>
            <button
              className="btn btn-secondary debug-btn"
              disabled={!selectedStep || status.kind === 'running'}
              onClick={() => {
                setStatus({ kind: 'running', message: `Starting debug for step "${selectedStep}"…` });
                vscode.postMessage({
                  type:      'debugStep',
                  uri:       selectedFlow!.file,
                  className: selectedFlow!.class_name,
                  stepName:  selectedStep,
                });
              }}
            >
              🐛 Debug Step
            </button>
          </div>
        )}
      </div>

      {/* ── Status bar ────────────────────────────────────────────────────── */}
      {status.kind !== "idle" && (
        <div className={`status-bar status-${status.kind}`}>
          {status.kind === "running"    && <span className="status-spinner">⏳</span>}
          {status.kind === "success"    && <span>✓</span>}
          {status.kind === "error"      && <span>✗</span>}
          {status.kind === "validating" && <span>⚠</span>}
          {" "}
          {status.message ?? status.kind}
          {status.kind !== "running" && (
            <button
              className="status-dismiss"
              onClick={() => setStatus({ kind: "idle" })}
            >
              ×
            </button>
          )}
        </div>
      )}

    </div>
  );
}
