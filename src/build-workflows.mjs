// Builds workflows/new-lead.json and workflows/follow-up-sweep.json from the Code node sources in src/.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const sampleLead = { lead_id: 'lead-sample-001', name: 'Ada Example', email: 'ada@example.test', company: 'Example Plumbing Ltd', message: 'Hello, we would like a quote for monthly maintenance at 12 sites. Can we talk next week?', received_at: '2026-11-02T09:15:00Z' };
export const sampleNow = '2026-11-05T12:00:00Z';
export const HTTP_TIMEOUT_MS = 400;
export const MAX_TRIES = 3;
export const WAIT_BETWEEN_TRIES_MS = 200;

const code = (name, file, pos) => ({ id: name, name, type: 'n8n-nodes-base.code', typeVersion: 2, position: pos, parameters: { mode: 'runOnceForAllItems', jsCode: fs.readFileSync(path.join(root, 'src', file), 'utf8') } });
const inline = (name, jsCode, pos) => ({ id: name, name, type: 'n8n-nodes-base.code', typeVersion: 2, position: pos, parameters: { mode: 'runOnceForAllItems', jsCode } });
const gate = (name, field, pos) => ({ id: name, name, type: 'n8n-nodes-base.if', typeVersion: 2.2, position: pos, parameters: { conditions: { options: { caseSensitive: true, leftValue: '', typeValidation: 'strict', version: 2 }, conditions: [{ id: name + '-check', leftValue: '={{ $json.' + field + ' }}', rightValue: true, operator: { type: 'boolean', operation: 'true', singleValue: true } }], combinator: 'and' }, options: {} } });
const http = (name, port, route, bodyExpression, pos) => ({
  id: name, name, type: 'n8n-nodes-base.httpRequest', typeVersion: 4.2, position: pos,
  retryOnFail: true, maxTries: MAX_TRIES, waitBetweenTries: WAIT_BETWEEN_TRIES_MS, continueOnFail: true,
  parameters: { method: 'POST', url: 'http://127.0.0.1:' + port + route, sendBody: true, specifyBody: 'json', jsonBody: bodyExpression,
    options: { timeout: HTTP_TIMEOUT_MS, response: { response: { responseFormat: 'json', fullResponse: true } } } },
});
const RESULT_CODE = 'return $input.all().map(item => ({ json: item.json.result }));';
const manual = { id: 'Manual Start', name: 'Manual Start', type: 'n8n-nodes-base.manualTrigger', typeVersion: 1, position: [0, 0], parameters: {} };

function wire() {
  const connections = {};
  const connect = (from, to, outputIndex = 0) => {
    connections[from] ??= { main: [] };
    while (connections[from].main.length <= outputIndex) connections[from].main.push([]);
    connections[from].main[outputIndex].push({ node: to, type: 'main', index: 0 });
  };
  return { connections, connect };
}

function checkPort(port) {
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('Invalid loopback port');
}

export function buildNewLead(lead = sampleLead, port = 18995) {
  checkPort(port);
  const nodes = [
    manual,
    // The input is wrapped in { lead: ... } so that null, arrays and other non-objects reach Validate Lead instead of crashing the engine.
    inline('Synthetic Lead', 'return [{ json: ' + JSON.stringify({ lead }) + ' }];', [220, 0]),
    code('Validate Lead', 'validate-lead.js', [440, 0]),
    gate('Lead Accepted?', 'ok', [660, 0]),
    http('CRM Lookup', port, '/crm/lookup', '={{ JSON.stringify({ email: $json.lead.email }) }}', [880, 0]),
    code('Decide', 'decide-lead.js', [1100, 0]),
    gate('Send First Email?', 'ok', [1320, 0]),
    http('CRM Create', port, '/crm/leads', '={{ JSON.stringify($json.lead) }}', [1540, 0]),
    code('Check CRM Record', 'check-crm-record.js', [1760, 0]),
    gate('Lead Stored?', 'ok', [1980, 0]),
    http('Send First Reply', port, '/mail/send', '={{ JSON.stringify($json.reply) }}', [2200, 0]),
    code('Validate Mail Receipt', 'validate-mail-receipt.js', [2420, 0]),
    http('CRM Log', port, '/crm/log', '={{ JSON.stringify($json.log) }}', [2640, 0]),
    code('Finish', 'finish-lead.js', [2860, 0]),
    inline('Result', RESULT_CODE, [3080, 300]),
  ];
  const { connections, connect } = wire();
  connect('Manual Start', 'Synthetic Lead');
  connect('Synthetic Lead', 'Validate Lead');
  connect('Validate Lead', 'Lead Accepted?');
  connect('Lead Accepted?', 'CRM Lookup', 0);
  connect('Lead Accepted?', 'Result', 1);
  connect('CRM Lookup', 'Decide');
  connect('Decide', 'Send First Email?');
  connect('Send First Email?', 'CRM Create', 0);
  connect('Send First Email?', 'Result', 1);
  connect('CRM Create', 'Check CRM Record');
  connect('Check CRM Record', 'Lead Stored?');
  connect('Lead Stored?', 'Send First Reply', 0);
  connect('Lead Stored?', 'Result', 1);
  connect('Send First Reply', 'Validate Mail Receipt');
  connect('Validate Mail Receipt', 'CRM Log');
  connect('CRM Log', 'Finish');
  connect('Finish', 'Result');
  return { name: 'Lead Follow-up: New Lead (synthetic demo)', nodes, connections, settings: { executionOrder: 'v1' }, active: false, pinData: {}, meta: { demo: 'synthetic-local-only', input_node: 'Synthetic Lead', input_envelope: 'lead' } };
}

export function buildSweep(now = sampleNow, port = 18995) {
  checkPort(port);
  const nodes = [
    manual,
    inline('Synthetic Clock', 'return [{ json: ' + JSON.stringify({ now }) + ' }];', [220, 0]),
    http('CRM Due Leads', port, '/crm/due', '={{ JSON.stringify({ now: $json.now }) }}', [440, 0]),
    code('Plan Reminders', 'plan-reminders.js', [660, 0]),
    gate('Needs Reminder?', 'send', [880, 0]),
    // One lead per pass. n8n's retry with "continue on fail" only checks the FIRST output item
    // of a node and then re-runs the whole node, so several leads in one HTTP node run would
    // not each get their own retries (see README, "What happened").
    { id: 'One Lead at a Time', name: 'One Lead at a Time', type: 'n8n-nodes-base.splitInBatches', typeVersion: 3, position: [1100, 0], parameters: { batchSize: 1, options: {} } },
    http('Send Reminder', port, '/mail/send', '={{ JSON.stringify($json.mail) }}', [1320, 100]),
    code('Validate Reminder Receipt', 'validate-reminder-receipt.js', [1540, 100]),
    http('CRM Log Reminder', port, '/crm/log', '={{ JSON.stringify($json.log) }}', [1760, 100]),
    code('Finish Reminder', 'finish-reminder.js', [1980, 100]),
    inline('Result', RESULT_CODE, [2200, 300]),
  ];
  const { connections, connect } = wire();
  connect('Manual Start', 'Synthetic Clock');
  connect('Synthetic Clock', 'CRM Due Leads');
  connect('CRM Due Leads', 'Plan Reminders');
  connect('Plan Reminders', 'Needs Reminder?');
  connect('Needs Reminder?', 'One Lead at a Time', 0);
  connect('Needs Reminder?', 'Result', 1);
  connect('One Lead at a Time', 'Result', 0); // "done": every finished lead
  connect('One Lead at a Time', 'Send Reminder', 1); // "loop": the next single lead
  connect('Send Reminder', 'Validate Reminder Receipt');
  connect('Validate Reminder Receipt', 'CRM Log Reminder');
  connect('CRM Log Reminder', 'Finish Reminder');
  connect('Finish Reminder', 'One Lead at a Time');
  return { name: 'Lead Follow-up: Reminder Sweep (synthetic demo)', nodes, connections, settings: { executionOrder: 'v1' }, active: false, pinData: {}, meta: { demo: 'synthetic-local-only', input_node: 'Synthetic Clock' } };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  fs.mkdirSync(path.join(root, 'workflows'), { recursive: true });
  fs.writeFileSync(path.join(root, 'workflows', 'new-lead.json'), JSON.stringify(buildNewLead(), null, 2) + '\n');
  fs.writeFileSync(path.join(root, 'workflows', 'follow-up-sweep.json'), JSON.stringify(buildSweep(), null, 2) + '\n');
  console.log('built workflows/new-lead.json and workflows/follow-up-sweep.json');
}
