"""Test cases for the lead follow-up demo. Every case runs the real n8n CLI and checks
both the workflow Result and the mock audit (what was actually sent and stored)."""
from pathlib import Path
import time
from engine_case import http, run_case, save_json

REMOVE = object()
SETTLE_SECONDS = 1.5  # let delayed mock handlers (1200 ms) finish before reading the audit
MESSAGE = 'Hello, we would like a quote for monthly maintenance at 12 sites. Can we talk next week?'


def lead_input(slug, **changes):
    lead = {'lead_id': f'lead-{slug}', 'name': 'Ada Example', 'email': f'{slug}@example.test', 'company': 'Example Plumbing Ltd',
            'message': MESSAGE, 'received_at': '2026-11-02T09:15:00Z'}
    for key, value in changes.items():
        if value is REMOVE:
            lead.pop(key)
        else:
            lead[key] = value
    return lead


def seed_record(slug, **extra):
    record = {'lead_id': f'lead-{slug}', 'name': 'Bea Example', 'email': f'{slug}@example.test', 'company': 'Example Bakery',
              'message': MESSAGE, 'received_at': '2026-11-02T09:00:00Z'}
    record.update(extra)
    return record


# ---------- audit helpers ----------
def sent(audit, lead_id=None, kind=None):
    return [m for m in audit['mail']['sent'] if (lead_id is None or m['lead_id'] == lead_id) and (kind is None or m['kind'] == kind)]


def mail_attempts(audit, key):
    return audit['mail']['attempts_by_key'].get(key, 0)


def crm_attempts(audit, path, key=None):
    return sum(1 for a in audit['crm']['attempts'] if a['path'] == path and (key is None or a['key'] == key))


def record(audit, lead_id):
    return audit['crm']['leads'].get(lead_id)


def events(audit, lead_id, event=None):
    return [e for e in audit['crm']['events'] if e['lead_id'] == lead_id and (event is None or e['event'] == event)]


class Context:
    def __init__(self, out, state, port, broker_port):
        self.out, self.state, self.port, self.broker_port = Path(out), Path(state), port, broker_port
        self.executions = 0
        self.case = None
        self.step = 0

    def begin(self, name):
        self.case, self.step = name, 0
        http(self.port, '/reset', {})

    def faults(self, *items):
        http(self.port, '/control', {'faults': [dict(item) for item in items]})

    def seed(self, rec):
        http(self.port, '/crm/seed', rec)

    def mark(self, lead_id, **changes):
        http(self.port, '/crm/mark', {'lead_id': lead_id, **changes})

    def _run(self, kind, injected, label, settle):
        self.step += 1
        out_dir = self.out / 'cases' / self.case / f'{self.step:02d}-{label}'
        results, nodes_run = run_case(kind, injected, out_dir, self.state, self.port, self.broker_port)
        self.executions += 1
        if settle:
            time.sleep(SETTLE_SECONDS)
        return results, nodes_run

    def lead(self, lead, label='run', settle=False):
        results, _ = self._run('new_lead', lead, label, settle)
        if len(results) != 1:
            raise RuntimeError(f'New Lead must return exactly one result, got {len(results)}')
        return results[0]

    def sweep(self, now, label='sweep', settle=False):
        results, nodes_run = self._run('sweep', now, label, settle)
        return results, nodes_run

    def audit(self):
        return http(self.port, '/audit')


# ---------- cases ----------
CASES = []


def case(name, group, summary):
    def register(fn):
        CASES.append({'name': name, 'group': group, 'summary': summary, 'fn': fn})
        return fn
    return register


@case('normal_lead', '1', 'Normal lead gets one first email and a follow-up date')
def normal_lead(ctx):
    lead = lead_input('normal')
    r = ctx.lead(lead)
    a = ctx.audit()
    mails = sent(a, lead['lead_id'])
    rec = record(a, lead['lead_id'])
    return {'result': r}, {
        'status_replied_sent': r['status'] == 'replied_sent',
        'exact_result_fields': sorted(r) == sorted(['schema_version', 'lead_id', 'status', 'message_id', 'follow_up_due_at', 'email_state']),
        'follow_up_due_is_received_plus_2_days': r.get('follow_up_due_at') == '2026-11-04T09:15:00Z',
        'exactly_one_email_sent': len(mails) == 1,
        'email_is_first_reply_to_lead': len(mails) == 1 and mails[0]['kind'] == 'first_reply' and mails[0]['to'] == 'normal@example.test' and mails[0]['idempotency_key'] == 'lead-normal-reply-1',
        'one_mail_attempt': mail_attempts(a, 'lead-normal-reply-1') == 1,
        'result_message_id_matches_outbox': len(mails) == 1 and r.get('message_id') == mails[0]['message_id'],
        'crm_reply_state_sent': rec is not None and rec['reply_state'] == 'sent',
        'crm_has_follow_up_due_at': rec is not None and rec['follow_up_due_at'] == '2026-11-04T09:15:00Z',
        'crm_no_manual_flag': rec is not None and rec['needs_manual_follow_up'] is False,
        'crm_logged_first_reply_sent': len(events(a, lead['lead_id'], 'first_reply_sent')) == 1,
    }


def rejection_case(name, lead, violation):
    @case(name, '2', f'Rejected: {violation}')
    def run(ctx):
        r = ctx.lead(lead)
        a = ctx.audit()
        valid_id = isinstance(lead, dict) and isinstance(lead.get('lead_id'), str) and lead['lead_id'].startswith('lead-')
        return {'result': r}, {
            'status_rejected': r['status'] == 'rejected',
            'expected_violation': violation in r.get('violations', []),
            'lead_id_reported': r.get('lead_id') == (lead['lead_id'] if valid_id else None),
            'zero_emails_sent': len(a['mail']['sent']) == 0,
            'zero_mail_calls': len(a['mail']['attempts']) == 0,
            'nothing_stored_in_crm': len(a['crm']['leads']) == 0 and len(a['crm']['events']) == 0,
            'zero_crm_calls': len(a['crm']['attempts']) == 0,
        }
    return run


LINKS3 = 'Cheap offer https://a.example.test and https://b.example.test and www.c.example.test'
for _name, _lead, _violation in [
    ('reject_email_double_at', lead_input('bad-email-1', email='ada@@example.test'), 'invalid_email'),
    ('reject_email_no_tld', lead_input('bad-email-2', email='ada@example'), 'invalid_email'),
    ('reject_email_with_space', lead_input('bad-email-3', email='ada smith@example.test'), 'invalid_email'),
    ('reject_email_double_dot', lead_input('bad-email-4', email='ada..smith@example.test'), 'invalid_email'),
    ('reject_missing_name', lead_input('no-name', name=REMOVE), 'missing_name'),
    ('reject_blank_name', lead_input('blank-name', name='   '), 'missing_name'),
    ('reject_null_input', None, 'lead_must_be_an_object'),
    ('reject_empty_object', {}, 'missing_lead_id'),
    ('reject_array_input', [], 'lead_must_be_an_object'),
    ('reject_message_too_long', lead_input('long-message', message='x' * 5001), 'message_too_long'),
    ('reject_spam_three_links', lead_input('spam', message=LINKS3), 'spam_links'),
    ('reject_link_in_name', lead_input('name-link', name='Win at https://spam.example.test'), 'link_in_name'),
    ('reject_impossible_date', lead_input('bad-date', received_at='2026-02-30T10:00:00Z'), 'invalid_received_at'),
    ('reject_unexpected_field', lead_input('extra-field', utm_source='synthetic'), 'unexpected_fields'),
]:
    rejection_case(_name, _lead, _violation)


def acceptance_case(name, lead, expected_to):
    @case(name, '2', 'Boundary that must NOT be rejected')
    def run(ctx):
        r = ctx.lead(lead)
        a = ctx.audit()
        mails = sent(a, lead['lead_id'])
        return {'result': r}, {
            'status_replied_sent': r['status'] == 'replied_sent',
            'exactly_one_email_sent': len(mails) == 1,
            'recipient_normalized': len(mails) == 1 and mails[0]['to'] == expected_to,
        }
    return run


acceptance_case('accept_message_exactly_5000', lead_input('msg-5000', message='y' * 5000), 'msg-5000@example.test')
acceptance_case('accept_two_links', lead_input('two-links', message='See https://a.example.test and https://b.example.test please'), 'two-links@example.test')
acceptance_case('accept_mixed_case_email', lead_input('mixed-case', email='  Mixed.Case@Example.TEST '), 'mixed.case@example.test')
acceptance_case('accept_accented_name', lead_input('accented', name='Zoë Rodríguez-Müller'), 'accented@example.test')


@case('duplicate_open_lead_same_email', '3', 'Same email as an open lead from 5 days earlier: duplicate, no new email')
def duplicate_open(ctx):
    first = lead_input('dup-first', email='dup@example.test')
    second = lead_input('dup-second', email='DUP@Example.test', received_at='2026-11-07T10:00:00Z', message='Me again, any news on the quote?')
    r1 = ctx.lead(first, 'first')
    r2 = ctx.lead(second, 'second')
    a = ctx.audit()
    return {'results': [r1, r2]}, {
        'first_replied_sent': r1['status'] == 'replied_sent',
        'second_status_duplicate': r2['status'] == 'duplicate',
        'second_points_to_existing_lead': r2.get('existing_lead_id') == 'lead-dup-first',
        'only_one_email_total': len(a['mail']['sent']) == 1 and a['mail']['sent'][0]['lead_id'] == 'lead-dup-first',
        'no_mail_call_for_duplicate': mail_attempts(a, 'lead-dup-second-reply-1') == 0,
        'duplicate_not_stored': record(a, 'lead-dup-second') is None and list(a['crm']['leads']) == ['lead-dup-first'],
    }


@case('duplicate_boundary_30_days', '3', 'Open lead with the same email exactly 30 days earlier still counts as duplicate')
def duplicate_30(ctx):
    ctx.seed(seed_record('old-30', email='thirty@example.test', received_at='2026-10-03T09:15:00Z'))
    r = ctx.lead(lead_input('new-30', email='thirty@example.test'))
    a = ctx.audit()
    return {'result': r}, {
        'status_duplicate': r['status'] == 'duplicate',
        'zero_emails_sent': len(a['mail']['sent']) == 0,
        'not_stored': record(a, 'lead-new-30') is None,
    }


@case('not_duplicate_after_31_days', '3', 'Open lead with the same email 31 days earlier: treated as a new lead')
def not_duplicate_31(ctx):
    ctx.seed(seed_record('old-31', email='thirtyone@example.test', received_at='2026-10-02T09:15:00Z'))
    r = ctx.lead(lead_input('new-31', email='thirtyone@example.test'))
    a = ctx.audit()
    return {'result': r}, {
        'status_replied_sent': r['status'] == 'replied_sent',
        'exactly_one_email_sent': len(sent(a, 'lead-new-31')) == 1 and len(a['mail']['sent']) == 1,
    }


@case('not_duplicate_closed_lead', '3', 'Closed lead with the same email: treated as a new lead')
def not_duplicate_closed(ctx):
    ctx.seed(seed_record('old-closed', email='closed@example.test', received_at='2026-10-30T09:00:00Z', stage='closed'))
    r = ctx.lead(lead_input('after-closed', email='closed@example.test'))
    a = ctx.audit()
    return {'result': r}, {
        'status_replied_sent': r['status'] == 'replied_sent',
        'exactly_one_email_sent': len(sent(a, 'lead-after-closed')) == 1 and len(a['mail']['sent']) == 1,
    }


@case('same_lead_id_twice', '4', 'Same lead submitted twice: the second run sends nothing')
def same_twice(ctx):
    lead = lead_input('twice')
    r1 = ctx.lead(lead, 'first')
    r2 = ctx.lead(lead, 'second')
    a = ctx.audit()
    return {'results': [r1, r2]}, {
        'first_replied_sent': r1['status'] == 'replied_sent',
        'second_already_handled': r2['status'] == 'already_handled',
        'mail_ledger_shows_one_email': len(a['mail']['sent']) == 1,
        'second_run_made_no_mail_call': mail_attempts(a, 'lead-twice-reply-1') == 1,
        'one_crm_record': list(a['crm']['leads']) == ['lead-twice'],
        'one_crm_create_call': crm_attempts(a, '/crm/leads', 'lead-twice') == 1,
    }


@case('same_lead_id_changed_payload', '4', 'Same lead_id reused with a different email: CRM refuses (409), no email')
def same_id_changed(ctx):
    lead = lead_input('reused')
    r1 = ctx.lead(lead, 'first')
    changed = lead_input('reused', email='someone-else@example.test', message='A different request')
    r2 = ctx.lead(changed, 'changed')
    a = ctx.audit()
    rec = record(a, 'lead-reused')
    return {'results': [r1, r2], 'crm_create_calls': crm_attempts(a, '/crm/leads', 'lead-reused')}, {
        'first_replied_sent': r1['status'] == 'replied_sent',
        'second_failed_crm_at_create': r2['status'] == 'failed_crm' and r2.get('stage') == 'create' and r2.get('detail') == 'http_409',
        'still_one_email': len(a['mail']['sent']) == 1 and a['mail']['sent'][0]['to'] == 'reused@example.test',
        'crm_record_unchanged': rec is not None and rec['email'] == 'reused@example.test',
        # n8n's native retry repeats 4xx answers too: 1 create + 3 refused tries
        'create_409_tried_3_times': crm_attempts(a, '/crm/leads', 'lead-reused') == 4,
    }


@case('mail_flaky_once', '5', 'Mail answers 503 once, then OK: one email')
def mail_flaky(ctx):
    ctx.faults({'fault': 'mail_flaky_once'})
    r = ctx.lead(lead_input('flaky'))
    a = ctx.audit()
    return {'result': r}, {
        'status_replied_sent': r['status'] == 'replied_sent',
        'exactly_one_email_sent': len(a['mail']['sent']) == 1,
        'two_mail_attempts': mail_attempts(a, 'lead-flaky-reply-1') == 2,
        'crm_reply_state_sent': record(a, 'lead-flaky')['reply_state'] == 'sent',
    }


@case('mail_lost_ack_once', '5', 'Mail sends but the first receipt is lost: retry gets the original receipt, one email')
def mail_lost_once(ctx):
    ctx.faults({'fault': 'mail_lost_ack_once'})
    r = ctx.lead(lead_input('lost-once'), settle=True)
    a = ctx.audit()
    return {'result': r}, {
        'status_replied_sent': r['status'] == 'replied_sent',
        'exactly_one_email_sent': len(a['mail']['sent']) == 1,
        'two_mail_attempts': mail_attempts(a, 'lead-lost-once-reply-1') == 2,
        'retry_was_a_replay': [x['outcome'] for x in a['mail']['attempts']] == ['accepted_and_sent', 'replay_original_receipt'],
    }


@case('mail_down', '6', 'Mail returns 503 every time: failed_to_send, CRM flags manual follow-up, 3 tries')
def mail_down(ctx):
    ctx.faults({'fault': 'mail_503'})
    r = ctx.lead(lead_input('mail-down'))
    a = ctx.audit()
    rec = record(a, 'lead-mail-down')
    return {'result': r}, {
        'status_failed_to_send': r['status'] == 'failed_to_send',
        'zero_emails_sent': len(a['mail']['sent']) == 0,
        'retries_capped_at_3': mail_attempts(a, 'lead-mail-down-reply-1') == 3,
        'crm_reply_state_failed': rec['reply_state'] == 'failed',
        'crm_manual_follow_up_flag': rec['needs_manual_follow_up'] is True,
        'no_follow_up_date': rec['follow_up_due_at'] is None,
    }


@case('mail_down_then_rerun', '6', 'After a mail outage, re-running the same lead sends it once')
def mail_down_rerun(ctx):
    lead = lead_input('mail-back')
    ctx.faults({'fault': 'mail_503'})
    r1 = ctx.lead(lead, 'outage')
    ctx.faults()
    r2 = ctx.lead(lead, 'rerun')
    a = ctx.audit()
    rec = record(a, 'lead-mail-back')
    return {'results': [r1, r2]}, {
        'first_failed_to_send': r1['status'] == 'failed_to_send',
        'rerun_replied_sent': r2['status'] == 'replied_sent',
        'exactly_one_email_sent': len(a['mail']['sent']) == 1,
        'crm_now_sent_with_follow_up': rec['reply_state'] == 'sent' and rec['follow_up_due_at'] == '2026-11-04T09:15:00Z',
    }


def indeterminate_case(name, fault, expected_sent, expected_attempts, summary):
    @case(name, '7', summary)
    def run(ctx):
        lead = lead_input(name.replace('_', '-'))
        key = lead['lead_id'] + '-reply-1'
        ctx.faults({'fault': fault})
        r1 = ctx.lead(lead, 'first', settle=True)
        a1 = ctx.audit()
        ctx.faults()
        r2 = ctx.lead(lead, 'rerun', settle=True)
        a2 = ctx.audit()
        rec = record(a2, lead['lead_id'])
        return {'results': [r1, r2], 'emails_actually_sent': len(a2['mail']['sent'])}, {
            'status_indeterminate': r1['status'] == 'indeterminate',
            'email_state_unknown': r1.get('email_state') == 'unknown',
            f'audit_shows_{expected_sent}_email_sent': len(a1['mail']['sent']) == expected_sent,
            f'mail_attempts_{expected_attempts}': mail_attempts(a1, key) == expected_attempts,
            'crm_reply_state_unknown': rec['reply_state'] == 'unknown',
            'crm_manual_follow_up_flag': rec['needs_manual_follow_up'] is True,
            'rerun_still_indeterminate': r2['status'] == 'indeterminate',
            'rerun_made_no_mail_call': mail_attempts(a2, key) == expected_attempts,
            'rerun_no_second_email': len(a2['mail']['sent']) == expected_sent,
        }
    return run


indeterminate_case('mail_timeout', 'mail_timeout', 0, 3, 'Mail never answers (it did not send): indeterminate, re-run sends nothing')
indeterminate_case('mail_lost_ack', 'mail_lost_ack', 1, 3, 'Mail sends but every receipt is lost: indeterminate, re-run sends nothing')
indeterminate_case('mail_wrong_receipt', 'mail_wrong_receipt', 1, 1, 'Mail sends but returns a receipt for someone else: indeterminate, re-run sends nothing')


@case('crm_down', '8', 'CRM returns 503: failed_crm, no email')
def crm_down(ctx):
    ctx.faults({'fault': 'crm_503'})
    r = ctx.lead(lead_input('crm-down'))
    a = ctx.audit()
    return {'result': r}, {
        'status_failed_crm': r['status'] == 'failed_crm' and r.get('stage') == 'lookup',
        'zero_emails_sent': len(a['mail']['sent']) == 0,
        'zero_mail_calls': len(a['mail']['attempts']) == 0,
        'nothing_stored': len(a['crm']['leads']) == 0,
        'lookup_tried_3_times': crm_attempts(a, '/crm/lookup') == 3,
    }


@case('crm_timeout', '8', 'CRM never answers: failed_crm, no email')
def crm_timeout(ctx):
    ctx.faults({'fault': 'crm_timeout'})
    r = ctx.lead(lead_input('crm-slow'), settle=True)
    a = ctx.audit()
    return {'result': r}, {
        'status_failed_crm': r['status'] == 'failed_crm' and r.get('stage') == 'lookup' and r.get('detail') == 'timeout',
        'zero_emails_sent': len(a['mail']['sent']) == 0,
        'zero_mail_calls': len(a['mail']['attempts']) == 0,
        'nothing_stored': len(a['crm']['leads']) == 0,
        'lookup_tried_3_times': crm_attempts(a, '/crm/lookup') == 3,
    }


@case('crm_log_fails_after_send', '8', 'Email sent but the CRM log call fails: failed_crm with email_state sent; re-run sends nothing')
def crm_log_fails(ctx):
    lead = lead_input('log-fails')
    ctx.faults({'fault': 'crm_log_503'})
    r1 = ctx.lead(lead, 'first')
    ctx.faults()
    r2 = ctx.lead(lead, 'rerun')
    a = ctx.audit()
    rec = record(a, 'lead-log-fails')
    return {'results': [r1, r2]}, {
        'status_failed_crm_at_log': r1['status'] == 'failed_crm' and r1.get('stage') == 'log',
        'result_says_email_was_sent': r1.get('email_state') == 'sent',
        'log_tried_3_times': crm_attempts(a, '/crm/log', 'lead-log-fails') == 3,
        'rerun_held_as_indeterminate': r2['status'] == 'indeterminate' and r2.get('detail') == 'previous_email_outcome_not_recorded',
        'exactly_one_email_sent': len(a['mail']['sent']) == 1,
        'rerun_made_no_mail_call': mail_attempts(a, 'lead-log-fails-reply-1') == 1,
        'crm_still_pending': rec['reply_state'] == 'pending',
    }


# ---------- sweep ----------
NOW = '2026-11-05T12:00:00Z'


def by_lead(results):
    return {r.get('lead_id'): r for r in results}


@case('sweep_main', '9', 'Due lead reminded once; replied and meeting leads skipped; not-due lead untouched; second sweep sends nothing')
def sweep_main(ctx):
    setup = []
    for slug, received in [('sweep-due', '2026-11-02T09:00:00Z'), ('sweep-replied', '2026-11-02T10:00:00Z'),
                           ('sweep-meeting', '2026-11-02T11:00:00Z'), ('sweep-later', '2026-11-04T09:00:00Z')]:
        setup.append(ctx.lead(lead_input(slug, received_at=received), 'new-' + slug))
    ctx.mark('lead-sweep-replied', customer_replied=True)
    ctx.mark('lead-sweep-meeting', meeting_booked=True)
    s1, _ = ctx.sweep(NOW, 'sweep-1')
    a1 = ctx.audit()
    s2, _ = ctx.sweep(NOW, 'sweep-2')
    a2 = ctx.audit()
    s3, _ = ctx.sweep('2026-11-06T12:00:00Z', 'sweep-3-next-day')
    a3 = ctx.audit()
    b1, b2, b3 = by_lead(s1), by_lead(s2), by_lead(s3)
    reminders = lambda a, lid: len(sent(a, lid, 'reminder'))
    return {'setup': [r['status'] for r in setup], 'sweep_1': s1, 'sweep_2': s2, 'sweep_3': s3}, {
        'setup_all_replied_sent': all(r['status'] == 'replied_sent' for r in setup),
        'sweep1_due_lead_reminded': b1.get('lead-sweep-due', {}).get('status') == 'reminded',
        'sweep1_replied_lead_skipped': b1.get('lead-sweep-replied', {}).get('status') == 'skipped_replied',
        'sweep1_meeting_lead_skipped': b1.get('lead-sweep-meeting', {}).get('status') == 'skipped_meeting',
        'sweep1_not_due_lead_untouched': 'lead-sweep-later' not in b1 and record(a1, 'lead-sweep-later')['reminder_state'] == 'none' and not events(a1, 'lead-sweep-later', 'reminder_sent'),
        'sweep1_exactly_3_result_items': len(s1) == 3,
        'sweep1_one_reminder_for_due_lead': reminders(a1, 'lead-sweep-due') == 1,
        'sweep1_zero_reminders_for_others': reminders(a1, 'lead-sweep-replied') == 0 and reminders(a1, 'lead-sweep-meeting') == 0 and reminders(a1, 'lead-sweep-later') == 0,
        'sweep1_crm_reminder_state_sent': record(a1, 'lead-sweep-due')['reminder_state'] == 'sent',
        'sweep2_does_not_list_reminded_lead': 'lead-sweep-due' not in b2,
        'sweep2_still_one_reminder': reminders(a2, 'lead-sweep-due') == 1 and len(sent(a2, kind='reminder')) == 1,
        'sweep2_no_new_reminder_call': mail_attempts(a2, 'lead-sweep-due-reminder-1') == 1,
        'sweep3_later_lead_now_reminded': b3.get('lead-sweep-later', {}).get('status') == 'reminded',
        'sweep3_one_reminder_per_lead': reminders(a3, 'lead-sweep-due') == 1 and reminders(a3, 'lead-sweep-later') == 1 and len(sent(a3, kind='reminder')) == 2,
    }


def seed_due(ctx, *slugs):
    for slug in slugs:
        ctx.seed(seed_record(slug, reply_state='sent', follow_up_due_at='2026-11-04T09:00:00Z'))


@case('sweep_second_lead_mail_fails_once', '9', 'Two leads due, the mail fails once for the SECOND: both reminded once')
def sweep_second_flaky(ctx):
    seed_due(ctx, 'sweep-a', 'sweep-b')
    ctx.faults({'fault': 'mail_flaky_once', 'lead_id': 'lead-sweep-b'})
    s, nodes = ctx.sweep(NOW)
    a = ctx.audit()
    b = by_lead(s)
    return {'results': s, 'nodes_run': nodes, 'mail_attempts': a['mail']['attempts_by_key']}, {
        'lead_a_reminded': b.get('lead-sweep-a', {}).get('status') == 'reminded',
        'lead_b_reminded': b.get('lead-sweep-b', {}).get('status') == 'reminded',
        'one_reminder_each': len(sent(a, 'lead-sweep-a', 'reminder')) == 1 and len(sent(a, 'lead-sweep-b', 'reminder')) == 1,
        'lead_b_retried': mail_attempts(a, 'lead-sweep-b-reminder-1') == 2,
    }


@case('sweep_first_lead_mail_fails_once', '9', 'Two leads due, the mail fails once for the FIRST: both reminded once')
def sweep_first_flaky(ctx):
    seed_due(ctx, 'sweep-c', 'sweep-d')
    ctx.faults({'fault': 'mail_flaky_once', 'lead_id': 'lead-sweep-c'})
    s, nodes = ctx.sweep(NOW)
    a = ctx.audit()
    b = by_lead(s)
    return {'results': s, 'nodes_run': nodes, 'mail_attempts': a['mail']['attempts_by_key']}, {
        'lead_c_reminded': b.get('lead-sweep-c', {}).get('status') == 'reminded',
        'lead_d_reminded': b.get('lead-sweep-d', {}).get('status') == 'reminded',
        'one_reminder_each': len(sent(a, 'lead-sweep-c', 'reminder')) == 1 and len(sent(a, 'lead-sweep-d', 'reminder')) == 1,
        'lead_d_not_resent_needlessly': mail_attempts(a, 'lead-sweep-d-reminder-1') == 1,
    }


@case('sweep_mail_down_for_one_lead', '9', 'Mail down for one lead: failed_to_send and flagged; next sweep reminds it once')
def sweep_mail_down(ctx):
    seed_due(ctx, 'sweep-e', 'sweep-f')
    ctx.faults({'fault': 'mail_503', 'lead_id': 'lead-sweep-e'})
    s1, _ = ctx.sweep(NOW, 'sweep-1')
    a1 = ctx.audit()
    ctx.faults()
    s2, _ = ctx.sweep(NOW, 'sweep-2')
    a2 = ctx.audit()
    b1, b2 = by_lead(s1), by_lead(s2)
    return {'sweep_1': s1, 'sweep_2': s2}, {
        'sweep1_lead_e_failed_to_send': b1.get('lead-sweep-e', {}).get('status') == 'failed_to_send',
        'sweep1_lead_f_reminded': b1.get('lead-sweep-f', {}).get('status') == 'reminded',
        'sweep1_lead_e_flagged_in_crm': record(a1, 'lead-sweep-e')['reminder_state'] == 'failed' and record(a1, 'lead-sweep-e')['needs_manual_follow_up'] is True,
        'sweep1_lead_e_tried_3_times': mail_attempts(a1, 'lead-sweep-e-reminder-1') == 3,
        'sweep2_lead_e_reminded': b2.get('lead-sweep-e', {}).get('status') == 'reminded',
        'sweep2_lead_f_not_listed': 'lead-sweep-f' not in b2,
        'one_reminder_each_in_the_end': len(sent(a2, 'lead-sweep-e', 'reminder')) == 1 and len(sent(a2, 'lead-sweep-f', 'reminder')) == 1,
    }


@case('sweep_reminder_receipt_lost', '9', 'Reminder sent but receipts lost: indeterminate, next sweep does not resend')
def sweep_lost(ctx):
    seed_due(ctx, 'sweep-g')
    ctx.faults({'fault': 'mail_lost_ack', 'lead_id': 'lead-sweep-g'})
    s1, _ = ctx.sweep(NOW, 'sweep-1', settle=True)
    ctx.faults()
    s2, _ = ctx.sweep(NOW, 'sweep-2')
    a = ctx.audit()
    return {'sweep_1': s1, 'sweep_2': s2}, {
        'sweep1_indeterminate': by_lead(s1).get('lead-sweep-g', {}).get('status') == 'indeterminate',
        'crm_reminder_state_unknown': record(a, 'lead-sweep-g')['reminder_state'] == 'unknown',
        'sweep2_does_not_list_it': 'lead-sweep-g' not in by_lead(s2),
        'exactly_one_reminder_sent': len(sent(a, 'lead-sweep-g', 'reminder')) == 1,
        'no_new_mail_call_in_sweep2': mail_attempts(a, 'lead-sweep-g-reminder-1') == 3,
    }


@case('sweep_crm_down', '9', 'CRM down during the sweep: one failed_crm item, no reminders')
def sweep_crm_down(ctx):
    seed_due(ctx, 'sweep-h')
    ctx.faults({'fault': 'crm_503'})
    s, _ = ctx.sweep(NOW)
    a = ctx.audit()
    return {'results': s}, {
        'one_failed_crm_item': len(s) == 1 and s[0]['status'] == 'failed_crm' and s[0].get('stage') == 'due_list',
        'zero_reminders_sent': len(a['mail']['sent']) == 0 and len(a['mail']['attempts']) == 0,
        'due_list_tried_3_times': crm_attempts(a, '/crm/due') == 3,
    }


@case('sweep_nothing_due', '9', 'Nothing due: one nothing_due item, no reminders')
def sweep_nothing(ctx):
    ctx.seed(seed_record('sweep-fresh', reply_state='sent', follow_up_due_at='2026-11-07T09:00:00Z'))
    s, _ = ctx.sweep(NOW)
    a = ctx.audit()
    return {'results': s}, {
        'one_nothing_due_item': len(s) == 1 and s[0]['status'] == 'nothing_due',
        'zero_reminders_sent': len(a['mail']['sent']) == 0 and len(a['mail']['attempts']) == 0,
        'lead_untouched': record(a, 'lead-sweep-fresh')['reminder_state'] == 'none',
    }


def run_suite(out, state, port, broker_port, only=None):
    ctx = Context(out, state, port, broker_port)
    rows = []
    selected = [c for c in CASES if not only or c['name'] in only]
    if only and len(selected) != len(set(only)):
        raise SystemExit('Unknown case name in --only')
    for spec in selected:
        row = {'name': spec['name'], 'group': spec['group'], 'summary': spec['summary']}
        started = time.monotonic()
        try:
            ctx.begin(spec['name'])
            details, checks = spec['fn'](ctx)
            row.update({'checks': checks, 'details': details, 'outcome': 'PASS' if all(checks.values()) else 'FAIL'})
            if row['outcome'] == 'FAIL':
                row['failed_checks'] = [k for k, v in checks.items() if not v]
        except Exception as exc:  # a crash is a failure, never a pass
            row.update({'outcome': 'FAIL', 'error': f'{type(exc).__name__}: {exc}'})
        finally:
            save_json(Path(out) / 'cases' / spec['name'] / 'audit-final.json', http(port, '/audit'))
        row['seconds'] = round(time.monotonic() - started, 1)
        save_json(Path(out) / 'cases' / spec['name'] / 'assertions.json', row)
        rows.append(row)
        print(f"{row['outcome']}  [{row['group']}] {row['name']}" + (f"  failed: {row.get('failed_checks') or row.get('error')}" if row['outcome'] == 'FAIL' else ''), flush=True)
    return rows, ctx.executions
