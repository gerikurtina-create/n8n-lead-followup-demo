// Check CRM Record: the lead must be stored before anyone is emailed.
const { lead, reply } = $('Decide').first().json;
const res = $input.first().json;
const httpDetail = r => {
  if (!r.error) return 'http_' + r.statusCode;
  if (typeof r.error.status === 'number') return 'http_' + r.error.status;
  return ['ECONNABORTED', 'ETIMEDOUT'].includes(r.error.code) || /timeout/i.test(r.error.message || '') ? 'timeout' : (r.error.code || 'no_response');
};
const fail = detail => [{ json: { ok: false, result: { schema_version: 1, lead_id: lead.lead_id, status: 'failed_crm', stage: 'create', detail, email_state: 'not_sent' } } }];

if (res.error || ![200, 201].includes(res.statusCode)) return fail(httpDetail(res));
const record = res.body && typeof res.body === 'object' ? res.body.lead : null;
if (!record || record.lead_id !== lead.lead_id || record.email !== lead.email) return fail('crm_record_mismatch');
return [{ json: { ok: true, lead, reply } }];
