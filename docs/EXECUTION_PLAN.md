# Blind Sniper — Integrated Execution Plan

**Date:** 2026-12-02 · **Status:** proposal, awaiting owner approval · **Basis:** read-only audit in `docs/STATUS.md` (verified 2026-12-01) plus live re-checks on 2026-12-02 (HEAD `4f4ba0e`).

**ملخص بالعربي:** الخطة دي ٧ مراحل (P0 لـ P6). أول مرحلتين خلصوا: التوثيق اتصحّح من دليل حي، وبوابة الاختبارات (538 اختبار) بقت إجبارية على main. اللي جاي بالترتيب: تنضيف ١٨ PR مفتوح، توحيد مسار التنفيذ في مسار واحد (Worker + coder)، إثبات التحكم من شات ChatGPT وClaude بمهمة حقيقية، إضافة تشغيل على repos تانية (أولها Amina) وجلسات متعددة الرسائل، ذاكرة دلالية + Graph مع كتابة النتائج في الـ vault، وآخر حاجة استضافة مجانية دايما شغالة و١٠ مهام حقيقية متتالية. أكبر مخاطرة: كوتا Gemini المجانية وانتهاء توكن Cloudflare يوم ٥ ديسمبر. مفيش PRs تنفيذية قبل موافقتك على كل مرحلة.

## Evidence base

- Repo `madnessgate44-debug/Blind-sniper-` at `4f4ba0e` (2026-12-01): 46 Python test files / 538 test functions; 23 worker test files / 279 node tests passing locally (audit run 2026-12-01); 16 workflows, every execution workflow is manual `workflow_dispatch`.
- Proven loop: ChatGPT → Cloudflare Worker MCP → Actions coder → draft PR. Run 46460940499 (2026-11-30) produced draft PR #149, 538 tests pass. PR #144 earlier (530 tests).
- Gates: PR #151 merged (`4f4ba0e`) adds `pytest-gate.yml` on PRs and main; ruleset `protect-main` (id 28507057, active) requires `validate-environment`, `policy-compliance`, `pytest`.
- Live endpoints: `blind-sniper-runtime.vercel.app/api/health` → `worker: not_activated`, `task_execution_enabled: false`. MCP `bs-mcp-status.madnessgate44.workers.dev/mcp` → 401 without credentials (owner-gate works).
- Open PRs: 18 (16 drafts, dependabot #105–#107, #111 and #113 ready).
- Memory repos: `claude-second-brain` (private Obsidian vault: 5 app notes, sources archives, method rules — maintained), `gemini-second-brain` (archive), `brain` (separate V1 orchestration), `brain-chat-log` (docs). No artifact named "Graph Memory" exists anywhere; the vault has wikilinks only, and this repo's memory subsystem is lexical-only (M7 semantic deferred per `memory/README.md`).

## P0 — Truth baseline — DONE 2026-12-01

- Scope: rebuild `docs/STATUS.md` from live evidence; README already fixed (PR #118).
- Proof: `docs/STATUS.md` states verified counts and live endpoint results.

## P1 — Quality gate — DONE 2026-12-02 except backlog

- Done: `pytest-gate.yml` merged (#151); `protect-main` ruleset requires the three checks.
- Remaining (do now, cheap): triage all 18 open PRs — merge or close each with a one-line reason. Target: zero drafts older than 3 days.
- Files: `.github/workflows/pytest-gate.yml`, repo ruleset settings.
- Success proof: ruleset verified active (done); PR backlog list empty of stale drafts.

## P2 — One canonical execution path — DEPLOY AUTOMATION DONE 2026-12-03

- Problem: two runtimes coexist — the JS Worker+coder path (`worker/`, 5,242 lines, proven end-to-end) and the Python runtime (`scripts/`, `api/`, daemon, queue). 16 workflows duplicate executor/daemon concerns.
- Plan: declare Worker+coder canonical in README/STATUS; archive or disable `blind-sniper-executor.yml`, `blind-sniper-allowlisted-executor.yml`, `blind-sniper-runtime.yml`, `blind-sniper-daemon-once-smoke.yml`, `blind-sniper-live-local-model.yml`; keep compliance, environment-validation, pytest-gate, coder, memory.
- Files: `README.md`, `docs/STATUS.md`, `.github/workflows/*`.
- Status 2026-12-03: deploy is automatic — `.github/workflows/deploy-worker.yml` runs on push to `main` (run `47049523395` green) and the live `/mcp` answers 401 with the OAuth challenge. Remaining: legacy workflow cleanup, naming one path in the docs, and reading the deployed Worker's own state.
- Dependencies: none. Tests: both suites stay green while Python code remains.
- Success proof: ≤8 active workflows; docs name one execution path; no dispatch route reaches the legacy path.

## P3 — Proven chat control (ChatGPT, then Claude)

- Problem: the MCP endpoint is owner-gated but no live call from the ChatGPT app is verified (issues #100, #112 open); Claude connector control unproven.
- Plan: run a real task from a fresh ChatGPT (madnessgate44) session through `/mcp` → coder → draft PR, result returned in chat; repeat from the Claude free connector slot; close #100 and #112 with run evidence.
- Files: `worker/worker.js` (`/mcp`), `worker/coder_routes.js`.
- Dependencies: Cloudflare deploy token renewed 2026-12-03 (expires 2027-12-03), so redeploys are unblocked; Gemini free-tier quota.
- Success proof: Actions run id + draft PR link + the result text inside the chat session; #112 closed.

## P4 — Target-repo parameter + multi-turn sessions (first target: Amina)

- Problem: one-shot tasks only; the coder checks out only this repo (`worker/coder_routes.js` pins `repository`; OIDC `id-token` trust is scoped to this repo and workflow); no session continuity.
- Plan: add a validated `target_repo` input end to end (worker → `workflow_dispatch` → checkout); widen OIDC trust to owner repos, starting with `Amina`; persist task/session state so a follow-up chat message continues the same task; keep auto-approve limits (scripts/tests paths, ≤20/day, no auto-merge to main).
- Files: `worker/coder_routes.js`, `.github/workflows/blind-sniper-coder.yml`, GitHub OIDC trust settings.
- Dependencies: P3. Tests: new worker tests for `target_repo` validation; one real Amina task.
- Success proof: from chat, a task against `Amina` produces a green draft PR; a second chat message continues the same task.

## P5 — Working memory (semantic + graph + write-back)

- Problem: memory M1–M6 implemented but lexical-only; M7 deferred; no graph; no write-back to the shared vault after tasks.
- Plan: after each completed task, append an outcome note with provenance to `claude-second-brain` via the GitHub API; build a static link graph over vault wikilinks (zero-cost, no new infra); attempt M7 semantic retrieval only after measured lexical failures and a verified zero-cost path (per `memory/README.md` boundary).
- Files: `memory/`, `worker/tools_task.js`, `claude-second-brain` repo.
- Dependencies: P2, P3. Tests: existing memory suites (62 memory + 285 runtime registry) plus a write-back test.
- Success proof: after a real task, a vault note with provenance exists; retrieval returns it.

## P6 — Always-on free host + dogfood

- Problem: worker not activated; all execution is manual dispatch; no persistent host.
- Plan: activate a persistent free host per `ops/oracle-free/` (Oracle free tier + self-hosted runner bootstrap script already in repo) or Cloudflare free limits (100k req/day, 10 ms CPU); enable the daemon tool allowlist per `memory/README.md`; then dogfood: 10 consecutive real owner-repo tasks dispatched from chat with no human relay.
- Files: `ops/oracle-free/`, `deploy/`, `worker/`.
- Dependencies: P2–P4.
- Success proof: health endpoint reports worker active and execution enabled; a 10-task log with green PRs.

## Risks and watch items

- ~~Cloudflare deploy token expiry~~ resolved 2026-12-03: renewed, expires 2027-12-03. Deploy now runs automatically on push to `main`.
- Gemini free-tier quota: failover key merged (#146) but a real 429 is unproven; only controlled fault-injection tests exist. Do not burn quota to force one.
- Vercel deploy rate limiting observed (PR #136, 24 h).
- GitHub Actions free limits (6 h/job); local 14B model ~25 min/task and unreliable on real repos.
- P4 OIDC widening raises blast radius — keep path and repo allowlists strict.
- Documentation drift: `chatgpt-home/CURRENT_STATE.md` last checkpoint 2026-11-17; keep `docs/STATUS.md` the single live state doc.
- Scope boundary: this plan covers planning only. Implementation PRs wait for owner approval, phase by phase; code/tests/workflow changes remain Gemini-authored per standing rule; merges follow reviewer check + green CI.

## Priority order

1. PR backlog triage (P1 remainder) — now, near-zero cost.
2. P2 remainder: legacy workflow cleanup and one named execution path in the docs.
3. P2 → P3 → P4 → P5 → P6.
