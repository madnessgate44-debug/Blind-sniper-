---
name: merge-gate
description: Use by Instinct before any merge. Final automated check before human-approved PRs land in main.
---
Confirm pr-audit verdict is PASS — no BLOCK anywhere in audit output.
Confirm all CI checks green.
Confirm no secrets introduced (grep for key patterns).
Confirm target branch is correct (never merge to main without audit).
Merge. Log: PR number, app, timestamp, auditor.

Checklist

 pr-audit verdict = PASS present in comments
 CI green
 No .env or secret strings in diff
 Branch target verified
 Merge logged to daily-report





just now
