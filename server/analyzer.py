#!/usr/bin/env python3
"""
Persistent NDJSON analysis server for the metaflow-dev VS Code extension.
Reads newline-delimited JSON requests from stdin, writes responses to stdout.
Each line is a complete JSON object.

Supported methods
-----------------
analyze
    Request:  {"id": "req-001", "method": "analyze",
               "params": {"uri": "...", "text": "..."}}
    Response: {"id": "req-001", "diagnostics": [...]}

extract_dag
    Request:  {"id": "req-002", "method": "extract_dag",
               "params": {"uri": "...", "text": "..."}}
    Response: {"id": "req-002", "dag": {...}}

list_flows
    Request:  {"id": "req-003", "method": "list_flows", "params": {}}
    Response: {"id": "req-003", "flows": [{name, latest_run_id, ...}]}

list_runs
    Request:  {"id": "req-004", "method": "list_runs",
               "params": {"flow_name": "MyFlow", "limit": 10}}
    Response: {"id": "req-004", "runs": [{id, status, created_at, ...}]}

list_steps
    Request:  {"id": "req-005", "method": "list_steps",
               "params": {"flow_name": "MyFlow", "run_id": "1"}}
    Response: {"id": "req-005", "steps": [{name, task_count}]}

list_tasks
    Request:  {"id": "req-006", "method": "list_tasks",
               "params": {"flow_name": "MyFlow", "run_id": "1", "step_name": "start"}}
    Response: {"id": "req-006", "tasks": [{id, finished_at, successful}]}

list_artifacts
    Request:  {"id": "req-007", "method": "list_artifacts",
               "params": {"flow_name": "MyFlow", "run_id": "1",
                          "step_name": "start",  "task_id": "1"}}
    Response: {"id": "req-007", "artifacts": [{name}]}

get_artifact_value
    Request:  {"id": "req-008", "method": "get_artifact_value",
               "params": {"flow_name": "MyFlow", "run_id": "1",
                          "step_name": "start",  "task_id": "1",
                          "artifact_name": "my_var"}}
    Response: {"id": "req-008", "artifact": {text, truncated, type_name}}

Error (any method):
    {"id": "req-001", "error": "..."}
"""
import sys
import json
import os
import concurrent.futures

# Ensure the server directory is on the path so siblings can be imported
sys.path.insert(0, os.path.dirname(__file__))

from flow_checker import check_flow
from dag_extractor import extract_dag
import artifact_browser


def main():
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue

        try:
            msg = json.loads(line)
        except (ValueError, KeyError):
            # Malformed JSON — skip silently
            continue

        req_id = msg.get('id', 'unknown')
        method = msg.get('method')
        params = msg.get('params', {})
        text   = params.get('text', '')
        uri    = params.get('uri', '')

        # ── analyze ──────────────────────────────────────────────────────────
        if method == 'analyze':
            try:
                diagnostics = check_flow(text)
                response = {'id': req_id, 'diagnostics': diagnostics}
            except SyntaxError as e:
                response = {'id': req_id, 'error': 'SyntaxError: {}'.format(e)}
            except Exception as e:
                response = {'id': req_id, 'error': str(e)}

        # ── extract_dag ───────────────────────────────────────────────────────
        elif method == 'extract_dag':
            try:
                dag = extract_dag(text, uri)
                if 'error' in dag:
                    response = {'id': req_id, 'error': dag['error']}
                else:
                    response = {'id': req_id, 'dag': dag}
            except SyntaxError as e:
                response = {'id': req_id, 'error': 'SyntaxError: {}'.format(e)}
            except Exception as e:
                response = {'id': req_id, 'error': str(e)}

        # ── list_flows ────────────────────────────────────────────────────────
        elif method == 'list_flows':
            try:
                flows    = artifact_browser.list_flows()
                response = {'id': req_id, 'flows': flows}
            except Exception as e:
                response = {'id': req_id, 'error': str(e)}

        # ── list_runs ─────────────────────────────────────────────────────────
        elif method == 'list_runs':
            try:
                runs     = artifact_browser.list_runs(
                    params.get('flow_name', ''),
                    int(params.get('limit', 10)),
                )
                response = {'id': req_id, 'runs': runs}
            except Exception as e:
                response = {'id': req_id, 'error': str(e)}

        # ── list_steps ────────────────────────────────────────────────────────
        elif method == 'list_steps':
            try:
                steps    = artifact_browser.list_steps(
                    params.get('flow_name', ''),
                    params.get('run_id', ''),
                )
                response = {'id': req_id, 'steps': steps}
            except Exception as e:
                response = {'id': req_id, 'error': str(e)}

        # ── list_tasks ────────────────────────────────────────────────────────
        elif method == 'list_tasks':
            try:
                tasks    = artifact_browser.list_tasks(
                    params.get('flow_name', ''),
                    params.get('run_id', ''),
                    params.get('step_name', ''),
                )
                response = {'id': req_id, 'tasks': tasks}
            except Exception as e:
                response = {'id': req_id, 'error': str(e)}

        # ── list_artifacts ────────────────────────────────────────────────────
        elif method == 'list_artifacts':
            try:
                artifacts = artifact_browser.list_artifacts(
                    params.get('flow_name', ''),
                    params.get('run_id', ''),
                    params.get('step_name', ''),
                    params.get('task_id', ''),
                )
                response = {'id': req_id, 'artifacts': artifacts}
            except Exception as e:
                response = {'id': req_id, 'error': str(e)}

        # ── get_artifact_value ────────────────────────────────────────────────
        # Wrapped in a thread so a slow/hung S3 fetch cannot block the entire
        # server (which would also stall diagnostics and DAG extraction).
        elif method == 'get_artifact_value':
            try:
                with concurrent.futures.ThreadPoolExecutor(max_workers=1) as pool:
                    future = pool.submit(
                        artifact_browser.get_artifact_value,
                        params.get('flow_name', ''),
                        params.get('run_id', ''),
                        params.get('step_name', ''),
                        params.get('task_id', ''),
                        params.get('artifact_name', ''),
                    )
                    try:
                        art      = future.result(timeout=20)
                        response = {'id': req_id, 'artifact': art}
                    except concurrent.futures.TimeoutError:
                        response = {
                            'id':    req_id,
                            'error': (
                                'Artifact fetch timed out after 20 s — '
                                'the value may be stored on slow remote storage.'
                            ),
                        }
            except Exception as e:
                response = {'id': req_id, 'error': str(e)}

        # ── discover_flows ────────────────────────────────────────────────────
        elif method == 'discover_flows':
            try:
                from run_manager import discover_flows
                flows_in_ws = discover_flows(params.get('workspace_path', ''))
                response = {'id': req_id, 'flows': flows_in_ws}
            except Exception as e:
                response = {'id': req_id, 'error': str(e)}

        # ── get_parameters ────────────────────────────────────────────────────
        elif method == 'get_parameters':
            try:
                from run_manager import get_parameters
                parameters = get_parameters(params.get('uri', ''))
                response = {'id': req_id, 'parameters': parameters}
            except Exception as e:
                response = {'id': req_id, 'error': str(e)}

        # ── get_backend_decorators ────────────────────────────────────────────
        elif method == 'get_backend_decorators':
            try:
                from run_manager import get_backend_decorators
                decorators = get_backend_decorators(params.get('uri', ''))
                response = {'id': req_id, 'decorators': decorators}
            except Exception as e:
                response = {'id': req_id, 'error': str(e)}

        # ── unknown method ────────────────────────────────────────────────────
        else:
            response = {'id': req_id, 'error': 'Unknown method: {}'.format(method)}

        sys.stdout.write(json.dumps(response) + '\n')
        sys.stdout.flush()


if __name__ == '__main__':
    main()
