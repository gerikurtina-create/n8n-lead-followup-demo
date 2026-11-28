"""Run one synthetic case with the installed REAL n8n CLI. Nothing here imitates the engine."""
import hashlib
import json
import os
from pathlib import Path
import subprocess
import time
import urllib.request

ROOT = Path(__file__).resolve().parents[1]
NODE = ROOT / 'runtime/node/bin/node'
N8N = ROOT / 'runtime/node_modules/n8n/bin/n8n'
PINNED_N8N = '2.42.6'
WORKFLOWS = {'new_lead': ROOT / 'workflows/new-lead.json', 'sweep': ROOT / 'workflows/follow-up-sweep.json'}


def http(port, endpoint, body=None):
    data = None if body is None else json.dumps(body).encode()
    req = urllib.request.Request(f'http://127.0.0.1:{port}{endpoint}', data=data, headers={'Content-Type': 'application/json'})
    with urllib.request.urlopen(req, timeout=5) as res:
        return json.load(res)


def save_json(path, value):
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(value, indent=2, ensure_ascii=False) + '\n')


def engine_env(state_dir, broker_port):
    # Inherit only basic OS paths and locale: no credentials, proxies, Node injection
    # options, remote database settings or existing n8n configuration.
    env = {k: v for k, v in os.environ.items() if k in ('PATH', 'HOME', 'USER', 'LOGNAME', 'TMPDIR', 'LANG', 'LC_ALL', 'SHELL', 'SYSTEMROOT')}
    env.update({'PATH': str(NODE.parent) + ':' + env.get('PATH', ''),
                'N8N_USER_FOLDER': str(Path(state_dir).resolve()),
                'N8N_LISTEN_ADDRESS': '127.0.0.1',
                'N8N_RUNNERS_BROKER_LISTEN_ADDRESS': '127.0.0.1',
                'N8N_RUNNERS_BROKER_PORT': str(broker_port),
                'N8N_DIAGNOSTICS_ENABLED': 'false',
                'N8N_VERSION_NOTIFICATIONS_ENABLED': 'false',
                'N8N_TEMPLATES_ENABLED': 'false',
                'NO_PROXY': '127.0.0.1,localhost'})
    return env


def decode_execution(text):
    decoder = json.JSONDecoder()
    for index, char in enumerate(text):
        if char != '{' or (index and text[index - 1] not in '\r\n'):
            continue
        try:
            obj, _ = decoder.raw_decode(text[index:])
        except json.JSONDecodeError:
            continue
        if isinstance(obj, dict) and isinstance(obj.get('data'), dict) and 'resultData' in obj['data']:
            return obj
    raise RuntimeError('No n8n execution JSON found in stdout; engine run is unverified')


def run_workflow(workflow, out_dir, state_dir, broker_port):
    out_dir = Path(out_dir).resolve()
    state_dir = Path(state_dir).resolve()
    if ROOT not in out_dir.parents or ROOT not in state_dir.parents:
        raise ValueError('Execution output and state must stay inside the repository')
    out_dir.mkdir(parents=True, exist_ok=True)
    state_dir.mkdir(parents=True, exist_ok=True)
    workflow = json.loads(json.dumps(workflow))
    digest = hashlib.sha256(json.dumps(workflow, sort_keys=True).encode()).hexdigest()
    workflow['id'] = digest[:16]
    workflow_path = out_dir / 'workflow.json'
    save_json(workflow_path, workflow)
    env = engine_env(state_dir, broker_port)
    version = subprocess.run([str(NODE), str(N8N), '--version'], cwd=ROOT, env=env, capture_output=True, text=True, timeout=30)
    node_version = subprocess.run([str(NODE), '--version'], cwd=ROOT, env=env, capture_output=True, text=True, timeout=15)
    save_json(out_dir / 'runtime.json', {'n8n': version.stdout.strip(), 'node': node_version.stdout.strip()})
    if version.returncode or version.stdout.strip() != PINNED_N8N:
        raise RuntimeError('Pinned n8n version not confirmed')
    commands = [('import', [str(NODE), str(N8N), 'import:workflow', '--input=' + str(workflow_path)]),
                ('execute', [str(NODE), str(N8N), 'execute', '--id=' + workflow['id'], '--rawOutput'])]
    execution = None
    for label, command in commands:
        started = time.monotonic()
        result = subprocess.run(command, cwd=ROOT, env=env, capture_output=True, text=True, timeout=120)
        (out_dir / (label + '.stdout.log')).write_text(result.stdout)
        (out_dir / (label + '.stderr.log')).write_text(result.stderr)
        save_json(out_dir / (label + '.process.json'), {'command': command, 'exit_code': result.returncode, 'elapsed_seconds': round(time.monotonic() - started, 3), 'engine': 'real-n8n-cli', 'workflow_sha256': digest})
        if result.returncode != 0:
            raise RuntimeError(f'{label} process failed with exit code {result.returncode}')
        if label == 'import' and 'Successfully imported 1 workflow' not in result.stdout:
            raise RuntimeError('Import success not confirmed by the n8n CLI')
        if label == 'execute':
            execution = decode_execution(result.stdout)
    save_json(out_dir / 'execution.json', execution)
    if execution['data']['resultData'].get('error'):
        raise RuntimeError('n8n workflow execution failed: ' + json.dumps(execution['data']['resultData']['error'])[:2000])
    return execution


def prepare(kind, injected, port):
    """Load a built workflow, inject the synthetic input and point HTTP nodes at the local mock port."""
    workflow = json.loads(WORKFLOWS[kind].read_text())
    input_node = workflow['meta']['input_node']
    found = False
    for node in workflow['nodes']:
        if node['name'] == input_node:
            payload = {'lead': injected} if kind == 'new_lead' else {'now': injected}
            node['parameters']['jsCode'] = 'return [{ json: ' + json.dumps(payload, separators=(',', ':')) + ' }];'
            found = True
        if node['type'] == 'n8n-nodes-base.httpRequest':
            route = '/' + node['parameters']['url'].split('://', 1)[1].split('/', 1)[1]
            node['parameters']['url'] = f'http://127.0.0.1:{port}{route}'
    if not found:
        raise RuntimeError('Synthetic input node not found')
    return workflow


def run_case(kind, injected, out_dir, state_dir, port, broker_port):
    """Run one real execution and return (result items, node run summary)."""
    workflow = prepare(kind, injected, port)
    save_json(Path(out_dir) / 'input.json', {'kind': kind, 'input': injected})
    execution = run_workflow(workflow, out_dir, state_dir, broker_port)
    runs = execution['data']['resultData']['runData']
    results = [item['json'] for run in runs.get('Result', []) for channel in run['data']['main'] if channel for item in channel]
    nodes_run = {name: len(task) for name, task in runs.items()}
    save_json(Path(out_dir) / 'result.json', results)
    save_json(Path(out_dir) / 'nodes-run.json', nodes_run)
    save_json(Path(out_dir) / 'audit.json', http(port, '/audit'))
    return results, nodes_run
