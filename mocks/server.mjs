#!/usr/bin/env node
// Deterministic local CRM and mail services for the lead follow-up demo.
// Test fixture only: binds to 127.0.0.1, sends no real email, keeps all state in memory.
import http from 'node:http';
import crypto from 'node:crypto';

const requestedPort = process.argv[2] ?? '18995';
if (!/^\d+$/.test(requestedPort) || Number(requestedPort) < 1024 || Number(requestedPort) > 65535) {
  console.error('Usage: node mocks/server.mjs [port: 1024..65535]');
  process.exit(1);
}
const port = Number(requestedPort);
const host = '127.0.0.1';
const startedAt = new Date().toISOString();
const DELAY_MS = 1200;

const MAIL_FAULTS = new Set(['mail_503', 'mail_flaky_once', 'mail_timeout', 'mail_lost_ack', 'mail_lost_ack_once', 'mail_wrong_receipt']);
const CRM_FAULTS = new Set(['crm_503', 'crm_timeout', 'crm_log_503']);
const LEAD_FIELDS = ['lead_id', 'name', 'email', 'company', 'message', 'received_at'];
const MAIL_FIELDS = ['idempotency_key', 'lead_id', 'kind', 'to', 'subject', 'text'];
const LOG_FIELDS = ['event_id', 'lead_id', 'event', 'state', 'message_id', 'follow_up_due_at', 'needs_manual_follow_up', 'detail'];
const LOG_EVENTS = {
  first_reply_sent: ['reply_state', 'sent'], first_reply_failed: ['reply_state', 'failed'], first_reply_unknown: ['reply_state', 'unknown'],
  reminder_sent: ['reminder_state', 'sent'], reminder_failed: ['reminder_state', 'failed'], reminder_unknown: ['reminder_state', 'unknown'],
};
const LEAD_ID = /^lead-[a-z0-9-]{1,60}$/;
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;
// Recipients must be in the reserved .test domain: this mock never accepts a deliverable-looking address.
const TEST_RECIPIENT = /^[a-z0-9._%+-]{1,64}@([a-z0-9-]{1,63}\.)*[a-z0-9-]{1,63}\.test$/;

const exactKeys = (value, keys) => value !== null && typeof value === 'object' && !Array.isArray(value)
  && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
const canonical = value => JSON.stringify(value, (key, current) => (current !== null && typeof current === 'object' && !Array.isArray(current))
  ? Object.fromEntries(Object.keys(current).sort().map(name => [name, current[name]])) : current);
const clone = value => JSON.parse(JSON.stringify(value));
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const isoTime = value => typeof value === 'string' && ISO.test(value) && !Number.isNaN(Date.parse(value))
  && new Date(value).toISOString().replace(/\.\d{3}Z$/, 'Z') === value;
const nonEmpty = (value, max) => typeof value === 'string' && value.trim().length > 0 && value.length <= max;

let generation = 0;
let faults = [];          // [{ fault, lead_id|null }]
let leads = new Map();    // lead_id -> record
let crmEvents = [];       // ordered CRM event log
let eventIndex = new Map(); // event_id -> canonical payload
let outbox = [];          // every email the mail service actually accepted
let mailByKey = new Map(); // idempotency_key -> { canonical, receipt }
let attempts = [];        // every CRM and mail request (not test controls)

function findFault(service, path, leadId) {
  for (const item of faults) {
    if (item.lead_id && item.lead_id !== leadId) continue;
    if (service === 'mail' && MAIL_FAULTS.has(item.fault)) return item.fault;
    if (service === 'crm' && (item.fault === 'crm_503' || item.fault === 'crm_timeout')) return item.fault;
    if (service === 'crm' && item.fault === 'crm_log_503' && path === '/crm/log') return item.fault;
  }
  return null;
}

function beginAttempt(service, path, res) {
  const attempt = { attempt_id: attempts.length + 1, generation, service, path, key: null, ordinal: null, started_at: new Date().toISOString(), completed_at: null, status: null, fault: null, aborted: false, outcome: null };
  attempts.push(attempt);
  res.on('close', () => {
    if (res.writableFinished || attempt.generation !== generation || attempt.aborted) return;
    attempt.aborted = true;
    attempt.completed_at = new Date().toISOString();
  });
  return attempt;
}

function identify(attempt, key) {
  attempt.key = key;
  attempt.ordinal = attempts.filter(a => a.generation === attempt.generation && a.path === attempt.path && a.key === key).length;
}

const available = (res, attempt) => !res.destroyed && !res.writableEnded && !attempt?.aborted && (!attempt || attempt.generation === generation);

function reply(res, status, body, attempt) {
  if (!available(res, attempt)) return;
  if (attempt) attempt.status = status;
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
  if (attempt) res.once('finish', () => { attempt.completed_at = new Date().toISOString(); });
}

async function readBody(req) {
  let length = 0;
  let oversized = false;
  const chunks = [];
  for await (const chunk of req) {
    length += chunk.length;
    if (length > 65536) oversized = true;
    if (!oversized) chunks.push(chunk);
  }
  if (oversized) throw Object.assign(new Error('body_too_large'), { status: 413 });
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { throw Object.assign(new Error('invalid_json'), { status: 400 }); }
}

function newRecord(body) {
  return { lead_id: body.lead_id, name: body.name, email: body.email.toLowerCase(), company: body.company, message: body.message, received_at: body.received_at,
    stage: 'open', reply_state: 'pending', follow_up_due_at: null, reminder_state: 'none', customer_replied: false, meeting_booked: false,
    needs_manual_follow_up: false, created_at: new Date().toISOString() };
}

function leadProblems(body) {
  const problems = [];
  if (!exactKeys(body, LEAD_FIELDS)) problems.push('exact_lead_fields_required');
  if (typeof body?.lead_id !== 'string' || !LEAD_ID.test(body.lead_id)) problems.push('invalid_lead_id');
  for (const [field, max] of [['name', 100], ['company', 120], ['message', 5000]]) if (!nonEmpty(body?.[field], max)) problems.push('invalid_' + field);
  if (typeof body?.email !== 'string' || body.email.length > 254 || !body.email.includes('@')) problems.push('invalid_email');
  if (!isoTime(body?.received_at)) problems.push('invalid_received_at');
  return problems;
}

// ---------------- CRM ----------------
async function crm(path, body, res, attempt) {
  const leadId = typeof body?.lead_id === 'string' ? body.lead_id : null;
  identify(attempt, path === '/crm/lookup' ? (typeof body?.email === 'string' ? body.email.toLowerCase() : '__invalid__') : path === '/crm/due' ? '__sweep__' : (leadId ?? '__invalid__'));
  const fault = findFault('crm', path, leadId);
  attempt.fault = fault;
  if (fault === 'crm_503' || fault === 'crm_log_503') { attempt.outcome = 'unavailable'; reply(res, 503, { error: 'crm_unavailable' }, attempt); return; }
  if (fault === 'crm_timeout') { await pause(DELAY_MS); if (!available(res, attempt)) { attempt.outcome = 'abandoned_before_processing'; return; } }

  if (path === '/crm/lookup') {
    if (!exactKeys(body, ['email']) || typeof body.email !== 'string' || !body.email.includes('@')) { attempt.outcome = 'rejected'; reply(res, 400, { error: 'invalid_lookup' }, attempt); return; }
    const email = body.email.toLowerCase();
    attempt.outcome = 'lookup';
    reply(res, 200, { email, leads: [...leads.values()].filter(r => r.email === email).map(clone) }, attempt);
    return;
  }
  if (path === '/crm/leads') {
    const problems = leadProblems(body);
    if (problems.length) { attempt.outcome = 'rejected'; reply(res, 400, { error: 'invalid_lead', problems }, attempt); return; }
    const existing = leads.get(body.lead_id);
    if (existing) {
      const stored = Object.fromEntries(LEAD_FIELDS.map(k => [k, k === 'email' ? existing.email : existing[k]]));
      const incoming = { ...body, email: body.email.toLowerCase() };
      if (canonical(stored) !== canonical(incoming)) { attempt.outcome = 'conflict'; reply(res, 409, { error: 'lead_id_payload_conflict', lead_id: body.lead_id }, attempt); return; }
      attempt.outcome = 'replay';
      reply(res, 200, { created: false, lead: clone(existing) }, attempt);
      return;
    }
    const record = newRecord(body);
    leads.set(record.lead_id, record);
    crmEvents.push({ timestamp: new Date().toISOString(), event_id: record.lead_id + '-created', lead_id: record.lead_id, event: 'lead_created' });
    attempt.outcome = 'created';
    reply(res, 201, { created: true, lead: clone(record) }, attempt);
    return;
  }
  if (path === '/crm/log') {
    const spec = LOG_EVENTS[body?.event];
    const problems = [];
    if (!exactKeys(body, LOG_FIELDS)) problems.push('exact_log_fields_required');
    if (typeof body?.event_id !== 'string' || body.event_id.length > 120 || !body.event_id.startsWith(String(body?.lead_id) + '-')) problems.push('invalid_event_id');
    if (!spec) problems.push('unknown_event');
    else if (body.state !== spec[1]) problems.push('state_does_not_match_event');
    if (typeof body?.needs_manual_follow_up !== 'boolean') problems.push('invalid_needs_manual_follow_up');
    if (body?.event === 'first_reply_sent' ? !isoTime(body?.follow_up_due_at) : body?.follow_up_due_at !== null) problems.push('invalid_follow_up_due_at');
    if (problems.length) { attempt.outcome = 'rejected'; reply(res, 400, { error: 'invalid_log', problems }, attempt); return; }
    const record = leads.get(body.lead_id);
    if (!record) { attempt.outcome = 'unknown_lead'; reply(res, 404, { error: 'unknown_lead', lead_id: body.lead_id }, attempt); return; }
    const serialized = canonical(body);
    if (eventIndex.has(body.event_id)) {
      if (eventIndex.get(body.event_id) !== serialized) { attempt.outcome = 'conflict'; reply(res, 409, { error: 'event_id_payload_conflict', event_id: body.event_id }, attempt); return; }
      attempt.outcome = 'replay';
      reply(res, 200, { logged: false, lead: clone(record) }, attempt);
      return;
    }
    eventIndex.set(body.event_id, serialized);
    record[spec[0]] = spec[1];
    if (body.event === 'first_reply_sent') record.follow_up_due_at = body.follow_up_due_at;
    record.needs_manual_follow_up = body.needs_manual_follow_up;
    crmEvents.push({ timestamp: new Date().toISOString(), ...clone(body) });
    attempt.outcome = 'logged';
    reply(res, 200, { logged: true, lead: clone(record) }, attempt);
    return;
  }
  if (path === '/crm/due') {
    if (!exactKeys(body, ['now']) || !isoTime(body.now)) { attempt.outcome = 'rejected'; reply(res, 400, { error: 'invalid_now' }, attempt); return; }
    const now = Date.parse(body.now);
    // Open leads whose first reply went out, whose follow-up date has passed, and that were not reminded yet
    // (a failed reminder is retried, an unknown one is left for a person). Replied / meeting leads are
    // deliberately NOT filtered here: the workflow itself must decide to skip them.
    const due = [...leads.values()].filter(r => r.stage === 'open' && r.reply_state === 'sent' && r.follow_up_due_at !== null
      && Date.parse(r.follow_up_due_at) <= now && ['none', 'failed'].includes(r.reminder_state));
    attempt.outcome = 'due_list';
    reply(res, 200, { now: body.now, leads: due.map(clone) }, attempt);
  }
}

// ---------------- Mail ----------------
function mailProblems(body) {
  const problems = [];
  if (!exactKeys(body, MAIL_FIELDS)) problems.push('exact_mail_fields_required');
  if (typeof body?.lead_id !== 'string' || !LEAD_ID.test(body.lead_id)) problems.push('invalid_lead_id');
  if (!['first_reply', 'reminder'].includes(body?.kind)) problems.push('invalid_kind');
  else if (body.idempotency_key !== body.lead_id + (body.kind === 'first_reply' ? '-reply-1' : '-reminder-1')) problems.push('invalid_idempotency_key');
  if (!nonEmpty(body?.subject, 200)) problems.push('invalid_subject');
  if (!nonEmpty(body?.text, 10000)) problems.push('invalid_text');
  return problems;
}

async function mail(body, res, attempt) {
  const key = typeof body?.idempotency_key === 'string' ? body.idempotency_key : '__invalid__';
  identify(attempt, key);
  const problems = mailProblems(body);
  if (problems.length) { attempt.outcome = 'rejected'; reply(res, 400, { error: 'invalid_mail', problems }, attempt); return; }
  if (typeof body.to !== 'string' || !TEST_RECIPIENT.test(body.to)) { attempt.outcome = 'recipient_refused'; reply(res, 422, { error: 'recipient_not_allowed_in_demo' }, attempt); return; }
  const fault = findFault('mail', '/mail/send', body.lead_id);
  attempt.fault = fault;
  // 503 is this service's documented "not accepted, nothing sent" answer.
  if (fault === 'mail_503' || (fault === 'mail_flaky_once' && attempt.ordinal === 1)) { attempt.outcome = 'unavailable'; reply(res, 503, { error: 'mail_unavailable_not_accepted' }, attempt); return; }
  if (fault === 'mail_timeout') {
    // Hang before accepting. If the client has gone when the delay ends, nothing is sent.
    await pause(DELAY_MS);
    if (!available(res, attempt)) { attempt.outcome = 'abandoned_before_accept'; return; }
  }
  const serialized = canonical(body);
  let entry = mailByKey.get(key);
  if (entry && entry.canonical !== serialized) { attempt.outcome = 'key_conflict'; reply(res, 409, { error: 'idempotency_key_reused_with_different_body', idempotency_key: key }, attempt); return; }
  if (entry) attempt.outcome = 'replay_original_receipt';
  else {
    const acceptedAt = new Date().toISOString();
    const receipt = { schema_version: 1, status: 'accepted', message_id: 'msg-' + crypto.createHash('sha256').update(key).digest('hex').slice(0, 16), idempotency_key: key, lead_id: body.lead_id, to: body.to, accepted_at: acceptedAt };
    entry = { canonical: serialized, receipt };
    mailByKey.set(key, entry);
    outbox.push({ message_id: receipt.message_id, accepted_at: acceptedAt, ...clone(body) });
    attempt.outcome = 'accepted_and_sent';
  }
  if (fault === 'mail_lost_ack' || (fault === 'mail_lost_ack_once' && attempt.ordinal === 1)) {
    // Already accepted (and sent). The acknowledgement arrives too late for the client.
    await pause(DELAY_MS);
    if (!available(res, attempt)) return;
  }
  const receipt = clone(entry.receipt);
  if (fault === 'mail_wrong_receipt') {
    receipt.lead_id = 'lead-someone-else';
    receipt.idempotency_key = 'lead-someone-else' + (body.kind === 'first_reply' ? '-reply-1' : '-reminder-1');
    receipt.message_id = 'msg-' + crypto.createHash('sha256').update(receipt.idempotency_key).digest('hex').slice(0, 16);
  }
  reply(res, 200, receipt, attempt);
}

// ---------------- Test controls ----------------
function setControl(body) {
  if (!exactKeys(body, ['faults']) || !Array.isArray(body.faults)) return { error: 'control_requires_faults_array' };
  const next = [];
  for (const item of body.faults) {
    if (item === null || typeof item !== 'object' || Array.isArray(item) || !Object.hasOwn(item, 'fault')
      || Object.keys(item).some(k => !['fault', 'lead_id'].includes(k))) return { error: 'invalid_fault_entry' };
    if (!MAIL_FAULTS.has(item.fault) && !CRM_FAULTS.has(item.fault)) return { error: 'unknown_fault', fault: item.fault };
    if (item.lead_id !== undefined && item.lead_id !== null && !LEAD_ID.test(item.lead_id)) return { error: 'invalid_fault_lead_id' };
    next.push({ fault: item.fault, lead_id: item.lead_id ?? null });
  }
  faults = next;
  return { schema_version: 1, faults };
}

function seed(body) {
  const fields = [...LEAD_FIELDS, 'stage', 'reply_state', 'follow_up_due_at', 'reminder_state', 'customer_replied', 'meeting_booked'];
  if (body === null || typeof body !== 'object' || Object.keys(body).some(k => !fields.includes(k))) return { error: 'invalid_seed_fields' };
  const base = Object.fromEntries(LEAD_FIELDS.map(k => [k, body[k]]));
  const problems = leadProblems(base);
  if (problems.length) return { error: 'invalid_seed_lead', problems };
  if (leads.has(body.lead_id)) return { error: 'seed_lead_exists' };
  const record = { ...newRecord(base), ...Object.fromEntries(Object.entries(body).filter(([k]) => !LEAD_FIELDS.includes(k))), seeded: true };
  leads.set(record.lead_id, record);
  crmEvents.push({ timestamp: new Date().toISOString(), event_id: record.lead_id + '-seeded', lead_id: record.lead_id, event: 'test_seed' });
  return { schema_version: 1, lead: clone(record) };
}

function mark(body) {
  const allowed = ['lead_id', 'customer_replied', 'meeting_booked', 'stage'];
  if (body === null || typeof body !== 'object' || Object.keys(body).some(k => !allowed.includes(k))) return { error: 'invalid_mark_fields' };
  const record = leads.get(body.lead_id);
  if (!record) return { error: 'unknown_lead' };
  for (const k of ['customer_replied', 'meeting_booked']) if (Object.hasOwn(body, k)) record[k] = body[k] === true;
  if (Object.hasOwn(body, 'stage')) { if (!['open', 'closed'].includes(body.stage)) return { error: 'invalid_stage' }; record.stage = body.stage; }
  crmEvents.push({ timestamp: new Date().toISOString(), event_id: record.lead_id + '-mark-' + crmEvents.length, lead_id: record.lead_id, event: 'test_mark', changes: clone(body) });
  return { schema_version: 1, lead: clone(record) };
}

function snapshot() {
  const current = attempts.filter(a => a.generation === generation);
  const byKey = service => {
    const out = Object.create(null);
    for (const a of current) if (a.service === service) { const k = service === 'crm' ? a.path + ' ' + a.key : a.key; out[k] = (out[k] ?? 0) + 1; }
    return { ...out };
  };
  return {
    schema_version: 1, started_at: startedAt, generation, faults: clone(faults),
    mail: { sent: clone(outbox), attempts: clone(current.filter(a => a.service === 'mail')), attempts_by_key: byKey('mail') },
    crm: { leads: Object.fromEntries([...leads].map(([k, v]) => [k, clone(v)])), events: clone(crmEvents), attempts: clone(current.filter(a => a.service === 'crm')), attempts_by_key: byKey('crm') },
  };
}

const SERVICE_ROUTES = ['/crm/lookup', '/crm/leads', '/crm/log', '/crm/due', '/mail/send'];
const CONTROL_ROUTES = ['/control', '/reset', '/crm/seed', '/crm/mark'];

const server = http.createServer(async (req, res) => {
  const path = req.url?.split('?')[0];
  if (req.method === 'GET' && path === '/health') { reply(res, 200, { schema_version: 1, status: 'ok', host, port, source: 'deterministic-local-stub' }); return; }
  if (req.method === 'GET' && path === '/audit') { reply(res, 200, snapshot()); return; }
  if (req.method !== 'POST' || (!SERVICE_ROUTES.includes(path) && !CONTROL_ROUTES.includes(path))) { reply(res, 404, { error: 'unknown_route' }); return; }
  const attempt = SERVICE_ROUTES.includes(path) ? beginAttempt(path === '/mail/send' ? 'mail' : 'crm', path, res) : null;
  try {
    const body = await readBody(req);
    if (attempt && !available(res, attempt)) return;
    if (path === '/reset') {
      if (!exactKeys(body, [])) { reply(res, 400, { error: 'reset_requires_empty_object' }); return; }
      generation += 1;
      faults = []; leads = new Map(); crmEvents = []; eventIndex = new Map(); outbox = []; mailByKey = new Map(); attempts = [];
      reply(res, 200, { schema_version: 1, status: 'reset', generation });
    } else if (path === '/control') { const r = setControl(body); reply(res, r.error ? 400 : 200, r); }
    else if (path === '/crm/seed') { const r = seed(body); reply(res, r.error ? 400 : 200, r); }
    else if (path === '/crm/mark') { const r = mark(body); reply(res, r.error ? 400 : 200, r); }
    else if (path === '/mail/send') await mail(body, res, attempt);
    else await crm(path, body, res, attempt);
  } catch (error) {
    if (attempt) attempt.outcome = 'request_error';
    reply(res, error.status ?? 500, { error: error.status ? error.message : 'internal_stub_error' }, attempt);
  }
});
server.listen(port, host, () => console.log(JSON.stringify({ status: 'listening', host, port, pid: process.pid, node: process.version, source: 'deterministic-local-stub' })));
server.on('error', error => { console.error(error.message); process.exitCode = 1; });
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => server.close(() => process.exit(0)));
