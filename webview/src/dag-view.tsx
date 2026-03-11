/**
 * dag-view.tsx — Metaflow DAG Webview Application
 *
 * Features:
 *  • ELK layered layout for initial DAG positioning
 *  • D3 drag: nodes are freely movable; edges re-route live as you drag
 *  • Live run animation: animated green trails on active edges, pulsing
 *    glow on running nodes, smooth colour transitions on status change
 *  • Step detail panel, zoom controls, parameter bar, legend
 */

import React, {
  useEffect,
  useRef,
  useState,
  useCallback,
  useMemo,
} from "react";
import * as d3 from "d3";
import ELK from "elkjs/lib/elk.bundled.js";

// ─────────────────────────────────────────────────────────────────────────────
// Types
// ─────────────────────────────────────────────────────────────────────────────

interface DagStep {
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

interface DagEdge {
  from: string;
  to: string;
  type: "linear" | "branch" | "foreach";
  foreach_var?: string;
}

interface DagParameter {
  kind: string;
  name: string;
  artifact_name: string;
  default?: unknown;
  help?: string;
}

interface DagDescriptor {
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

// ─────────────────────────────────────────────────────────────────────────────
// VS Code API bridge
// ─────────────────────────────────────────────────────────────────────────────

declare function acquireVsCodeApi(): {
  postMessage(msg: unknown): void;
  getState(): unknown;
  setState(state: unknown): void;
};
const vscode = acquireVsCodeApi();

// ─────────────────────────────────────────────────────────────────────────────
// ELK Layout Engine
// ─────────────────────────────────────────────────────────────────────────────

const elk = new ELK();

const NODE_W = 164;
const NODE_H = 60;
const PAD = 48;

interface NodePos {
  id: string;
  x: number;
  y: number;
  width: number;
  height: number;
}

async function runElkLayout(
  steps: DagStep[],
  edges: DagEdge[]
): Promise<{ nodes: NodePos[]; width: number; height: number }> {
  const graph = {
    id: "root",
    layoutOptions: {
      "elk.algorithm": "layered",
      "elk.direction": "DOWN",
      "elk.layered.spacing.nodeNodeBetweenLayers": "72",
      "elk.spacing.nodeNode": "48",
      "elk.layered.nodePlacement.strategy": "BRANDES_KOEPF",
      "elk.edgeRouting": "ORTHOGONAL",
    },
    children: steps.map((s) => ({ id: s.name, width: NODE_W, height: NODE_H })),
    edges: edges.map((e, i) => ({ id: `e${i}`, sources: [e.from], targets: [e.to] })),
  };
  const result = await elk.layout(graph);
  return {
    nodes: (result.children ?? []).map((c) => ({
      id: c.id,
      x: (c.x ?? 0) + PAD,
      y: (c.y ?? 0) + PAD,
      width: c.width ?? NODE_W,
      height: c.height ?? NODE_H,
    })),
    width: (result.width ?? 600) + PAD * 2,
    height: (result.height ?? 400) + PAD * 2,
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Helpers
// ─────────────────────────────────────────────────────────────────────────────

function stepStatusClass(step: DagStep): string {
  const s = step.run_status;
  if (!s) return "idle";
  if (s.successful) return "success";
  if (s.finished && s.successful === false) return "failed";
  // A step is "running" if it hasn't finished yet (task_id may still be null
  // for steps that just started before Metaflow assigns the task).
  if (!s.finished) return "running";
  return "idle";
}

function edgeColor(type: string): string {
  if (type === "branch") return "var(--mf-warning)";
  if (type === "foreach") return "var(--mf-info)";
  return "var(--mf-edge)";
}

/** Straight-line path between two node centres, clipped to their borders. */
function straightPath(
  from: NodePos,
  to: NodePos
): { d: string; midX: number; midY: number } {
  const x1 = from.x + from.width / 2;
  const y1 = from.y + from.height;
  const x2 = to.x + to.width / 2;
  const y2 = to.y;
  // cubic bezier so it curves slightly like a bump
  const cy = (y1 + y2) / 2;
  const d = `M${x1},${y1} C${x1},${cy} ${x2},${cy} ${x2},${y2}`;
  return { d, midX: (x1 + x2) / 2, midY: (y1 + y2) / 2 };
}

// ─────────────────────────────────────────────────────────────────────────────
// DagRenderer  — pure D3 component with drag + live-run animation
// ─────────────────────────────────────────────────────────────────────────────

interface DagRendererProps {
  dag: DagDescriptor;
  onStepClick: (step: DagStep) => void;
  selectedStep: string | null;
}

function DagRenderer({ dag, onStepClick, selectedStep }: DagRendererProps) {
  const svgRef = useRef<SVGSVGElement>(null);
  // Mutable node positions — updated by drag without triggering React re-renders
  const posRef = useRef<Map<string, NodePos>>(new Map());
  const [ready, setReady] = useState(false);
  const [svgSize, setSvgSize] = useState({ w: 600, h: 400 });

  // Keyed by step name so we can look up positions during drag
  const stepMap = useMemo(
    () => new Map(dag.steps.map((s) => [s.name, s])),
    [dag.steps]
  );

  // ── Initial ELK layout ──────────────────────────────────────────────────
  useEffect(() => {
    setReady(false);
    runElkLayout(dag.steps, dag.edges).then(({ nodes, width, height }) => {
      posRef.current = new Map(nodes.map((n) => [n.id, { ...n }]));
      setSvgSize({ w: width, h: height });
      setReady(true);
    });
  }, [dag.steps, dag.edges]);

  // ── D3 rendering + drag + animation ────────────────────────────────────
  useEffect(() => {
    if (!ready || !svgRef.current) return;

    const svg = d3.select(svgRef.current);
    svg.attr("width", svgSize.w).attr("height", svgSize.h);

    // ── Defs ──────────────────────────────────────────────────────────────
    let defs = svg.select<SVGDefsElement>("defs");
    if (defs.empty()) defs = svg.append("defs");

    // Arrow markers
    const arrowTypes = [
      { id: "arr-linear",  col: "var(--mf-edge)" },
      { id: "arr-branch",  col: "var(--mf-warning)" },
      { id: "arr-foreach", col: "var(--mf-info)" },
      { id: "arr-running", col: "var(--mf-success)" },
    ];
    arrowTypes.forEach(({ id, col }) => {
      if (!defs.select(`#${id}`).empty()) return;
      defs.append("marker")
        .attr("id", id)
        .attr("viewBox", "0 -5 10 10")
        .attr("refX", 9).attr("refY", 0)
        .attr("markerWidth", 6).attr("markerHeight", 6)
        .attr("orient", "auto")
        .append("path").attr("d", "M0,-5L10,0L0,5").attr("fill", col);
    });

    // Drop-shadow filter
    if (defs.select("#nshadow").empty()) {
      const f = defs.append("filter").attr("id", "nshadow")
        .attr("x", "-30%").attr("y", "-30%").attr("width", "160%").attr("height", "160%");
      f.append("feDropShadow")
        .attr("dx", 0).attr("dy", 3).attr("stdDeviation", 4).attr("flood-opacity", 0.18);
    }

    // Glow filter for running nodes
    if (defs.select("#glow").empty()) {
      const g = defs.append("filter").attr("id", "glow")
        .attr("x", "-40%").attr("y", "-40%").attr("width", "180%").attr("height", "180%");
      g.append("feGaussianBlur").attr("stdDeviation", 5).attr("result", "blur");
      const merge = g.append("feMerge");
      merge.append("feMergeNode").attr("in", "blur");
      merge.append("feMergeNode").attr("in", "SourceGraphic");
    }

    // ── Layers ────────────────────────────────────────────────────────────
    let edgeLayer  = svg.select<SVGGElement>(".edge-layer");
    let trailLayer = svg.select<SVGGElement>(".trail-layer");
    let nodeLayer  = svg.select<SVGGElement>(".node-layer");
    if (edgeLayer.empty())  edgeLayer  = svg.append("g").attr("class", "edge-layer");
    if (trailLayer.empty()) trailLayer = svg.append("g").attr("class", "trail-layer");
    if (nodeLayer.empty())  nodeLayer  = svg.append("g").attr("class", "node-layer");

    // Helper: recompute all edge paths from current posRef
    function recomputeEdgePaths() {
      edgeLayer.selectAll<SVGGElement, DagEdge>(".edge").each(function(e) {
        const fromPos = posRef.current.get(e.from);
        const toPos   = posRef.current.get(e.to);
        if (!fromPos || !toPos) return;
        const { d, midX, midY } = straightPath(fromPos, toPos);
        d3.select(this).select(".edge-path").attr("d", d);
        d3.select(this).select(".edge-hit").attr("d", d);
        d3.select(this).select(".edge-label")
          .attr("x", midX).attr("y", midY - 6);
        // also update the trail overlay
        trailLayer.select(`.trail-${e.from}-${e.to}`).attr("d", d);
      });
    }

    // ── Edges ─────────────────────────────────────────────────────────────
    const edgeSel = edgeLayer.selectAll<SVGGElement, DagEdge>(".edge")
      .data(dag.edges, (e) => `${e.from}--${e.to}`);

    edgeSel.exit().remove();

    const edgeEnter = edgeSel.enter().append("g").attr("class", "edge");
    // Wide invisible hit target so hover/label works on thin lines
    edgeEnter.append("path").attr("class", "edge-hit")
      .attr("fill", "none").attr("stroke", "transparent").attr("stroke-width", 12);
    edgeEnter.append("path").attr("class", "edge-path")
      .attr("fill", "none").attr("stroke-width", 2);
    edgeEnter.append("text").attr("class", "edge-label")
      .attr("text-anchor", "middle").attr("font-size", "10px")
      .attr("fill", "var(--vscode-descriptionForeground)");

    const edgeMerge = edgeEnter.merge(edgeSel);
    edgeMerge.select(".edge-path")
      .attr("stroke", (e) => edgeColor(e.type))
      .attr("stroke-dasharray", (e) => e.type === "foreach" ? "6,3" : null)
      .attr("marker-end", (e) => `url(#arr-${e.type})`);
    edgeMerge.select(".edge-label").text((e) => {
      if (e.type === "foreach") return `↺ ${e.foreach_var ?? "foreach"}`;
      if (e.type === "branch") return "branch";
      return "";
    });

    // ── Animated trail overlays (one per edge, always present) ───────────
    const trailSel = trailLayer.selectAll<SVGPathElement, DagEdge>(".trail")
      .data(dag.edges, (e) => `${e.from}--${e.to}`);
    trailSel.exit().remove();
    trailSel.enter().append("path")
      .attr("class", (e) => `trail trail-${e.from}-${e.to}`)
      .attr("fill", "none")
      .attr("stroke", "var(--mf-success)")
      .attr("stroke-width", 3)
      .attr("stroke-linecap", "round")
      .attr("opacity", 0);      // hidden by default; activated by run status

    // initial path draw
    recomputeEdgePaths();

    // ── Nodes ─────────────────────────────────────────────────────────────
    const nodeSel = nodeLayer.selectAll<SVGGElement, DagStep>(".step-node")
      .data(dag.steps, (s) => s.name);

    nodeSel.exit().transition().duration(180).attr("opacity", 0).remove();

    const nodeEnter = nodeSel.enter().append("g")
      .attr("class", "step-node")
      .attr("cursor", "grab")
      .attr("opacity", 0)
      .attr("transform", (s) => {
        const p = posRef.current.get(s.name);
        return p ? `translate(${p.x},${p.y})` : "translate(0,0)";
      })
      .on("click", (event, s) => {
        if ((event as MouseEvent).defaultPrevented) return; // was a drag
        onStepClick(s);
      });

    nodeEnter.append("rect").attr("class", "node-glow")
      .attr("rx", 12).attr("ry", 12)
      .attr("x", -6).attr("y", -6)
      .attr("width", NODE_W + 12).attr("height", NODE_H + 12)
      .attr("fill", "none").attr("stroke-width", 0);

    nodeEnter.append("rect").attr("class", "node-bg")
      .attr("rx", 8).attr("ry", 8)
      .attr("width", NODE_W).attr("height", NODE_H)
      .attr("stroke-width", 2);

    // Status ring (thin arc inside top-left corner)
    nodeEnter.append("circle").attr("class", "status-ring")
      .attr("cx", 12).attr("cy", 12).attr("r", 5)
      .attr("fill", "var(--mf-badge-bg)").attr("stroke", "none");

    nodeEnter.append("text").attr("class", "node-name")
      .attr("dominant-baseline", "middle")
      .attr("text-anchor", "middle")
      .attr("font-weight", "600")
      .attr("font-size", "13px")
      .attr("x", NODE_W / 2).attr("y", NODE_H / 2 - 6);

    nodeEnter.append("g").attr("class", "badge-row")
      .attr("transform", `translate(4,${NODE_H - 18})`);

    // Merge
    const nodeMerge = nodeEnter.merge(nodeSel);

    // Animate-in on first render
    nodeMerge.transition().duration(320).delay((_, i) => i * 25)
      .attr("opacity", 1);

    // Apply status-based colours
    function applyNodeStyles() {
      nodeMerge.each(function(s) {
        const g     = d3.select(this);
        const sc    = stepStatusClass(s);
        const isSel = selectedStep === s.name;

        g.select(".node-bg")
          .attr("fill",   `var(--mf-node-fill-${sc})`)
          .attr("stroke", isSel ? "var(--mf-accent-bright)" : `var(--mf-node-stroke-${sc})`);

        g.select(".status-ring")
          .attr("fill",   `var(--mf-status-${sc})`)
          .attr("r",       sc === "running" ? 6 : 5);

        g.select(".node-name")
          .attr("fill", `var(--mf-node-text-${sc})`)
          .text(() => {
            const icon = sc === "success"  ? "✓ "
                       : sc === "failed"   ? "✗ "
                       : sc === "running"  ? "⟳ "
                       : "";
            return icon + s.name;
          });

        // Glow ring for running nodes
        g.select(".node-glow")
          .attr("stroke",       sc === "running" ? "var(--mf-success)" : "none")
          .attr("stroke-width", sc === "running" ? 3 : 0)
          .attr("filter",       sc === "running" ? "url(#glow)" : "none");

        // Decorator badges
        const badgeRow = g.select(".badge-row");
        badgeRow.selectAll("*").remove();
        s.decorators.slice(0, 3).forEach((dec, i) => {
          const b = badgeRow.append("g").attr("transform", `translate(${i * 46},0)`);
          b.append("rect").attr("width", 42).attr("height", 13)
            .attr("rx", 6).attr("fill", "var(--mf-badge-bg)");
          b.append("text").attr("x", 21).attr("y", 10)
            .attr("text-anchor", "middle").attr("font-size", "8px")
            .attr("fill", "var(--mf-badge-text)").text(`@${dec}`);
        });
      });
    }

    applyNodeStyles();

    // ── Drag behaviour ───────────────────────────────────────────────────
    const drag = d3.drag<SVGGElement, DagStep>()
      .on("start", function() {
        d3.select(this).attr("cursor", "grabbing").raise();
      })
      .on("drag", function(event, s) {
        const pos = posRef.current.get(s.name);
        if (!pos) return;
        pos.x += event.dx;
        pos.y += event.dy;
        d3.select(this).attr("transform", `translate(${pos.x},${pos.y})`);
        recomputeEdgePaths();
        // Expand SVG if node dragged outside current bounds
        const newW = Math.max(svgSize.w, pos.x + pos.width + PAD);
        const newH = Math.max(svgSize.h, pos.y + pos.height + PAD);
        if (newW !== svgSize.w || newH !== svgSize.h) {
          svg.attr("width", newW).attr("height", newH);
        }
      })
      .on("end", function() {
        d3.select(this).attr("cursor", "grab");
        (event as Event).preventDefault(); // block click after drag
      });

    nodeMerge.call(drag as any);

    // ── Animated trails on "running" edges ───────────────────────────────
    // An edge is "active" when its source step is currently running.
    function activateTrails() {
      dag.edges.forEach((e) => {
        const fromStep = stepMap.get(e.from);
        const isActive = fromStep && stepStatusClass(fromStep) === "running";
        const trail = trailLayer.select<SVGPathElement>(`.trail-${e.from}-${e.to}`);
        if (trail.empty()) return;

        if (isActive) {
          const pathEl = trail.node()!;
          const len = pathEl.getTotalLength ? pathEl.getTotalLength() : 100;
          trail
            .attr("opacity", 1)
            .attr("stroke-dasharray", `${len * 0.18} ${len}`)
            .attr("stroke-dashoffset", len)
            .attr("marker-end", "url(#arr-running)");

          // Repeat the dash animation indefinitely
          function animateTrail() {
            trail
              .attr("stroke-dashoffset", len)
              .transition()
              .duration(900)
              .ease(d3.easeLinear)
              .attr("stroke-dashoffset", -len * 0.18)
              .on("end", () => {
                if (!trail.empty() && trail.attr("opacity") === "1") animateTrail();
              });
          }
          animateTrail();
        } else {
          trail.interrupt().attr("opacity", 0);
        }
      });
    }

    activateTrails();

    // Pulsing glow for running nodes
    nodeMerge.each(function(s) {
      const g  = d3.select(this);
      const sc = stepStatusClass(s);
      if (sc !== "running") { g.select(".status-ring").interrupt(); return; }

      function pulse() {
        g.select(".status-ring")
          .transition().duration(700).attr("r", 8).attr("opacity", 0.4)
          .transition().duration(700).attr("r", 5).attr("opacity", 1)
          .on("end", () => { if (stepStatusClass(s) === "running") pulse(); });
      }
      pulse();
    });

  }, [ready, svgSize, dag, selectedStep, stepMap, onStepClick]);

  if (!ready) return <div className="loading">Computing layout…</div>;

  return (
    <svg ref={svgRef} className="dag-svg" />
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// Step Detail Panel
// ─────────────────────────────────────────────────────────────────────────────

function StepDetail({
  step,
  onNavigate,
  onDebug,
  onClose,
}: {
  step: DagStep;
  onNavigate: (step: DagStep) => void;
  onDebug: (step: DagStep) => void;
  onClose: () => void;
}) {
  const status = step.run_status;
  const sc = stepStatusClass(step);
  return (
    <div className="step-detail">
      <div className="step-detail-header">
        <span className="step-detail-name">{step.name}</span>
        <button className="icon-btn" onClick={onClose} title="Close">✕</button>
      </div>
      {step.docstring && <p className="step-docstring">{step.docstring}</p>}
      <div className="step-meta-row">
        <span className="meta-label">Line</span>
        <span className="meta-value">{step.line}–{step.line_end}</span>
      </div>
      {step.decorators.length > 0 && (
        <div className="step-meta-row">
          <span className="meta-label">Decorators</span>
          <span className="meta-value">{step.decorators.map((d) => `@${d}`).join(", ")}</span>
        </div>
      )}
      {status && (
        <div className="step-meta-row">
          <span className="meta-label">Status</span>
          <span className={`meta-value status-${sc}`}>
            {sc === "success"  ? "✓ Succeeded"
           : sc === "failed"   ? "✗ Failed"
           : sc === "running"  ? "⟳ Running"
           : "— Pending"}
            {status.finished_at &&
              ` · ${new Date(status.finished_at).toLocaleTimeString()}`}
          </span>
        </div>
      )}
      <div className="step-actions">
        <button className="action-btn primary" onClick={() => onNavigate(step)}>
          ↗ Go to Definition
        </button>
        <button className="action-btn" onClick={() => onDebug(step)}>
          🐛 Debug Step
        </button>
      </div>
    </div>
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// Main App
// ─────────────────────────────────────────────────────────────────────────────

export default function App() {
  const [dag,           setDag          ] = useState<DagDescriptor | null>(null);
  const [loading,       setLoading      ] = useState(true);
  const [error,         setError        ] = useState<string | null>(null);
  const [selectedStep,  setSelectedStep ] = useState<DagStep | null>(null);
  const [zoom,          setZoom         ] = useState(1);

  useEffect(() => {
    vscode.postMessage({ type: "ready" });
    const handler = (event: MessageEvent) => {
      const msg = event.data;
      if (msg.type === "dag") {
        setDag(msg.payload);
        setLoading(false);
        setError(null);
        // keep selected step in sync if it still exists
        setSelectedStep((prev) =>
          prev
            ? (msg.payload as DagDescriptor).steps.find((s) => s.name === prev.name) ?? null
            : null
        );
      } else if (msg.type === "loading") {
        setLoading(true);
      } else if (msg.type === "error") {
        setError(msg.message);
        setLoading(false);
      }
    };
    window.addEventListener("message", handler);
    return () => window.removeEventListener("message", handler);
  }, []);

  const handleStepClick = useCallback((step: DagStep) => {
    setSelectedStep((prev) => (prev?.name === step.name ? null : step));
  }, []);

  const handleNavigate = useCallback((step: DagStep) => {
    vscode.postMessage({ type: "navigateToStep", step: step.name, line: step.line });
  }, []);

  const handleDebug = useCallback((step: DagStep) => {
    vscode.postMessage({ type: "debugStep", step: step.name, line: step.line });
  }, []);

  if (loading) {
    return (
      <div className="app-shell">
        <div className="loading-state">
          <div className="spinner" />
          <span>Parsing flow…</span>
        </div>
      </div>
    );
  }

  if (error) {
    return (
      <div className="app-shell">
        <div className="error-state">
          <div className="error-icon">⚠</div>
          <h3>Could not parse flow</h3>
          <pre className="error-message">{error}</pre>
        </div>
      </div>
    );
  }

  if (!dag) return null;

  const isRunActive = dag.steps.some((s) => stepStatusClass(s) === "running");

  return (
    <div className="app-shell">
      {/* ── Toolbar ───────────────────────────────────────────────────────── */}
      <div className="toolbar">
        <div className="toolbar-left">
          <span className="flow-name">{dag.flow_name}</span>
          {dag.latest_run && (
            <span
              className={`run-badge ${
                dag.latest_run.successful
                  ? "success"
                  : dag.latest_run.finished
                  ? "failed"
                  : "running"
              }`}
            >
              Run #{dag.latest_run.run_id}
              {dag.latest_run.successful
                ? " ✓"
                : dag.latest_run.finished
                ? " ✗"
                : " ⟳"}
            </span>
          )}
          {isRunActive && (
            <span className="live-badge">
              <span className="live-dot" />
              LIVE
            </span>
          )}
        </div>
        <div className="toolbar-right">
          <span className="step-count">
            {dag.steps.length} steps · {dag.edges.length} transitions
          </span>
          <div className="zoom-controls">
            <button onClick={() => setZoom((z) => Math.max(0.3, z - 0.1))}>−</button>
            <span>{Math.round(zoom * 100)}%</span>
            <button onClick={() => setZoom((z) => Math.min(2.5, z + 0.1))}>+</button>
            <button onClick={() => setZoom(1)}>⊡</button>
          </div>
        </div>
      </div>

      {/* ── Parameters bar ────────────────────────────────────────────────── */}
      {dag.parameters.length > 0 && (
        <div className="params-bar">
          <span className="params-label">Parameters:</span>
          {dag.parameters.map((p) => (
            <span key={p.artifact_name} className="param-chip" title={p.help ?? ""}>
              {p.name}
              {p.default !== undefined && (
                <span className="param-default">={String(p.default)}</span>
              )}
            </span>
          ))}
        </div>
      )}

      {/* ── Canvas ────────────────────────────────────────────────────────── */}
      <div
        className="canvas-area"
        style={{ transform: `scale(${zoom})`, transformOrigin: "top center" }}
      >
        {dag.steps.length === 0 ? (
          <div className="empty-state">
            <div className="empty-icon">◈</div>
            <p>
              No steps found yet. Add <code>@step</code> decorated methods to see the
              DAG.
            </p>
          </div>
        ) : (
          <DagRenderer
            dag={dag}
            onStepClick={handleStepClick}
            selectedStep={selectedStep?.name ?? null}
          />
        )}
      </div>

      {/* ── Step detail overlay ───────────────────────────────────────────── */}
      {selectedStep && (
        <StepDetail
          step={selectedStep}
          onNavigate={handleNavigate}
          onDebug={handleDebug}
          onClose={() => setSelectedStep(null)}
        />
      )}

      {/* ── Legend ────────────────────────────────────────────────────────── */}
      <div className="legend">
        <span className="legend-item">
          <span className="legend-line linear" />linear
        </span>
        <span className="legend-item">
          <span className="legend-line branch" />branch
        </span>
        <span className="legend-item">
          <span className="legend-line foreach" />foreach
        </span>
        <span className="legend-item">
          <span className="legend-dot success" />succeeded
        </span>
        <span className="legend-item">
          <span className="legend-dot failed" />failed
        </span>
        <span className="legend-item">
          <span className="legend-dot running" />running
        </span>
        <span className="legend-sep" />
        <span className="legend-hint">drag nodes to rearrange</span>
      </div>
    </div>
  );
}

