// Finish: combines the mail outcome with the CRM log answer into one exact result.
const mail = $('Validate Mail Receipt').first().json;
const res = $input.first().json;
const STATE = { sent: 'sent', failed: 'not_sent', unknown: 'unknown' };
const record = !res.error && res.statusCode === 200 && res.body && typeof res.body === 'object' ? res.body.lead : null;
const logged = !!record && record.lead_id === mail.lead.lead_id && record.reply_state === mail.outcome;
const base = { schema_version: 1, lead_id: mail.lead.lead_id };

if (!logged) {
  // The email outcome is known to us but the CRM does not have it: follow-ups will not be scheduled.
  const detail = res.error ? (typeof res.error.status === 'number' ? 'http_' + res.error.status : 'no_response') : (record ? 'crm_state_mismatch' : 'http_' + res.statusCode);
  return [{ json: { result: { ...base, status: 'failed_crm', stage: 'log', detail, email_state: STATE[mail.outcome], message_id: mail.message_id, needs_manual_follow_up: true } } }];
}
if (mail.outcome === 'sent') {
  return [{ json: { result: { ...base, status: 'replied_sent', message_id: mail.message_id, follow_up_due_at: mail.follow_up_due_at, email_state: 'sent' } } }];
}
if (mail.outcome === 'failed') {
  return [{ json: { result: { ...base, status: 'failed_to_send', stage: 'send', detail: mail.detail, email_state: 'not_sent', needs_manual_follow_up: true } } }];
}
return [{ json: { result: { ...base, status: 'indeterminate', stage: 'send', detail: mail.detail, email_state: 'unknown', needs_manual_follow_up: true } } }];
