TICKET BS-1 — Audit

Tool: OpenHands — QUEUED, DO NOT EXECUTE YET
Goal: Read every file and write accurate findings into docs/STATUS.md.

Files to touch: docs/STATUS.md

Files not to touch: Everything else

Behaviour:

Read chatgpt-home/CODEX_RUNTIME_ARCHITECTURE.md in full
Read all 29 test files: list each by name, note what it tests, note pass/fail if determinable statically
Read README: confirm it describes Noor, not this app
Read all source files: confirm which components (queue, memory, daemon) are implemented vs stubbed
Read any config files: list every expected secret/env var by name (values must NOT be in findings)
Write findings as flat list under ## Audit Findings in docs/STATUS.md

Proving command:


cat docs/STATUS.md

Paste full output in PR body.

Out of scope: Fixing anything. Running anything. Touching secrets.

Done means: PR open, STATUS.md pasted in PR body, ready for Claude audit. ⚠️ This ticket releases the PAUSED state only after Claude reviews the audit.

TICKET BS-2 — Fix README

Tool: OpenHands — QUEUED, executes only after BS-1 is audited and PAUSED state lifted
Goal: Replace README content with accurate description of Blind Sniper runtime.

Files to touch: README.md only

Files not to touch: All source, all tests, all config

Behaviour:

New README must describe: what Blind Sniper is, how ChatGPT/Claude use it, what the task queue does, what the daemon does, what secrets are required (names only, no values), how to run (from audit findings)
Max 60 lines
No marketing language

Proving command:


cat README.md | wc -l
cat README.md

Paste both outputs in PR body.

Out of scope: Fixing code, wiring secrets, ChatGPT bridge.

Done means: PR open, README pasted in PR body, ready for Claude audit.

TICKET BS-3 — Secret Configuration Guide

Tool: OpenHands — QUEUED, executes only after BS-2 merged
Goal: Create docs/SECRETS.md listing every required secret, where to get it free, how to set it in GitHub Actions secrets and locally via .env.

Files to touch: New file: docs/SECRETS.md

Files not to touch: All source, README, tests, any .env file

Behaviour:

One row per secret: Name | Purpose | Where to get (free tier link) | How to set
Include a .env.example block with placeholder values only (no real values)
Must cover: Gemini key, any GitHub token required, any other secret found in audit
Zero hardcoded values anywhere in the file

Proving command:


cat docs/SECRETS.md

Paste in PR body.

Out of scope: Actually wiring secrets, running the runtime, ChatGPT bridge.

Done means: PR open, SECRETS.md pasted in PR body, ready for Claude audit.
