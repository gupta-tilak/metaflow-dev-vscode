"""
run_manager.py — Flow discovery, parameter introspection, and back-end decorator
detection for the Metaflow VS Code extension Run Configuration UI.

All functions are pure AST analysis — they do **not** import or execute Metaflow
itself, so they work even in environments where the Metaflow package is absent
(e.g., inside the extension host's server subprocess before the user has
configured a Python path).
"""

import ast
import os
import sys

# Ensure sibling server modules are importable when this file is run directly
sys.path.insert(0, os.path.dirname(__file__))

from flow_checker import _is_flowspec_class  # type: ignore[import]
from dag_extractor import extract_dag         # type: ignore[import]

# Directory names to prune when walking the workspace.
_SKIP_DIRS: frozenset = frozenset({
    "__pycache__",
    ".venv", "venv", ".env", "env",
    "node_modules",
    ".git", ".hg", ".svn",
    ".tox",
    "dist", "build",
    ".mypy_cache", ".pytest_cache", ".ruff_cache",
    "site-packages",
})

# Decorator names that enable non-local back-end options in the UI.
_BACKEND_DECORATORS: frozenset = frozenset({"batch", "kubernetes"})


# ── Flow discovery ────────────────────────────────────────────────────────────


def discover_flows(workspace_path: str) -> list:
    """
    Recursively scan *workspace_path* for Python files that contain at least
    one ``FlowSpec`` subclass.

    Returns a list of::

        {
            "file":       "<absolute path>",
            "class_name": "<ClassName>",
            "label":      "<relpath>:<ClassName>",
        }
    """
    flows: list = []
    try:
        workspace_path = os.path.abspath(workspace_path)
    except Exception:
        return flows

    for dirpath, dirnames, filenames in os.walk(workspace_path):
        # Prune directories we must never descend into (in-place modification
        # tells os.walk to skip them entirely).
        dirnames[:] = sorted(
            d for d in dirnames
            if d not in _SKIP_DIRS and not d.startswith(".")
        )

        for fname in sorted(filenames):
            if not fname.endswith(".py"):
                continue
            full_path = os.path.join(dirpath, fname)
            try:
                with open(full_path, "r", encoding="utf-8", errors="replace") as fh:
                    source = fh.read()
                tree = ast.parse(source, filename=full_path)
            except Exception:
                # Unparseable file — skip gracefully
                continue

            for node in ast.walk(tree):
                if isinstance(node, ast.ClassDef) and _is_flowspec_class(node):
                    rel = os.path.relpath(full_path, workspace_path)
                    flows.append(
                        {
                            "file":       full_path,
                            "class_name": node.name,
                            "label":      "{}:{}".format(rel, node.name),
                        }
                    )

    return flows


# ── Parameter introspection ───────────────────────────────────────────────────


def get_parameters(uri: str) -> list:
    """
    Return the ``Parameter`` declarations from the flow at *uri*.

    Re-uses :func:`dag_extractor.extract_dag` so the parameter schema is
    identical to the one already consumed by the DAG viewer.

    Returns a (possibly empty) list of::

        {
            "kind":          "Parameter" | "IncludeFile",
            "name":          "<cli-flag name>",
            "artifact_name": "<attribute name on self>",
            "default":       <value> | null,
            "help":          "<help string>" | null,
            "type":          "str" | "int" | "float" | "bool" | null,
        }
    """
    try:
        with open(uri, "r", encoding="utf-8", errors="replace") as fh:
            source = fh.read()
        result = extract_dag(source, uri)
        if "error" in result:
            return []
        return result.get("parameters", [])
    except Exception:
        return []


# ── Back-end decorator detection ──────────────────────────────────────────────


def get_backend_decorators(uri: str) -> list:
    """
    Scan *uri* for step-level ``@batch`` and ``@kubernetes`` decorators.

    Returns a sorted list of the unique decorator names found, e.g.
    ``["batch"]`` or ``["batch", "kubernetes"]``.  Does **not** require
    Metaflow to be importable — pure AST analysis.
    """
    found: set = set()
    try:
        with open(uri, "r", encoding="utf-8", errors="replace") as fh:
            source = fh.read()
        tree = ast.parse(source, filename=uri)
    except Exception:
        return []

    for node in ast.walk(tree):
        if not isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
            continue
        for dec in node.decorator_list:
            name = _decorator_name(dec)
            if name in _BACKEND_DECORATORS:
                found.add(name)

    return sorted(found)


def _decorator_name(dec: ast.expr) -> str:
    """Extract the bare name from a decorator AST node."""
    if isinstance(dec, ast.Name):
        return dec.id
    if isinstance(dec, ast.Attribute):
        return dec.attr
    if isinstance(dec, ast.Call):
        return _decorator_name(dec.func)
    return ""
