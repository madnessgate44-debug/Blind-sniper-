# Blind Sniper — OpenHands Audit (Phase 1)

TOOL DECLARATION
- Tools confirmed available this session: terminal (bash in sandbox), file editor, GitHub API via `$GITHUB_TOKEN`, outbound HTTPS, Gemini free-tier keys (`$GEMINI_POOL_1..7`), node v24, python 3.13, pytest, pyyaml.
- Tools requested but absent: bubblewrap (`bwrap`), running Docker daemon, `CLOUDFLARE_API_TOKEN`, deployed Worker URL/`BS_WORKER_URL`, GitHub Actions execution from this sandbox.
- No other access claimed.

Audit date: 2026-12-03. Repository: `madnessgate44-debug/Blind-sniper-`, default branch `main` at `fbb6957` (shallow clone). All claims below carry an inline tag: [V] verified by a command/read this session, [C] reported by repo docs, [I] inference, [A] assumption, [U] unknown, [B] blocker.

## 0. Test baseline (exact counts) [V]

Commands and results run in this sandbox:

| Suite | Command | Result |
|---|---|---|
| Python | `python3 -m pytest tests -q` | **534 passed, 2 skipped, 104 subtests passed** in ~20s |
| Worker (JS) | `cd worker && node --test test_*.mjs` | **279 tests, 279 pass, 0 fail, 0 skipped** |
| Coder action (JS) | `cd .github/coder && node --test test_*.mjs` | **347 tests, 326 pass, 20 fail, 1 skipped** |

The 20 coder-action failures are **environmental, not code defects** [V]: every failing test lives in `test_coder_sandbox.mjs` / `test_coder_ci.mjs` and drives `runSandboxed` with the `bwrap` backend. `which bwrap` returns nothing and the sandbox user is uid 10001 (cannot `apt-get install bubblewrap`). The failures are `spawn bwrap ENOENT`. On a runner with bubblewrap or a working Docker daemon these tests exercise the real sandbox. **NOT RUN in this sandbox** [B].

## 1. What this repository actually is [V]

Two execution paths exist:

1. **Canonical path (README, `docs/STATUS.md`):** chat (ChatGPT/Claude) → Cloudflare Worker MCP (`worker/`) → GitHub Actions `blind-sniper-coder.yml` → draft pull request.
2. **Legacy native path (`scripts/`, `api/`):** a Python runtime with durable queue, leases, a provider-swappable model worker, a native tool runtime, memory, a browser MCP server, and a read-only executor. README calls it "legacy: not an execution route any more, but its tests stay and keep running" [C].

The `worker/` MCP surface exposes [V]:
- read-only GitHub tools: `list_repositories`, `inspect_repository`, `read_file`, `search_code`, `list_issues`, `list_pull_requests`;
- task tools: `create_task`, `plan_task`, `request_approval`, `dispatch_agent`, `get_task_status`, `get_task_result`, `run_tests`;
- `blind_sniper_status`.

There is **no code-edit tool and no bash tool** in the MCP surface [V]. Code changes happen only by dispatching the `blind-sniper-coder.yml` workflow, which asks a model to produce edits, applies them, tests them in a sandbox, and opens a draft PR.

## 2. The coder pipeline (the closest thing to "Codex") [V]

`blind-sniper-coder.yml` jobs: `claim → prepare → test → (repair2 → prepare2 → test2 → repair3 → prepare3 → test3) → publish`.

- **claim**: OIDC-authenticated `POST /coder/claim`; the Worker plans the task (`worker/plan_core.js`, `worker/plan_provider.js`) and calls the model (`worker/coder_model.js`) to produce `{edits:[...]}`, then returns edits + `edits_sha256`.
- **prepare**: `.github/coder/coder_ci.mjs prepare` verifies the base SHA and a clean tree, applies edits, and writes `diff.patch` + `patch_sha256`.
- **test**: builds `.github/coder/Dockerfile.sandbox`, runs untrusted tests inside `docker` with `--network none`, records `summary.json`.
- **repair2/repair3**: bounded repair loop (max 3 rounds) via `POST /coder/repair`.
- **publish**: `coder_ci.mjs publish` commits, pushes branch `bs/<task_id>`, opens a **draft** PR, and posts the result back via `POST /coder/result`.

This loop is real code with strong invariants (path allowlists, edit-hash and patch-hash binding, OIDC, sandboxed tests, redaction) [V]. The following hard limits are also real [V]:

- **Scope is this repository only.** `GH_TASK_REPO = "Blind-sniper-"`, OIDC audience pinned to the Worker, and `plan_core.js` `PLAN_ROOTS = ['tests','scripts','docs']` — the planner may only propose, and the coder may only edit, files under `tests/`, `scripts/`, `docs/` [V]. A general target repository cannot be named.
- **Model provider is hard-coded to Google Gemini.** `coder_model.js` and `plan_provider.js` both POST to `https://generativelanguage.googleapis.com/v1beta/models/<model>:generateContent` [V]. Only the model *name* (`GEMINI_MODEL`, e.g. `gemini-flash-lite-latest` in `wrangler.toml`) is swappable, not the provider.
- **One-shot, no session.** Each task is a single plan→edit→test→PR pass; there is no interactive multi-turn session [V].
- **Planner has no key failover.** The edit model (`coder_wiring.js`) fails over between `GEMINI_API_KEY` and `GEMINI_API_KEY_2`; the planner (`plan_provider.js`) uses only `GEMINI_API_KEY` [V]. See FIX-1.

## 3. The native runtime (the closest thing to "Claude Code tools") [V]

`scripts/blind_sniper_model_worker.py` `NativeModelInvoker` speaks the **OpenAI-compatible chat-completions contract** with `BLIND_SNIPER_MODEL_BASE_URL` + `BLIND_SNIPER_MODEL_NAME` and an optional key [V]. This is a genuinely **provider-swappable** engine: any OpenAI-compatible endpoint works (Gemini's `/v1beta/openai` endpoint, local Ollama, OpenRouter free models, etc.).

`scripts/blind_sniper_tool_runtime.py` exposes native tools [V]:
- `repo.read_file`, `repo.write_file` (exact `allowed_paths`, no traversal, no symlink, atomic replace, forbidden-policy paths blocked);
- `verification.run` with a **fixed** command allowlist (`runtime-validator`, `unit-tests`);
- `agent.handoff`, plus browser tools (`browser.*`) behind host approval.

Tool calls are lease-gated through `DurableQueue` receipts; the model loop is bounded (`max_tool_rounds`, `max_tool_calls`) and the receipt records tool name + status [V]. **No bash/shell tool and no plugin loading exist by design** — the module docstring says "No shell string, dynamic import, plugin handoff or external agent is accepted" [V].

Known behavioural caveat, observed live in Phase 2 [V]: a model `PASS` receipt means "the model ran and its tool receipts did not fail"; it is **not** code acceptance, and a failed run can leave partial edits on disk (writes are not rolled back). This is documented in the module docstring and confirmed by simulation.

## 4. Skills, plugins, model swap

| Capability | State | Evidence |
|---|---|---|
| Skill discovery/routing | **Works** | `python3 scripts/find_skill.py "<need>"` ranks skills; `--validate` reports "PASS: 47 skills indexed (14 native, 33 mirror)" [V] |
| Skill adaptation (Claude Code → native) | **Works (draft)** | `scripts/adapt_skill.py <SKILL.md>` parses frontmatter and emits a native contract; body is a placeholder scaffold, "does not activate anything" [V] |
| Skill **execution** | **Not implemented by design** | `.github/coder/body_compat.js` exports `EXECUTION_ALLOWED = false`; skills are text the host model reads [V] |
| Plugin discovery (Claude Code) | **Works for reporting only** | `body_compat.js` reads `.claude-plugin/marketplace.json` + `plugin.json` + plugin `skills/` and lists them; it does not run them [V] |
| Plugin **loading and running** | **Not implemented** | No code path executes a plugin; discovery only feeds the PR-body manifest [V] |
| Model swap (native runtime) | **Works** | `BLIND_SNIPER_MODEL_BASE_URL`/`_NAME`; proven live in Phase 2 with two different Gemini models, no code change [V] |
| Model swap (Worker coder) | **Name only** | provider URL hard-coded to Gemini [V] |

## 5. End-to-end status

### Works end to end (verified this session)
- Test suites run and are green except the sandbox tests that need `bwrap`/Docker (Section 0).
- The coder **plan → model edits → validated apply → real patch** pipeline produces a correct patch on a real repo (Phase 2, Simulation 1) [V].
- The native runtime **read → write → run tests** loop with a real free model implements a feature and passes tests (Phase 2, Simulation 2) [V].
- The native engine swaps models with no code change (Phase 2, Simulation 2b) [V].
- Skill routing, skill adaptation, and Claude Code plugin *discovery* work (Phase 2, Simulation 3) [V].

### Stubbed, simulated, or unverified
- **Live chat → Worker → Actions round trip:** NOT RUN here. Needs a deployed Worker (`BS_WORKER_URL`), `CLOUDFLARE_API_TOKEN`, and Actions [B].
- **Sandboxed test execution (`bwrap`/Docker):** NOT RUN here (no `bwrap`, no Docker daemon) [B]. Code paths exist and are unit-tested except the 20 env-blocked tests.
- **Draft PR creation / merge:** the `publish` hop is code, but not executed here; no live PR was opened by the runtime in this audit [U].
- **Plugin execution / interactive session / bash tool:** not implemented [V].

## 6. Gaps against the two targets

### (a) As Codex — task intake, repo edit, tests, PR, result back
- Task intake: **partial** — MCP `create_task`/`plan_task`/`dispatch_agent` exist; live ChatGPT→Worker call unverified here [U].
- Repo edit: **partial** — real, but limited to `tests/`,`scripts/`,`docs/` in **this one repository**; cannot target another repo [V].
- Tests: **real** — sandboxed Docker/bwrap runner; unverified in this sandbox only because the backend is absent [B].
- PR: **code present** — draft PR via `publish`; unverified live here [U].
- Result back: **code present** — `POST /coder/result` + `get_task_result`; unverified live here [U].
- Model engine: **not swappable** in this path (Gemini-only) [V].

### (b) As Claude Code — interactive session, tools, plugins/skills, model swap
- Interactive session: **absent** — one-shot tasks only [V].
- Tools read/edit/bash: **partial** — read + whole-file write + fixed verification commands in the native runtime; **no bash**, no line-edit [V].
- Plugins/skills loading and running: **loading/discovery only**, execution disabled (`EXECUTION_ALLOWED=false`) [V].
- Model swap: **works in the native runtime**, not in the Worker coder [V].

## 7. Verdict (Phase 1)
Blind Sniper is a real, well-guarded **single-repository, docs/scripts/tests-only, Gemini-driven, one-shot coder** with a separate **provider-swappable, one-shot native agent runtime**. It is **not yet** a general Codex (no target-repo selection, no live-proven chat→PR round trip) and **not** a Claude Code equivalent (no session, no bash, no plugin/skill execution). See `SIMULATION.md` for what was actually run and `FIXES.md` for what was fixed.

COMPLIANCE HEADER
- Outcome claimed: COMPLETED — Phase 1 audit written with exact test counts and evidence-tagged gaps.
- Tools confirmed this session: terminal, file editor, pytest, node, Gemini free-tier keys, outbound HTTPS.
- Tools absent / not claimed: bwrap, Docker daemon, Cloudflare token, live Actions execution.
- Evidence refs: test runs (Section 0), code reads (`worker/*.js`, `scripts/*.py`, `.github/coder/*`, `chatgpt-home/CODEX_RUNTIME_ARCHITECTURE.md`).
- Requirements: R1 audit files written — COMPLETED (this file + SIMULATION.md + FIXES.md); R2 exact test counts — VERIFIED (534/2 skip; 279/279; 326/347); R3 works/stubbed/gaps listed — COMPLETED.
- Checks run (Verification Ledger):
  `python3 -m pytest tests -q` -> exit 0 -> PASS -> 2026-12-03
  `cd worker && node --test test_*.mjs` -> exit 0 -> PASS (279) -> 2026-12-03
  `cd .github/coder && node --test test_*.mjs` -> exit 1 -> FAIL 20 (bwrap absent) -> 2026-12-03
- Changed files: `docs/openhands-audit/AUDIT.md` (new).
- Regressions checked: N/A (docs only).
- Not attempted / out of scope: live Worker/Actions round trip, Docker sandbox run.
- Blockers / unknowns: bwrap/Docker/Cloudflare absent; live PR hop unverified.
- Repo/PR/deploy state: branch `main` @ `fbb6957`; no PR yet.
- Unsupported claims removed: Y
- Claim tags applied inline in body: Y
