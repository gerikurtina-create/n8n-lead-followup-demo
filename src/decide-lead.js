// Decide: reads the CRM lookup answer and decides whether this lead gets a first email.
const lead = $('Validate Lead').first().json.lead;
const res = $input.first().json;
const DAY = 24 * 60 * 60 * 1000;
const httpDetail = r => {
  if (!r.error) return 'http_' + r.statusCode;
  if (typeof r.error.status === 'number') return 'http_' + r.error.status;
  return ['ECONNABORTED', 'ETIMEDOUT'].includes(r.error.code) || /timeout/i.test(r.error.message || '') ? 'timeout' : (r.error.code || 'no_response');
};
const stop = result => [{ json: { ok: false, result: { schema_version: 1, lead_id: lead.lead_id, ...result } } }];

if (res.error || res.statusCode !== 200) return stop({ status: 'failed_crm', stage: 'lookup', detail: httpDetail(res), email_state: 'not_sent' });
const body = res.body;
const records = body && typeof body === 'object' && Array.isArray(body.leads) ? body.leads : null;
if (!records || records.some(r => !r || typeof r !== 'object' || typeof r.lead_id !== 'string')) return stop({ status: 'failed_crm', stage: 'lookup', detail: 'invalid_crm_response', email_state: 'not_sent' });
// The CRM must only return leads for the address we asked about.
if (records.some(r => r.email !== lead.email)) return stop({ status: 'failed_crm', stage: 'lookup', detail: 'crm_returned_other_email', email_state: 'not_sent' });

const same = records.find(r => r.lead_id === lead.lead_id);
if (same) {
  // The same lead was submitted before. Only a confirmed "failed" first email may be tried again.
  if (same.reply_state === 'sent') return stop({ status: 'already_handled', stage: 'decide', existing_lead_id: same.lead_id, email_state: 'sent_earlier' });
  if (same.reply_state !== 'failed') {
    return stop({ status: 'indeterminate', stage: 'decide', detail: same.reply_state === 'unknown' ? 'previous_email_outcome_unknown' : 'previous_email_outcome_not_recorded', email_state: 'unknown', needs_manual_follow_up: true });
  }
} else {
  const received = Date.parse(lead.received_at);
  const duplicate = records.find(r => r.stage === 'open' && Math.abs(received - Date.parse(r.received_at)) <= 30 * DAY);
  if (duplicate) return stop({ status: 'duplicate', stage: 'decide', existing_lead_id: duplicate.lead_id, email_state: 'not_sent' });
}

const reply = {
  idempotency_key: lead.lead_id + '-reply-1',
  lead_id: lead.lead_id,
  kind: 'first_reply',
  to: lead.email,
  subject: 'We received your message',
  text: 'Hi ' + lead.name + ',\n\nThank you for contacting us about ' + lead.company + '. We have your message and will answer in detail within one business day.\n\nBest regards,\nThe demo team',
};
return [{ json: { ok: true, lead, reply } }];
