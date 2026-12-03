# Blind Sniper — Next Build (owner decision 2026-12-03)

Owner decision: Blind Sniper must become a general multi-repo agent with a session, plugin execution, and a provider-level swappable engine. Build order, each a small tested PR:

1. **Session + bash tool** (this PR)
2. Plugin and skill execution (not just loading)
3. Multi-repo targeting
4. Provider-level engine swap

## Item 1 — Session + bash tool (implemented here)

### Goal
A durable, multi-turn conversation the owner can drive, with a real shell tool, without giving the model unrestricted, ungated shell.

### Design

**Session layer — `scripts/blind_sniper_session.py`**
- `SessionStore(state_dir, session_id)` keeps an ordered transcript (`user`/`assistant` turns) in one atomic JSON file per session, stored **outside** the repository. Writes are temp-file + `os.replace` + `fsync`; content is redacted before persist.
- `run_session_turn(queue, worker, spec, store, instruction, ...)` runs exactly one durable task per turn (`<session>:t<n>`), and passes the prior turns to the model as **explicit** `prior_messages`.
- Why not relax `AgentSpec.fresh_context`? The existing invariant ("model agents run with a fresh context") is a tested security property. A session does **not** reintroduce hidden server-side memory: each call is still isolated, and the caller passes prior turns explicitly as untrusted data. The system prompt says so.
- `prior_messages` is validated at the transport boundary: list of `{role in user|assistant, content: str}` only; anything else raises `ModelWorkerError`.

**Bash tool — `shell.run` in `scripts/blind_sniper_tool_runtime.py`**
Bounded, not unrestricted. It runs `/bin/sh -c <command>` in the workspace root only when **all** hold:
- `shell.run` is in the agent's `tool_allowlist`;
- `permission_profile == "workspace_write"`;
- host sets `BLIND_SNIPER_SHELL_ALLOWED=1`;
- the executable token is on the host allowlist (`BLIND_SNIPER_SHELL_ALLOWLIST` override; default: python, pytest, ls, cat, grep, find, git, node, npm, make, …);
- the command matches no destructive denylist pattern (`rm -rf /`, `mkfs`, `dd if=`, fork bomb, …);
- `timeout_seconds` is within bounds; stdout/stderr are capped and redacted.

The child environment is sanitized: only `PATH`, `PYTHONUNBUFFERED`, `LANG`, `LC_ALL`, a throwaway `HOME`, `TMPDIR`, `GIT_TERMINAL_PROMPT`. Parent secrets (e.g. model API keys) are **not** inherited — covered by a test.

`ponytail:` The first-token allowlist is coarse; a real policy engine (per-command argument validation, network egress rules) is the upgrade path.

### What is proven (ran for real in this sandbox)
- `python3 -m pytest tests/test_blind_sniper_shell_tool.py tests/test_blind_sniper_session.py -q` → **14 passed**.
- `python3 -m pytest tests -q` → **548 passed, 2 skipped** (no regressions; +14 new).
- A real two-turn session against a live free model, where turn 1 uses `shell.run` to inspect and run tests and turn 2 uses the transcript plus `repo.write_file` + `shell.run` to fix the failing test — see the PR body for the captured transcript.

### What is not proven
- Cross-process durability under a crash mid-turn (the store is atomic per write, but the queue/transcript are not one transaction).
- Multi-repo, plugin execution, provider swap — items 2–4, not built yet.
- Re-using the same session task ID after a failed turn will be rejected by the queue's payload-digest binding; a session resume needs a new turn number (the next turn is always `<session>:t<count+1>`, so this is the normal path).

## Items 2–4 (not built)

- **2. Plugin/skill execution:** today `body_compat.js` discovers and loads skills/plugins but `EXECUTION_ALLOWED=false`. Executing them needs a capability model (which tools a skill may call), a manifest, and a sandboxed runner.
- **3. Multi-repo targeting:** the coder binds `GH_TASK_REPO`, an OIDC audience, and `PLAN_ROOTS=['tests','scripts','docs']`. Widening this is a security decision: per-repo allowlist, scoped tokens, and a clone/checkout boundary.
- **4. Provider-level engine swap:** the Worker coder hard-codes Gemini `generateContent`. The native runtime is already provider-swappable via `BLIND_SNIPER_MODEL_BASE_URL`; the coder needs an adapter layer (OpenAI-compatible first) and a config entry, with no paid fallback.
