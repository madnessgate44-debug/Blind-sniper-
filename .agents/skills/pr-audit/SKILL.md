---
name: pr-audit
description: Use when a PR is opened and needs sign-off before Instinct merges. Blocks or clears the merge.
---
Read the diff line by line — every file changed.
Cross-check diff against the original ticket spec.
Flag: scope creep, unrelated changes, removed tests, hardcoded secrets.
Verify acceptance criteria checkboxes are met by the actual code.
Output verdict: PASS or BLOCK. If BLOCK, state exact line and reason.

Checklist

 Diff matches ticket scope — nothing extra
 No secrets in any file
 No broken imports or missing files
 Acceptance criteria all met
 Verdict stated in first line of output
