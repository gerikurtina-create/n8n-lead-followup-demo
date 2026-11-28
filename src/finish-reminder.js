// Finish Reminder: one exact result per lead, combining the reminder outcome and the CRM log answer.
const STATE = { sent: 'sent', failed: 'not_sent', unknown: 'unknown' };
return $input.all().map((item, index) => {
  const m = $('Validate Reminder Receipt').itemMatching(index).json;
  const res = item.json;
  const record = !res.error && res.statusCode === 200 && res.body && typeof res.body === 'object' ? res.body.lead : null;
  const logged = !!record && record.lead_id === m.lead.lead_id && record.reminder_state === m.outcome;
  const base = { schema_version: 1, lead_id: m.lead.lead_id };
  let result;
  if (!logged) {
    const detail = res.error ? (typeof res.error.status === 'number' ? 'http_' + res.error.status : 'no_response') : (record ? 'crm_state_mismatch' : 'http_' + res.statusCode);
    result = { ...base, status: 'failed_crm', stage: 'log', detail, email_state: STATE[m.outcome], message_id: m.message_id, needs_manual_follow_up: true };
  } else if (m.outcome === 'sent') result = { ...base, status: 'reminded', message_id: m.message_id, email_state: 'sent' };
  else if (m.outcome === 'failed') result = { ...base, status: 'failed_to_send', stage: 'send', detail: m.detail, email_state: 'not_sent', needs_manual_follow_up: true };
  else result = { ...base, status: 'indeterminate', stage: 'send', detail: m.detail, email_state: 'unknown', needs_manual_follow_up: true };
  return { json: { result }, pairedItem: { item: index } };
});
