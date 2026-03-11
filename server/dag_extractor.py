"""
dag_extractor.py — Pure Metaflow FlowSpec DAG extraction.

No I/O, no VS Code dependencies. Takes source text, returns a dag dict.
Compatible with Python 3.7+.

Designed as a sibling to flow_checker.py: both are pure analysis modules
imported by analyzer.py, which owns all I/O.

The DAG dict returned by extract_dag():
    {
        "flow_name":  str,
        "file":       str,   # URI passed in from the extension host
        "steps": [
            {
                "name":          str,
                "line":          int,   # 0-indexed start line (for navigate-to-step)
                "line_end":      int,   # 0-indexed end line
                "def_col_start": int,
                "decorators":    list[str],   # non-@step decorators, e.g. ["batch","retry"]
                "is_join":       bool,
                "is_async":      bool,
                "docstring":     str | None,
                "rank":          int,   # topological depth from start, for layout hints
            },
            ...
        ],
        "edges": [
            {
                "from":        str,
                "to":          str,
                "type":        str,   # "linear" | "branch" | "foreach"
                "foreach_var": str | None,
            },
            ...
        ],
        "parameters": [
            {
                "kind":          str,   # "Parameter" | "IncludeFile"
                "name":          str,   # first arg to Parameter() — the CLI name
                "artifact_name": str,   # the Python attribute name (e.g. "learning_rate")
                "default":       any,   # None if not a constant
                "help":          str | None,
            },
            ...
        ],
    }

Design notes
------------
* Reuses _is_flowspec_class, _is_step_decorator, _get_self_next_calls,
  _extract_step_targets, and _collect_steps from flow_checker.py rather than
  duplicating them. This keeps the shared AST helpers in one place.

* foreach detection: self.next(self.train, foreach="experiments") sets
  edge type "foreach" with foreach_var="experiments". This is a single
  edge — the fan-out multiplicity is runtime data, not graph structure.

* Branch detection: self.next(self.a, self.b) with len(args) > 1 and no
  foreach keyword → type "branch".

* Topological rank: computed via BFS from "start" so the webview can pass
  it to ELKjs as a layout hint without recomputing in JavaScript.

* Field naming: "line" and "line_end" are 0-indexed to match VS Code's
  Range API (which the extension host uses for navigate-to-step). The
  "name" field in parameters is the CLI name (first arg to Parameter()),
  matching the webview's DagParameter interface.
"""

import ast
from typing import List, Dict, Optional, Any

from flow_checker import (
    _is_flowspec_class,
    _is_step_decorator,
    _get_self_next_calls,
    _extract_step_targets,
    _collect_steps,
)


def _get_all_decorator_names(func_node):
    # type: (ast.FunctionDef) -> list
    """
    Return all decorator names on a function node, in source order.
    Handles: @name, @name(...), @module.name, @module.name(...)
    """
    names = []
    for d in func_node.decorator_list:
        if isinstance(d, ast.Name):
            names.append(d.id)
        elif isinstance(d, ast.Attribute):
            names.append(d.attr)
        elif isinstance(d, ast.Call):
            f = d.func
            if isinstance(f, ast.Name):
                names.append(f.id)
            elif isinstance(f, ast.Attribute):
                names.append(f.attr)
    return names


def _extract_parameters(class_node):
    # type: (ast.ClassDef) -> list
    """
    Extract Parameter() and IncludeFile() class-level assignments.

    Field naming matches the webview's DagParameter TypeScript interface:
      - "name"          — first arg to Parameter() (the CLI flag name)
      - "artifact_name" — the Python attribute on self (LHS of assignment)
    Only extracts constant default values; dynamic defaults become None.
    """
    params = []
    for item in class_node.body:
        if not isinstance(item, ast.Assign):
            continue
        if not isinstance(item.value, ast.Call):
            continue
        func = item.value.func
        func_name = None
        if isinstance(func, ast.Name):
            func_name = func.id
        elif isinstance(func, ast.Attribute):
            func_name = func.attr
        if func_name not in ('Parameter', 'IncludeFile'):
            continue

        # artifact_name = LHS variable (e.g. self.learning_rate → "learning_rate")
        artifact_name = None
        if item.targets and isinstance(item.targets[0], ast.Name):
            artifact_name = item.targets[0].id

        # name = first positional arg to Parameter() (the CLI name)
        param_name = None
        if item.value.args:
            a = item.value.args[0]
            if isinstance(a, ast.Constant):
                param_name = a.value

        # keyword args: default, help, type, required
        kw = {}
        for kw_node in item.value.keywords:
            if isinstance(kw_node.value, ast.Constant):
                kw[kw_node.arg] = kw_node.value.value
            elif isinstance(kw_node.value, ast.Name):
                kw[kw_node.arg] = kw_node.value.id

        params.append({
            'kind':          func_name,
            'name':          param_name or '',   # webview DagParameter.name
            'artifact_name': artifact_name or '',
            'default':       kw.get('default', None),
            'help':          kw.get('help', None),
        })
    return params


def _build_edges_from_class(class_node, steps):
    # type: (ast.ClassDef, dict) -> list
    """
    Walk the class AST to build typed edges.
    Handles both FunctionDef and AsyncFunctionDef step methods.
    Captures foreach keyword args for edge typing.
    """
    edges = []
    for item in class_node.body:
        # Support both sync and async step methods
        if not isinstance(item, (ast.FunctionDef, ast.AsyncFunctionDef)):
            continue
        if not any(_is_step_decorator(d) for d in item.decorator_list):
            continue
        from_step = item.name
        for call_node in _get_self_next_calls(item):
            targets = _extract_step_targets(call_node)
            if not targets:
                continue

            # Determine edge type from keyword arguments
            foreach_var = None
            for kw in call_node.keywords:
                if kw.arg == 'foreach':
                    if isinstance(kw.value, ast.Constant):
                        foreach_var = kw.value.value
                    elif isinstance(kw.value, ast.Name):
                        foreach_var = kw.value.id
                    break

            if foreach_var is not None:
                edge_type = 'foreach'
            elif len(targets) > 1:
                edge_type = 'branch'
            else:
                edge_type = 'linear'

            for t in targets:
                edges.append({
                    'from':        from_step,
                    'to':          t['name'],
                    'type':        edge_type,
                    'foreach_var': foreach_var,
                })

    return edges


def _compute_ranks(steps, edges):
    # type: (dict, list) -> dict
    """
    BFS from 'start' to assign topological depth to each step.
    Used as layout hints for ELKjs — avoids recomputing topo-sort in JS.
    """
    adj = {name: [] for name in steps}
    for edge in edges:
        if edge['from'] in adj and edge['to'] in adj:
            adj[edge['from']].append(edge['to'])

    if 'start' not in steps:
        return {name: 0 for name in steps}

    ranks = {}
    queue = [('start', 0)]
    visited = set()
    while queue:
        node, depth = queue.pop(0)
        if node in visited:
            continue
        visited.add(node)
        ranks[node] = max(ranks.get(node, 0), depth)
        for child in adj.get(node, []):
            queue.append((child, depth + 1))

    # Steps unreachable from start get rank 0
    for name in steps:
        if name not in ranks:
            ranks[name] = 0
    return ranks


def extract_dag(source, uri=''):
    # type: (str, str) -> dict
    """
    Parse source and return the DAG dict.

    Args:
        source: Python source text of the flow file.
        uri:    The file URI passed in from the extension host; returned as
                the "file" field so the webview can correlate responses.

    Raises SyntaxError if the source is invalid Python.
    Returns {"error": "..."} if no FlowSpec subclass is found.
    """
    tree = ast.parse(source)   # raises SyntaxError — caller catches it

    for node in ast.walk(tree):
        if not isinstance(node, ast.ClassDef):
            continue
        if not _is_flowspec_class(node):
            continue

        # Collect step metadata via flow_checker's shared helper
        steps = _collect_steps(node)

        # Build the step list for the response
        step_list = []
        for name, info in steps.items():
            # Locate the FunctionDef / AsyncFunctionDef node for this step
            func_node = None
            for item in node.body:
                if (isinstance(item, (ast.FunctionDef, ast.AsyncFunctionDef))
                        and item.name == name):
                    func_node = item
                    break

            all_decs = _get_all_decorator_names(func_node) if func_node else []
            non_step_decs = [d for d in all_decs if d != 'step']

            docstring = ast.get_docstring(func_node) if func_node else None

            # is_async: True for async def steps (unusual but valid in Metaflow)
            is_async = isinstance(func_node, ast.AsyncFunctionDef) if func_node else False

            # line_end: 0-indexed; end_lineno available from Python 3.8+
            line_end = info.def_line  # safe fallback for Python 3.7
            if func_node and hasattr(func_node, 'end_lineno'):
                line_end = func_node.end_lineno - 1

            step_list.append({
                'name':          name,
                'line':          info.def_line,   # 0-indexed, for navigate-to-step
                'line_end':      line_end,         # 0-indexed
                'def_col_start': info.def_col_start,
                'decorators':    non_step_decs,
                'is_join':       info.is_join,
                'is_async':      is_async,
                'docstring':     docstring,
                'rank':          0,                # filled in after rank computation
            })

        # Build edges with type information
        edges = _build_edges_from_class(node, steps)

        # Compute topological ranks and annotate step_list
        ranks = _compute_ranks(steps, edges)
        for s in step_list:
            s['rank'] = ranks.get(s['name'], 0)

        # Extract Parameters / IncludeFiles
        parameters = _extract_parameters(node)

        return {
            'flow_name':  node.name,
            'file':       uri,
            'steps':      step_list,
            'edges':      edges,
            'parameters': parameters,
        }

    return {'error': 'No FlowSpec subclass found in source'}
