# Lead follow-up contract

This is a small local demo with synthetic data. The CRM and the mail service are deterministic mock HTTP services on `127.0.0.1` (`mocks/server.mjs`). No real email is sent, no real CRM is used, no AI model is called and no credentials exist. Every email address in the demo uses the reserved `.test` domain, and the mock mail service refuses any other recipient.

## Input (workflow A, "New Lead")

One lead per run, with exactly these six fields:

| Field | Rule |
| --- | --- |
| `lead_id` | matches `^lead-[a-z0-9-]{1,60}$` |
| `name` | text, 1 to 100 characters after trimming, no link, no control characters |
| `email` | strict address check (one `@`, no spaces, no leading, trailing or double dots, domain labels of letters, digits and hyphens, a 2 to 24 letter top-level domain, at most 254 characters); trimmed and lowercased before use |
| `company` | text, 1 to 120 characters after trimming |
| `message` | text, 1 to 5000 characters after trimming; 3 or more links (`http://`, `https://`, `www.`) count as spam |
| `received_at` | a real UTC time in the form `2026-11-02T09:15:00Z` (30 February is refused) |

A missing, `null` or blank field, an unknown extra field, or a non-object input (`null`, an array) gives `rejected`. A rejected lead causes no CRM call and no mail call. The input reaches the workflow inside a `{ "lead": ... }` envelope so that `null` and arrays reach the checks instead of crashing the first node.

## Decisions (workflow A)

The CRM is asked for every lead with the same (lowercased) email address.

1. **Same `lead_id` already in the CRM** (the same lead submitted again):
   - first email recorded as `sent`: result `already_handled`, nothing is sent.
   - first email recorded as `failed` (the mail service clearly refused it): the email is tried again, with the same idempotency key.
   - first email `unknown`, or never recorded (`pending`): result `indeterminate`, nothing is sent. A person has to check the mail log first.
2. **A different open lead with the same email, received within 30 days** (before or after): result `duplicate`. Nothing is stored and nothing is sent.
3. Otherwise the lead is stored with CRM Create, and only then the first email is sent.

The workflow never emails someone it could not record: if the CRM lookup or the CRM create fails, the result is `failed_crm` and the mail service is never called.

## Mail outcomes

Every send carries an idempotency key: `<lead_id>-reply-1` for the first email and `<lead_id>-reminder-1` for the reminder. The mail service sends once per key. The same key with the same body returns the original receipt without sending again. The same key with a different body returns HTTP 409.

The workflow turns the mail answer into exactly one outcome:

| Mail answer | Outcome | Why |
| --- | --- | --- |
| HTTP 200 with a receipt whose key, lead, recipient and message id all match | `sent` | |
| HTTP 503 or 429 | `failed` | the mail service documents these as "not accepted, nothing sent" |
| other HTTP 4xx except 409 | `failed` | the request was refused |
| HTTP 409 | `unknown` | a message with this key already exists |
| other HTTP 5xx, a timeout, no answer | `unknown` | the email may or may not have gone out |
| HTTP 200 with a missing, partial or wrong receipt | `unknown` | the email probably went out, but we cannot prove which one |

`unknown` is never retried automatically by a later run. The workflow only sees the answer to the last attempt.

## Results (workflow A)

Exactly one result item per run. Every result has `schema_version: 1`, `lead_id` (or `null` when the id itself is invalid) and `status`.

| Status | Meaning | Emails sent by this run |
| --- | --- | --- |
| `replied_sent` | stored, first email sent and confirmed, follow-up date recorded (`follow_up_due_at` = `received_at` + 2 days) | 1 |
| `rejected` | input failed the checks; `violations` lists why | 0 |
| `duplicate` | an open lead with this email exists within 30 days; `existing_lead_id` names it | 0 |
| `already_handled` | this `lead_id` already got its first email | 0 |
| `failed_to_send` | the mail service refused; the CRM has `reply_state: failed` and `needs_manual_follow_up: true` | 0 |
| `indeterminate` | the email may have gone out (timeout, lost or wrong receipt, or an earlier unclear run); the CRM is flagged; never resent blindly | 0 or 1, unknown to the workflow |
| `failed_crm` | the CRM failed. At `stage: lookup` or `create`, nothing was sent. At `stage: log`, the email outcome is in `email_state` but the CRM does not know it, so no follow-up is scheduled | 0, or 1 at `stage: log` |

A successful result has exactly: `schema_version`, `lead_id`, `status`, `message_id`, `follow_up_due_at`, `email_state`.

## Reminder sweep (workflow B)

One run checks every lead at a given time `now` (the "Synthetic Clock" node).

The CRM returns open leads whose first email was sent, whose `follow_up_due_at` is at or before `now`, and whose reminder is not yet `sent` or `unknown` (a `failed` reminder is tried again on the next sweep). The workflow itself then skips leads that replied or booked a meeting, and re-checks the date and state instead of trusting the list. Each lead to remind is sent separately, with the key `<lead_id>-reminder-1`, and the outcome is logged in the CRM.

One result item per listed lead:

| Status | Meaning |
| --- | --- |
| `reminded` | reminder sent, confirmed and logged |
| `skipped_replied` | the lead replied; no reminder |
| `skipped_meeting` | a meeting is booked; no reminder |
| `skipped_closed`, `skipped_no_first_reply`, `skipped_already_reminded`, `skipped_needs_manual_check`, `skipped_not_due` | safety re-checks on the CRM list |
| `failed_to_send` | the mail service refused; CRM `reminder_state: failed`, flagged; tried again next sweep |
| `indeterminate` | the reminder may have gone out; CRM `reminder_state: unknown`, flagged; never resent automatically |
| `failed_crm` | the reminder outcome could not be logged (`stage: log`) |

If the due list itself fails, the sweep returns one item `failed_crm` with `stage: due_list` and sends nothing. If nothing is due, it returns one item `nothing_due`. Leads that are not yet due are not touched at all.

## HTTP settings

All seven HTTP Request nodes (four in A, three in B) use a 400 ms timeout, at most 3 attempts, 200 ms between attempts, and "continue on fail", so an error becomes a decided status instead of a crashed run. The mock delays for 1200 ms in its timeout faults, so a timeout always happens.

n8n's native retry also repeats 4xx answers (for example a 409 from the CRM is tried 3 times). In n8n 2.42.6, the retry of a node with "continue on fail" only looks at the first item of its output and then re-runs the whole node with all its items. That is why the sweep sends one lead at a time through a loop (see README, "What happened").

## Mock fault controls

Set with `POST /control {"faults":[{"fault":"...","lead_id":"lead-..."}]}` (`lead_id` optional; without it the fault applies to every lead). `POST /reset {}` clears everything.

| Fault | Effect |
| --- | --- |
| `mail_503` | every send answers 503, nothing is sent |
| `mail_flaky_once` | the first attempt for a key answers 503, later attempts work |
| `mail_timeout` | every send hangs 1200 ms before accepting; if the client has gone, nothing is sent |
| `mail_lost_ack` | every send is accepted (sent once), then the receipt is delayed 1200 ms |
| `mail_lost_ack_once` | the first attempt is accepted and its receipt delayed; a retry gets the original receipt at once |
| `mail_wrong_receipt` | the send is accepted (sent once), but the receipt names another lead and key |
| `crm_503` | every CRM call answers 503 |
| `crm_timeout` | every CRM call hangs 1200 ms first; if the client has gone, nothing is changed |
| `crm_log_503` | only the CRM log call answers 503 |

Test-only controls: `POST /crm/seed` puts a lead straight into the CRM, `POST /crm/mark` sets `customer_replied`, `meeting_booked` or `stage`. `GET /audit` returns every email the mail service actually sent (`mail.sent`), every mail and CRM attempt with its outcome, every CRM record and every CRM event.
