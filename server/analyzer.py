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

Error (any method):
    {"id": "req-001", "error": "..."}
"""
import sys
import json
import os

# Ensure the server directory is on the path so siblings can be imported
sys.path.insert(0, os.path.dirname(__file__))

from flow_checker import check_flow
from dag_extractor import extract_dag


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

        # ── unknown method ────────────────────────────────────────────────────
        else:
            response = {'id': req_id, 'error': 'Unknown method: {}'.format(method)}

        sys.stdout.write(json.dumps(response) + '\n')
        sys.stdout.flush()


if __name__ == '__main__':
    main()
