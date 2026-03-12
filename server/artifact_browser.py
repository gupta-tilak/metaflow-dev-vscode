#!/usr/bin/env python3
"""
artifact_browser.py — Metaflow Client API bridge for the VS Code Artifact Browser.

Each exported function takes plain Python arguments (strings / ints) and returns
plain JSON-serialisable dicts / lists.  No VS Code dependencies, no I/O.
Imported by analyzer.py, which owns all NDJSON I/O.

Design decisions
----------------
* Lazy metaflow imports (inside each function body) so the module can be
  imported safely even when Metaflow is not installed — callers receive a
  Python ImportError, which analyzer.py converts into an NDJSON error response.

* Artifact values are serialised to a capped text representation (ARTIFACT_SIZE_CAP
  bytes) to keep the NDJSON protocol responsive and prevent accidental OOM when a
  task stores a very large numpy array or DataFrame.  Callers receive a
  `truncated: bool` flag so the UI can surface a notice to the user.

* list_runs defaults to the 10 most-recent runs (newest first).  The caller can
  override this via the `limit` parameter, which is exposed to the UI via the
  metaflow.artifactBrowser.maxRuns setting.

* Error handling: every function raises on failure.  analyzer.py wraps every
  call in try/except and converts exceptions to NDJSON error responses, so
  callers never need to guard against partial results.

* get_artifact_value is the only call that may be slow (it deserialises the
  stored pickle and may need to fetch bytes from S3 / Azure / GCS).  analyzer.py
  wraps it with concurrent.futures.ThreadPoolExecutor(timeout=20) to prevent the
  single-threaded NDJSON server from blocking indefinitely on network I/O.
"""

import json
from typing import Any, Dict, List, Tuple

ARTIFACT_SIZE_CAP = 50_000   # bytes of rendered text (≈ 50 KB)


# ─────────────────────────────────────────────────────────────────────────────
# Value serialisation helpers
# ─────────────────────────────────────────────────────────────────────────────

_TRUNCATION_NOTICE = "\n\n[… output truncated at 50 KB …]"


def _safe_repr(value: Any, cap: int = ARTIFACT_SIZE_CAP) -> Tuple[str, bool, str]:
    """
    Serialise an arbitrary Python value to a human-readable string.

    Returns
    -------
    (text, truncated, type_name)
        text        The display string, at most `cap` bytes.
        truncated   True when the full representation was longer than `cap`.
        type_name   Qualified type name, e.g. "dict", "ndarray", "DataFrame".
    """
    type_name = type(value).__qualname__

    # ── numpy arrays ─────────────────────────────────────────────────────────
    try:
        import numpy as np
        if isinstance(value, np.ndarray):
            header = "numpy.ndarray  shape={}  dtype={}\n\n".format(value.shape, value.dtype)
            body   = repr(value)
            full   = header + body
            if len(full) > cap:
                return full[:cap] + _TRUNCATION_NOTICE, True, type_name
            return full, False, type_name
    except ImportError:
        pass

    # ── pandas DataFrame / Series ─────────────────────────────────────────────
    try:
        import pandas as pd
        if isinstance(value, pd.DataFrame):
            header = "pandas.DataFrame  shape={}\n\n".format(value.shape)
            body   = value.to_string(max_rows=50)
            full   = header + body
            if len(full) > cap:
                return full[:cap] + _TRUNCATION_NOTICE, True, type_name
            return full, False, type_name
        if isinstance(value, pd.Series):
            header = "pandas.Series  len={}\n\n".format(len(value))
            body   = value.to_string(max_rows=50)
            full   = header + body
            if len(full) > cap:
                return full[:cap] + _TRUNCATION_NOTICE, True, type_name
            return full, False, type_name
    except ImportError:
        pass

    # ── dicts and lists — JSON pretty-print ───────────────────────────────────
    if isinstance(value, (dict, list)):
        try:
            full = json.dumps(value, indent=2, default=str)
            if len(full) > cap:
                return full[:cap] + _TRUNCATION_NOTICE, True, type_name
            return full, False, type_name
        except Exception:
            pass

    # ── fallback: repr ────────────────────────────────────────────────────────
    full = repr(value)
    if len(full) > cap:
        return full[:cap] + _TRUNCATION_NOTICE, True, type_name
    return full, False, type_name


# ─────────────────────────────────────────────────────────────────────────────
# Public API — called by analyzer.py
# ─────────────────────────────────────────────────────────────────────────────

def list_flows() -> List[Dict]:
    """
    Return all flows known to the active Metaflow namespace.

    Returns
    -------
    list of {name, latest_run_id, latest_run_finished_at}
    """
    from metaflow import Metaflow
    mf     = Metaflow()
    result = []
    for flow in mf.flows:
        try:
            latest = flow.latest_run
            result.append({
                'name':                    flow.id,
                'latest_run_id':           latest.id if latest else None,
                'latest_run_finished_at': (
                    str(latest.finished_at)
                    if latest and latest.finished_at else None
                ),
            })
        except Exception:
            result.append({
                'name':                   flow.id,
                'latest_run_id':          None,
                'latest_run_finished_at': None,
            })
    return result


def list_runs(flow_name: str, limit: int = 10) -> List[Dict]:
    """
    Return the ``limit`` most-recent runs for *flow_name*, newest first.

    Returns
    -------
    list of {id, created_at, finished_at, successful, status, tags}

    status is one of 'successful' | 'failed' | 'running' | 'unknown'.
    """
    from metaflow import Flow
    flow   = Flow(flow_name)
    result = []
    for run in list(flow.runs())[:limit]:
        try:
            if run.successful:
                status = 'successful'
            elif not run.finished_at:
                status = 'running'
            else:
                status = 'failed'
            result.append({
                'id':          run.id,
                'created_at':  str(run.created_at)  if run.created_at  else None,
                'finished_at': str(run.finished_at) if run.finished_at else None,
                'successful':  run.successful,
                'status':      status,
                'tags':        sorted(run.tags),
            })
        except Exception:
            result.append({
                'id':          run.id,
                'created_at':  None,
                'finished_at': None,
                'successful':  None,
                'status':      'unknown',
                'tags':        [],
            })
    return result


def list_steps(flow_name: str, run_id: str) -> List[Dict]:
    """
    Return all steps that executed in *run_id*.

    Returns
    -------
    list of {name, task_count}
    """
    from metaflow import Run
    run    = Run('{}/{}'.format(flow_name, run_id))
    result = []
    for step in run.steps():
        try:
            task_count = len(list(step.tasks()))
            result.append({'name': step.id, 'task_count': task_count})
        except Exception:
            result.append({'name': step.id, 'task_count': 0})
    return result


def list_tasks(flow_name: str, run_id: str, step_name: str) -> List[Dict]:
    """
    Return all tasks for *step_name* in *run_id*.

    Returns
    -------
    list of {id, finished_at, successful}
    """
    from metaflow import Step
    step   = Step('{}/{}/{}'.format(flow_name, run_id, step_name))
    result = []
    for task in step.tasks():
        try:
            result.append({
                'id':          task.id,
                'finished_at': str(task.finished_at) if task.finished_at else None,
                'successful':  task.successful,
            })
        except Exception:
            result.append({'id': task.id, 'finished_at': None, 'successful': None})
    return result


def list_artifacts(
    flow_name: str, run_id: str, step_name: str, task_id: str
) -> List[Dict]:
    """
    Return artifact *names* for *task_id*.  Values are NOT fetched here.

    Returns
    -------
    list of {name}
    """
    from metaflow import Task
    task   = Task('{}/{}/{}/{}'.format(flow_name, run_id, step_name, task_id))
    result = []
    for artifact in task.artifacts:
        try:
            result.append({'name': artifact.id})
        except Exception:
            pass
    return result


def get_artifact_value(
    flow_name: str,
    run_id: str,
    step_name: str,
    task_id: str,
    artifact_name: str,
) -> Dict:
    """
    Fetch and serialise one artifact value.

    This is the only function that triggers real deserialization (pickle load +
    possible remote-storage fetch).  analyzer.py wraps it with a 20-second
    ThreadPoolExecutor timeout to guard against slow or hung network calls.

    Returns
    -------
    {text, truncated, type_name}
    """
    from metaflow import Task
    task         = Task('{}/{}/{}/{}'.format(flow_name, run_id, step_name, task_id))
    artifact     = task[artifact_name]
    value        = artifact.data
    text, truncated, type_name = _safe_repr(value)
    return {'text': text, 'truncated': truncated, 'type_name': type_name}
