// Validate Lead: checks the incoming lead before anything is looked up, stored or sent.
const raw = $input.first().json.lead;
const FIELDS = ['lead_id', 'name', 'email', 'company', 'message', 'received_at'];
const LIMITS = { name: 100, company: 120, message: 5000 };
const LINK = /\bhttps?:\/\/|\bwww\./gi;
const violations = [];
const isObject = raw !== null && typeof raw === 'object' && !Array.isArray(raw);
const lead = isObject ? raw : {};
if (!isObject) violations.push('lead_must_be_an_object');

const present = key => Object.hasOwn(lead, key) && lead[key] !== null && !(typeof lead[key] === 'string' && lead[key].trim() === '');
for (const key of FIELDS) if (isObject && !present(key)) violations.push('missing_' + key);
const extra = Object.keys(lead).filter(key => !FIELDS.includes(key));
if (extra.length) violations.push('unexpected_fields');

const leadIdOk = typeof lead.lead_id === 'string' && /^lead-[a-z0-9-]{1,60}$/.test(lead.lead_id);
if (present('lead_id') && !leadIdOk) violations.push('invalid_lead_id');

for (const key of ['name', 'company', 'message']) {
  if (!present(key)) continue;
  const value = lead[key];
  if (typeof value !== 'string') { violations.push('invalid_' + key); continue; }
  if (value.trim().length > LIMITS[key]) violations.push(key + '_too_long');
  if (/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/.test(value)) violations.push('invalid_' + key);
}
if (typeof lead.name === 'string' && (lead.name.match(LINK) || []).length > 0) violations.push('link_in_name');
if (typeof lead.message === 'string' && (lead.message.match(LINK) || []).length >= 3) violations.push('spam_links');

// Strict email: one @, no spaces, no leading/trailing/double dots, real-looking domain labels and a 2-24 letter TLD.
let email = null;
if (present('email')) {
  const candidate = typeof lead.email === 'string' ? lead.email.trim() : null;
  const local = '[A-Za-z0-9](?:[A-Za-z0-9._%+-]{0,62}[A-Za-z0-9])?';
  const label = '[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?';
  const strict = new RegExp('^' + local + '@(?:' + label + '\\.)+[A-Za-z]{2,24}$');
  if (candidate === null || candidate.length > 254 || candidate.includes('..') || candidate.split('@')[0].length > 64 || !strict.test(candidate)) violations.push('invalid_email');
  else email = candidate.toLowerCase();
}

// received_at must be a real UTC timestamp like 2026-11-02T09:15:00Z (no 30 February).
if (present('received_at')) {
  const value = lead.received_at;
  const ok = typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(value) && !Number.isNaN(Date.parse(value))
    && new Date(value).toISOString().replace(/\.\d{3}Z$/, 'Z') === value;
  if (!ok) violations.push('invalid_received_at');
}

if (violations.length) {
  return [{ json: { ok: false, result: { schema_version: 1, lead_id: leadIdOk ? lead.lead_id : null, status: 'rejected', stage: 'validate', violations } } }];
}
return [{ json: { ok: true, lead: { lead_id: lead.lead_id, name: lead.name.trim(), email, company: lead.company.trim(), message: lead.message.trim(), received_at: lead.received_at } } }];
