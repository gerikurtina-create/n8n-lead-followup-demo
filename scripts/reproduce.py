"""Run the whole suite on the real n8n CLI with an owned local mock server.

python3 scripts/reproduce.py --out runs/check            # full suite
python3 scripts/reproduce.py --out runs/one --only normal_lead
python3 scripts/reproduce.py --out runs/x --evidence evidence/v2-loop   # also save the summary under evidence/
"""
import argparse
from datetime import datetime, timezone
import hashlib
import json
from pathlib import Path
import shutil
import subprocess
import time
from engine_case import ROOT, NODE, PINNED_N8N, WORKFLOWS, engine_env, http, save_json
from suite import run_suite


def sha256(path):
    return hashlib.sha256(Path(path).read_bytes()).hexdigest()


def human_report(report):
    lines = [f"# Lead follow-up demo: test report ({report['label']})", '',
             f"Real n8n {report['engine']['n8n']} on Node {report['engine']['node']}, {report['executions']} real workflow executions, synthetic data only.", '',
             f"Started {report['started_at']}, finished {report['finished_at']}.", '',
             f"**{report['passed']} passed, {report['failed']} failed** out of {report['total']} cases ({report['checks_passed']} of {report['checks_total']} individual checks passed).", '',
             '| # | Case | What it checks | Result |', '| --- | --- | --- | --- |']
    for row in report['cases']:
        lines.append(f"| {row['group']} | `{row['name']}` | {row['summary']} | {row['outcome']} |")
    failures = [r for r in report['cases'] if r['outcome'] == 'FAIL']
    if failures:
        lines += ['', '## Failures', '']
        for row in failures:
            lines.append(f"- `{row['name']}`: " + (', '.join(row.get('failed_checks', [])) or row.get('error', '')))
    lines += ['', 'Workflow files tested:', '']
    for name, digest in report['workflows'].items():
        lines.append(f'- `{name}` sha256 `{digest}`')
    return '\n'.join(lines) + '\n'


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('--out', default='runs/run-' + datetime.now(timezone.utc).strftime('%Y%m%dT%H%M%SZ'))
    parser.add_argument('--port', type=int, default=18995)
    parser.add_argument('--broker-port', type=int, default=18996)
    parser.add_argument('--only', nargs='*')
    parser.add_argument('--evidence', help='also copy report.json and report.md into this folder (inside evidence/)')
    parser.add_argument('--label', default='current')
    args = parser.parse_args()
    out = Path(args.out).resolve()
    if ROOT not in out.parents:
        raise SystemExit('Output must be inside the repository')
    if out.exists():
        raise SystemExit('Output exists; choose a fresh folder so old evidence is never overwritten')
    out.mkdir(parents=True)
    evidence = Path(args.evidence).resolve() if args.evidence else None
    if evidence and (ROOT / 'evidence') not in evidence.parents:
        raise SystemExit('--evidence must be a folder inside evidence/')
    server = None
    code = 1
    with (out / 'mock-server.log').open('w') as log:
        try:
            try:
                http(args.port, '/health')
            except Exception:
                pass
            else:
                raise RuntimeError('Port already in use; choose a free port')
            server = subprocess.Popen([str(NODE), str(ROOT / 'mocks/server.mjs'), str(args.port)], cwd=ROOT,
                                      env=engine_env(out / 'engine-state', args.broker_port), stdout=log, stderr=subprocess.STDOUT)
            for _ in range(50):
                try:
                    http(args.port, '/health')
                    break
                except Exception:
                    if server.poll() is not None:
                        raise RuntimeError('Mock server failed to start; see mock-server.log')
                    time.sleep(.1)
            else:
                raise RuntimeError('Mock server did not become ready')
            started = datetime.now(timezone.utc).isoformat(timespec='seconds')
            rows, executions = run_suite(out, out / 'engine-state', args.port, args.broker_port, args.only)
            runtime = json.loads(next((out / 'cases').rglob('runtime.json')).read_text()) if executions else {'n8n': PINNED_N8N, 'node': 'not run'}
            report = {
                'suite': 'lead-follow-up-demo', 'label': args.label, 'data': 'synthetic only',
                'engine': {'n8n': runtime['n8n'], 'node': runtime['node'], 'mode': 'n8n CLI import:workflow + execute --rawOutput'},
                'started_at': started, 'finished_at': datetime.now(timezone.utc).isoformat(timespec='seconds'),
                'workflows': {p.name: sha256(p) for p in WORKFLOWS.values()},
                'executions': executions, 'total': len(rows),
                'passed': sum(r['outcome'] == 'PASS' for r in rows), 'failed': sum(r['outcome'] == 'FAIL' for r in rows),
                'checks_total': sum(len(r.get('checks', {})) for r in rows),
                'checks_passed': sum(sum(1 for v in r.get('checks', {}).values() if v) for r in rows),
                'cases': rows,
            }
            save_json(out / 'report.json', report)
            (out / 'report.md').write_text(human_report(report))
            if evidence:
                evidence.mkdir(parents=True, exist_ok=True)
                shutil.copy(out / 'report.json', evidence / 'report.json')
                shutil.copy(out / 'report.md', evidence / 'report.md')
            print(json.dumps({'passed': report['passed'], 'failed': report['failed'], 'total': report['total'], 'executions': executions,
                              'checks': f"{report['checks_passed']}/{report['checks_total']}", 'report': str(out / 'report.md')}, indent=2))
            code = 1 if report['failed'] else 0
        finally:
            if server:
                server.terminate()
                try:
                    server.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    server.kill()
                    server.wait()
    raise SystemExit(code)
