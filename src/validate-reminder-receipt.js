// Validate Reminder Receipt: one outcome per lead (sent / failed / unknown), same rules as the first email.
const RECEIPT_KEYS = ['schema_version', 'status', 'message_id', 'idempotency_key', 'lead_id', 'to', 'accepted_at'];
return $input.all().map((item, index) => {
  const planned = $('Plan Reminders').itemMatching(index).json;
  const { lead, mail } = planned;
  const res = item.json;
  let outcome;
  let detail;
  let messageId = null;
  if (res.error) {
    const status = res.error.status;
    if (status === 503 || status === 429) { outcome = 'failed'; detail = 'http_' + status + '_not_accepted'; }
    else if (status === 409) { outcome = 'unknown'; detail = 'http_409_key_already_used'; }
    else if (typeof status === 'number' && status >= 400 && status < 500) { outcome = 'failed'; detail = 'http_' + status + '_refused'; }
    else if (typeof status === 'number') { outcome = 'unknown'; detail = 'http_' + status; }
    else { outcome = 'unknown'; detail = ['ECONNABORTED', 'ETIMEDOUT'].includes(res.error.code) || /timeout/i.test(res.error.message || '') ? 'timeout_no_receipt' : 'no_receipt'; }
  } else if (res.statusCode !== 200) {
    outcome = 'unknown'; detail = 'unexpected_http_' + res.statusCode;
  } else {
    const r = res.body;
    const problems = [];
    if (!r || typeof r !== 'object' || Array.isArray(r)) problems.push('receipt_not_an_object');
    else {
      if (Object.keys(r).length !== RECEIPT_KEYS.length || !RECEIPT_KEYS.every(k => Object.hasOwn(r, k))) problems.push('receipt_fields');
      if (r.status !== 'accepted') problems.push('receipt_status');
      if (r.idempotency_key !== mail.idempotency_key) problems.push('receipt_idempotency_key');
      if (r.lead_id !== lead.lead_id) problems.push('receipt_lead_id');
      if (r.to !== mail.to) problems.push('receipt_recipient');
      if (typeof r.message_id !== 'string' || !/^msg-[0-9a-f]{16}$/.test(r.message_id)) problems.push('receipt_message_id');
    }
    if (problems.length) { outcome = 'unknown'; detail = 'receipt_mismatch:' + problems.join(','); }
    else { outcome = 'sent'; detail = 'receipt_ok'; messageId = r.message_id; }
  }
  const log = {
    event_id: lead.lead_id + '-reminder-1-' + outcome,
    lead_id: lead.lead_id,
    event: 'reminder_' + outcome,
    state: outcome,
    message_id: messageId,
    follow_up_due_at: null,
    needs_manual_follow_up: outcome !== 'sent',
    detail,
  };
  return { json: { lead, outcome, detail, message_id: messageId, log }, pairedItem: { item: index } };
});
