# Latest verified checkpoint — 2026-12-04

- [VERIFIED] Main remains at `843230abf181db8230c0f87b97354cfdf9b9eeca` (PR #164: bounded native shell + durable multi-turn session). This is the last observed main commit before the current feature branch.
- [VERIFIED] PR #112 remains open. A separate dedicated ChatGPT session proved live task-status read and one bounded docs-only coder task through MCP Worker → GitHub Actions → draft PR #159. This proves the narrow Worker coder route, not direct access to the native Python runtime.
- [VERIFIED] The native Python runtime now has the merged session layer and bounded shell tool. No evidence establishes that this runtime is connected to ChatGPT in this current session or running on a persistent host.
- [IN PROGRESS] Branch `feat/native-skill-execution` adds a manifest-driven `skill.run` vertical slice, host gate, nested lease-bound receipts, runtime validation and tests. It is not merged or accepted; exact-head CI passed (Runtime Registry #1072, Pytest Gate #25, Browser Adapter #367, Environment Validation #1112, OS Compliance #2853, Memory Tests #164); independent audit remains pending.
- [NOT IMPLEMENTED] General external plugin adapters, multi-repository targeting and provider parity for the Worker coder remain future work.
- [UNKNOWN] Always-on host, live native provider execution, cross-process crash consistency, and independent revocation/audit receipt requirements remain unproven or incomplete.

The older status snapshot below was written on 2026-12-01 and is retained as historical context; its counts and gap statements must not override this checkpoint.

# Blind Sniper — Status

Rebuilt from live evidence on 2026-12-01 (read-only audit). The previous version of this file was stale: it claimed 29 test files and a README describing the wrong app. Both are fixed.

## What exists (verified 2026-12-01)

- Repo: `madnessgate44-debug/Blind-sniper-`, 440 files, default branch `main` at `65e91444` (2026-12-01).
- Purpose: standalone coding-agent runtime controlled from chat (ChatGPT / Claude) via a Cloudflare Worker MCP endpoint that dispatches a GitHub Actions coder.
- Worker/coder path (JavaScript, `worker/` + `.github/coder/`): goal-only planning with validated scope, bounded repair loop (max 3 attempts), draft PR creation with real test counts and provenance hashes. Evidence: PR #144 (530 tests pass), PR #149 (538 tests pass), coder workflow run 20 SUCCESS (2026-11-30).
- Worker test suite: 279/279 PASS locally on `65e91444` via `node --test worker/test_*.mjs` (run during audit, 2026-12-01).
- Python runtime (`scripts/`, `api/`): daemon, durable queue, private task store, memory subsystem M1–M6 (capture, consolidation, lexical retrieval, agent handoff), MCP stdio server, browser adapter. 538 test functions across 46 files (static count; full pytest run not executed in this audit — the repo requires Python 3.12).
- On 2026-12-03, four workflows were disabled manually (`blind-sniper-executor.yml`, `blind-sniper-allowlisted-executor.yml`, `blind-sniper-live-local-model.yml`, and `blind-sniper-daemon-once-smoke.yml`) after the `agent_smoke` task kind was removed from the Worker task tools, leaving `blind-sniper-coder.yml` as the sole execution route and keeping `blind-sniper-runtime.yml` active only as a test/registry workflow dispatched by the `run_tests` tool.
- Production: `https://blind-sniper-runtime.vercel.app/api/health` returns `worker: not_activated`, `task_execution_enabled: false` (checked 2026-12-01).
- MCP endpoint `bs-mcp-status.madnessgate44.workers.dev/mcp` returns HTTP 401 without credentials — owner-only gate verified.
- Auto-approve is limited to `scripts/` and `tests/` paths (PR #145, merged); no auto-merge to main. Gemini API key failover via `GEMINI_API_KEY_2` (PR #146, merged).

## What is documentation only

- `chatgpt-home/`: 14 agent definitions, 14 skills, 30 vendored OpenHands skills, 19 OpenHands agent profiles — markdown definitions; no process executes them as independent agents.
- `chatgpt-home/CURRENT_STATE.md`: last checkpoint 2026-11-17; roughly 25 PRs merged since. Not current.
- Blind Sniper does not invoke Codex CLI anywhere in its code (grep over all `.py`/`.js`/`.mjs`, 2026-12-01). It is its own runtime; Codex on Cloud Shell is a separate project (issue #98, #100).
- "Graph Memory": no repository, folder, note, or tool by that name exists anywhere in the owner's GitHub or memory vaults (checked 2026-12-01). What exists: wikilinks inside the `claude-second-brain` Obsidian vault, and this repo's lexical memory subsystem (M7 semantic/vector retrieval is deferred per `memory/README.md`).

## Gaps (verified blockers to "own Codex, driven from chat")

1. No always-on host: the worker is not activated; every execution path is a manual workflow dispatch. A task sent from chat cannot start by itself.
2. No proven ChatGPT-to-runtime call: the MCP endpoint exists and is owner-gated, but no live call from the ChatGPT app is verified. Issues #100 and #112 are open.
3. One-shot tasks only: no multi-turn session, no target-repository parameter (OIDC is pinned to this repository and the coder workflow), and no merge step — 26 PRs are open, 24 of them drafts, none merged since 2026-11-30.
4. Single engine on free-tier quota: Gemini free tier plus a failover key. Local 14B fallback is ~25 minutes per task and failed real-repo work more than once.
5. Lexical memory only: no semantic retrieval, no graph, and no write-back to the shared vault after tasks.
6. No test gate on main: the pytest gate is still a draft PR (#151); most open PRs never ran the Python suite.

## How to run / test

- Worker tests: `node --test worker/test_*.mjs` (279 tests).
- Python tests: `python -m pytest tests -q` (requires Python 3.12; PR #151 adds this as a CI gate).
- Production autonomous execution remains NO-GO until a persistent host and provider secrets are configured. Never paste secret values into chat or commit them.

## Execution plan (proposed 2026-12-02; P2 in progress since 2026-12-03)

P2 status - the legacy dispatch workflows above are disabled, agent_smoke was removed from the Worker task tools, docs now name the canonical path; the remaining phase work is unchanged.

P0 truth baseline (this PR) → P1 quality gate (merge #151, protect main) → P2 one canonical execution path → P3 proven ChatGPT control (#112) → P4 multi-turn session parity, first target repo: Amina → P5 working memory (semantic + graph + write-back) → P6 free always-on host and 10 real tasks on owner repos.
