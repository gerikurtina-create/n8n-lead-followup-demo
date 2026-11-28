# n8n lead follow-up, tested on the cases that break things

New leads get an automatic first email and, two days later, a reminder if nobody has answered. Built with n8n and tested on the cases that break things: bad input, duplicates, the same lead sent twice, a mail service that is down, slow or answers wrongly, and a CRM that fails.

**This is a demo with synthetic data.** The leads, the CRM and the mail service are all fake and run on your own machine. No real email is sent, no real CRM is used, no AI model is called and no credentials exist. Every address uses the reserved `.test` domain (for example `lead@example.test`), and the mock mail service refuses anything else. The workflows themselves run on the real n8n engine (2.42.6, Node 24.21.0).

## What happened

1. The first version passed **40 of 42** cases in 58 real n8n executions ([report](evidence/v1-first-run/report.md)). Every New Lead case passed. Two sweep cases failed. In both, two leads are due and the mail service fails once for one of them:
   - **The second lead fails once:** it got no retry at all. It ended as `failed_to_send` after 1 attempt instead of being reminded.
   - **The first lead fails once:** both leads were reminded once, but the second lead's email was requested a second time for no reason. Only the mail service's idempotency key stopped a second reminder.
2. The reason is in the engine. In n8n 2.42.6, when "continue on fail" is on, the retry only checks whether the **first** item of a node's output has an error, and then re-runs the whole node with all its items (`checkFailure` in `n8n-core`, `workflow-execute.js`). The first version sent all due leads through one HTTP node, the normal n8n way, so the retry was wrong for every lead except the first.
3. The fix puts a loop node ("One Lead at a Time", Loop Over Items with batch size 1) in front of the send, so each lead gets its own node run and its own 3 attempts. The Code nodes did not change. The first sweep version is kept in [`workflows/history/`](workflows/history/).
4. After the fix, **42 of 42** cases passed, with **247 of 247** checks, in 58 real n8n executions ([report](evidence/v2-loop/report.md), [JSON](evidence/v2-loop/report.json)).

One result worth seeing: for the workflow, a mail timeout and a lost receipt look exactly the same (no answer within 400 ms). The audit shows that in the timeout case nothing was sent, and in the lost-receipt case the email went out. Calling the first "failed" or the second "sent" would both be guesses, so both end as `indeterminate`, and neither is resent.

## The workflows

Two workflows. Long Wait nodes do not belong in a command-line demo, and in production a follow-up is usually a scheduled sweep over the CRM anyway.

**A. New Lead** ([`workflows/new-lead.json`](workflows/new-lead.json))

```
Manual Start → Synthetic Lead → Validate Lead → Lead Accepted? (IF)
  → CRM Lookup (HTTP) → Decide → Send First Email? (IF)
  → CRM Create (HTTP) → Check CRM Record → Lead Stored? (IF)
  → Send First Reply (HTTP) → Validate Mail Receipt → CRM Log (HTTP) → Finish → Result
```

**B. Reminder Sweep** ([`workflows/follow-up-sweep.json`](workflows/follow-up-sweep.json))

```
Manual Start → Synthetic Clock → CRM Due Leads (HTTP) → Plan Reminders → Needs Reminder? (IF)
  → One Lead at a Time (loop) → Send Reminder (HTTP) → Validate Reminder Receipt
  → CRM Log Reminder (HTTP) → Finish Reminder → back to the loop → Result
```

Every "no" branch goes straight to Result, so every run ends with a decided status. The Code node logic is in [`src/`](src/); [`src/build-workflows.mjs`](src/build-workflows.mjs) builds both workflow files from it. The workflows are inactive and have no credentials or pinned data.

## The rules

The full contract is in [CONTRACT.md](CONTRACT.md). In short:

- A lead has exactly six fields: `lead_id`, `name`, `email`, `company`, `message`, `received_at`. Strict email check, length limits, and 3 or more links in the message count as spam. Anything wrong gives `rejected`, and nothing is looked up, stored or sent.
- The same email as an open lead from the last 30 days gives `duplicate`: no second email.
- The lead is stored in the CRM **before** the email is sent. If the CRM fails, the result is `failed_crm` and nobody is emailed.
- Every email carries an idempotency key (`<lead_id>-reply-1`, `<lead_id>-reminder-1`). The mail service sends once per key.
- If the mail service clearly refuses (503), the result is `failed_to_send` and the CRM flags the lead for manual follow-up. A later run may try again.
- If the email **may** have gone out (timeout, lost receipt, receipt for someone else), the result is `indeterminate`. The CRM flags it and no later run resends it automatically. A person checks first.
- The CRM records `follow_up_due_at` = `received_at` + 2 days. The sweep reminds each due lead once, and skips leads that replied or booked a meeting.
- All HTTP calls: 400 ms timeout, at most 3 attempts, 200 ms apart, and "continue on fail" so an error becomes a status instead of a crash.

## What the tests cover

Each case runs the real workflow and then checks two things: the Result, and the mock's audit of what was actually sent and stored.

1. Normal lead: `replied_sent`, exactly 1 email, the CRM has the follow-up date.
2. Bad input: invalid emails (4 kinds), missing or blank name, `null`, `{}`, an array, a 5001-character message, 3 links, a link in the name, 30 February, an unknown extra field. All `rejected`, 0 emails, nothing stored, no CRM call. Also the opposite: a 5000-character message, 2 links, a mixed-case email and an accented name must **not** be rejected.
3. Duplicates: same email (different case) 5 days later, exactly 30 days earlier, 31 days earlier (not a duplicate), and a closed lead (not a duplicate).
4. Same lead sent twice: the second run sends nothing. Same `lead_id` with a different email: the CRM refuses with 409, no email.
5. Mail fails once, or loses its first receipt: still exactly 1 email.
6. Mail down: `failed_to_send`, 3 attempts, CRM flagged; a re-run after the outage sends exactly 1.
7. Mail timeout, every receipt lost, wrong receipt: `indeterminate`; a re-run sends nothing new.
8. CRM down or slow: `failed_crm`, 0 emails. CRM log fails after the email went out: `failed_crm` that says the email was sent; a re-run sends nothing.
9. Sweep: due lead reminded once, replied and meeting leads skipped, not-due lead untouched, a second sweep sends nothing, the not-due lead is reminded the next day. Mail failing once for the first or the second of two leads, mail down for one lead, a lost reminder receipt, CRM down, nothing due.

## Run it

You need macOS or Linux, Python 3 and Node.js **24.21.0**.

```sh
# install the pinned n8n version into runtime/ (about 2.7 GB)
npm ci --prefix runtime --no-audit --no-fund

# point runtime/node at your Node 24.21.0 install
ln -s "$(dirname "$(dirname "$(command -v node)")")" runtime/node

# rebuild the workflow files from src/ (optional, they are committed)
runtime/node/bin/node src/build-workflows.mjs

# full suite
python3 scripts/reproduce.py --out runs/check

# one case
python3 scripts/reproduce.py --out runs/one --only normal_lead
```

Each run starts its own mock service on `127.0.0.1:18995` and uses a fresh local n8n database inside the output folder. No n8n editor or web server is started and no workflow is activated. Choose a new `--out` folder each time. A full run takes about 5 minutes.

## Limits

- No real email provider and no real CRM. The mocks behave the way this demo needs; a real provider may answer differently.
- Manual CLI runs, not webhooks or schedules. In production, A would hang off a form webhook and B off a Schedule Trigger.
- One run at a time. Two runs for the same lead at the same moment are not tested.
- Duplicate protection depends on the receiving services: the CRM's idempotent create and the mail service's idempotency key. n8n itself does not guarantee exactly-once. Many email providers do not support idempotency keys, which is why this demo holds unclear emails for a person instead of retrying them.
- The workflow only sees the answer to the last of its 3 attempts.
- n8n's native retry also repeats 4xx answers.
- Rejected leads are only returned in the result. A real setup would put them on a review list so nothing is lost silently.
- The raw per-case logs and n8n execution data are not in this repository, because they contain local engine state. The summary reports in [`evidence/`](evidence/) are.

## Layout

| Path | What it is |
| --- | --- |
| `workflows/` | the two current workflows; `history/` keeps the first sweep version and the builder that made it |
| `src/` | Code node sources and the workflow builder |
| `mocks/server.mjs` | local CRM and mail service with fault controls and an audit endpoint |
| `scripts/` | the real-engine runner and the test cases |
| `evidence/` | summary reports (JSON and a short text report): `v1-first-run` (40 of 42) and `v2-loop` (42 of 42), November 2026 |
| `runtime/` | pinned n8n `package.json` and lockfile |
