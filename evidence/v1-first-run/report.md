# Lead follow-up demo: test report (v1-first-run)

Real n8n 2.42.6 on Node v24.21.0, 58 real workflow executions, synthetic data only.

Started 2026-11-28T12:16:47+00:00, finished 2026-11-28T12:22:02+00:00.

**40 passed, 2 failed** out of 42 cases (243 of 247 individual checks passed).

| # | Case | What it checks | Result |
| --- | --- | --- | --- |
| 1 | `normal_lead` | Normal lead gets one first email and a follow-up date | PASS |
| 2 | `reject_email_double_at` | Rejected: invalid_email | PASS |
| 2 | `reject_email_no_tld` | Rejected: invalid_email | PASS |
| 2 | `reject_email_with_space` | Rejected: invalid_email | PASS |
| 2 | `reject_email_double_dot` | Rejected: invalid_email | PASS |
| 2 | `reject_missing_name` | Rejected: missing_name | PASS |
| 2 | `reject_blank_name` | Rejected: missing_name | PASS |
| 2 | `reject_null_input` | Rejected: lead_must_be_an_object | PASS |
| 2 | `reject_empty_object` | Rejected: missing_lead_id | PASS |
| 2 | `reject_array_input` | Rejected: lead_must_be_an_object | PASS |
| 2 | `reject_message_too_long` | Rejected: message_too_long | PASS |
| 2 | `reject_spam_three_links` | Rejected: spam_links | PASS |
| 2 | `reject_link_in_name` | Rejected: link_in_name | PASS |
| 2 | `reject_impossible_date` | Rejected: invalid_received_at | PASS |
| 2 | `reject_unexpected_field` | Rejected: unexpected_fields | PASS |
| 2 | `accept_message_exactly_5000` | Boundary that must NOT be rejected | PASS |
| 2 | `accept_two_links` | Boundary that must NOT be rejected | PASS |
| 2 | `accept_mixed_case_email` | Boundary that must NOT be rejected | PASS |
| 2 | `accept_accented_name` | Boundary that must NOT be rejected | PASS |
| 3 | `duplicate_open_lead_same_email` | Same email as an open lead from 5 days earlier: duplicate, no new email | PASS |
| 3 | `duplicate_boundary_30_days` | Open lead with the same email exactly 30 days earlier still counts as duplicate | PASS |
| 3 | `not_duplicate_after_31_days` | Open lead with the same email 31 days earlier: treated as a new lead | PASS |
| 3 | `not_duplicate_closed_lead` | Closed lead with the same email: treated as a new lead | PASS |
| 4 | `same_lead_id_twice` | Same lead submitted twice: the second run sends nothing | PASS |
| 4 | `same_lead_id_changed_payload` | Same lead_id reused with a different email: CRM refuses (409), no email | PASS |
| 5 | `mail_flaky_once` | Mail answers 503 once, then OK: one email | PASS |
| 5 | `mail_lost_ack_once` | Mail sends but the first receipt is lost: retry gets the original receipt, one email | PASS |
| 6 | `mail_down` | Mail returns 503 every time: failed_to_send, CRM flags manual follow-up, 3 tries | PASS |
| 6 | `mail_down_then_rerun` | After a mail outage, re-running the same lead sends it once | PASS |
| 7 | `mail_timeout` | Mail never answers (it did not send): indeterminate, re-run sends nothing | PASS |
| 7 | `mail_lost_ack` | Mail sends but every receipt is lost: indeterminate, re-run sends nothing | PASS |
| 7 | `mail_wrong_receipt` | Mail sends but returns a receipt for someone else: indeterminate, re-run sends nothing | PASS |
| 8 | `crm_down` | CRM returns 503: failed_crm, no email | PASS |
| 8 | `crm_timeout` | CRM never answers: failed_crm, no email | PASS |
| 8 | `crm_log_fails_after_send` | Email sent but the CRM log call fails: failed_crm with email_state sent; re-run sends nothing | PASS |
| 9 | `sweep_main` | Due lead reminded once; replied and meeting leads skipped; not-due lead untouched; second sweep sends nothing | PASS |
| 9 | `sweep_second_lead_mail_fails_once` | Two leads due, the mail fails once for the SECOND: both reminded once | FAIL |
| 9 | `sweep_first_lead_mail_fails_once` | Two leads due, the mail fails once for the FIRST: both reminded once | FAIL |
| 9 | `sweep_mail_down_for_one_lead` | Mail down for one lead: failed_to_send and flagged; next sweep reminds it once | PASS |
| 9 | `sweep_reminder_receipt_lost` | Reminder sent but receipts lost: indeterminate, next sweep does not resend | PASS |
| 9 | `sweep_crm_down` | CRM down during the sweep: one failed_crm item, no reminders | PASS |
| 9 | `sweep_nothing_due` | Nothing due: one nothing_due item, no reminders | PASS |

## Failures

- `sweep_second_lead_mail_fails_once`: lead_b_reminded, one_reminder_each, lead_b_retried
- `sweep_first_lead_mail_fails_once`: lead_d_not_resent_needlessly

Workflow files tested:

- `new-lead.json` sha256 `a65a4e136bec1f0195b6603b6db4d3c227dbc9709156800bfcd29f6e17f48aec`
- `follow-up-sweep.json` sha256 `5af746517dd8da3f96c1f70d53e45295052bc9498690d6b2b86f4a929a3a19b2`
