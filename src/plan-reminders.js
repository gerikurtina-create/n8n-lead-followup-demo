// Plan Reminders: checks the CRM due list and decides, lead by lead, who gets a reminder.
// The CRM returns open leads whose follow-up date has passed. The workflow itself skips
// leads that replied or booked a meeting, and re-checks the date instead of trusting the list.
const now = $('Synthetic Clock').first().json.now;
const res = $input.first().json;
const done = result => ({ json: { send: false, result: { schema_version: 1, ...result } } });
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;
const validTime = v => typeof v === 'string' && ISO.test(v) && !Number.isNaN(Date.parse(v)) && new Date(v).toISOString().replace(/\.\d{3}Z$/, 'Z') === v;

if (!validTime(now)) return [done({ lead_id: null, status: 'rejected', stage: 'clock', detail: 'invalid_now' })];
if (res.error || res.statusCode !== 200) {
  const detail = res.error ? (typeof res.error.status === 'number' ? 'http_' + res.error.status : 'no_response') : 'http_' + res.statusCode;
  return [done({ lead_id: null, status: 'failed_crm', stage: 'due_list', detail })];
}
const records = res.body && typeof res.body === 'object' && Array.isArray(res.body.leads) ? res.body.leads : null;
if (!records || records.some(r => !r || typeof r !== 'object' || typeof r.lead_id !== 'string' || !/^lead-[a-z0-9-]{1,60}$/.test(r.lead_id))) {
  return [done({ lead_id: null, status: 'failed_crm', stage: 'due_list', detail: 'invalid_crm_response' })];
}
if (records.length === 0) return [done({ lead_id: null, status: 'nothing_due', stage: 'plan', now })];

const items = [];
const seen = new Set();
for (const lead of records) {
  if (seen.has(lead.lead_id)) continue; // never plan two reminders for one lead in one sweep
  seen.add(lead.lead_id);
  const skip = status => items.push(done({ lead_id: lead.lead_id, status, stage: 'plan' }));
  if (lead.customer_replied === true) { skip('skipped_replied'); continue; }
  if (lead.meeting_booked === true) { skip('skipped_meeting'); continue; }
  if (lead.stage !== 'open') { skip('skipped_closed'); continue; }
  if (lead.reply_state !== 'sent') { skip('skipped_no_first_reply'); continue; }
  if (lead.reminder_state === 'sent') { skip('skipped_already_reminded'); continue; }
  if (lead.reminder_state === 'unknown') { skip('skipped_needs_manual_check'); continue; }
  if (!validTime(lead.follow_up_due_at) || Date.parse(lead.follow_up_due_at) > Date.parse(now)) { skip('skipped_not_due'); continue; }
  items.push({ json: { send: true, lead: { lead_id: lead.lead_id, name: lead.name, email: lead.email, company: lead.company }, mail: {
    idempotency_key: lead.lead_id + '-reminder-1',
    lead_id: lead.lead_id,
    kind: 'reminder',
    to: lead.email,
    subject: 'Following up on your message',
    text: 'Hi ' + lead.name + ',\n\nWe wrote to you a couple of days ago about ' + lead.company + '. If it helps, just reply to this email with a good time to talk.\n\nBest regards,\nThe demo team',
  } } });
}
return items;
