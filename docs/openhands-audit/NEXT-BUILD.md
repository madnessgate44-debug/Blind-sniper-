# Blind Sniper — Next Build (owner decision 2026-12-03)

Owner decision: Blind Sniper must become a general multi-repo agent with a session, plugin execution, and a provider-level swappable engine. Build order, each a small tested PR:

1. **Session + bash tool** — implemented and merged in PR #164.
2. **Plugin and skill execution** — native skill execution vertical slice in progress in this PR.
3. Multi-repo targeting.
4. Provider-level engine swap.

## Item 1 — Session + bash tool (implemented in PR #164)

The session and bounded shell design and evidence are recorded in the merged PR #164 and the commit history. Remaining limitations: cross-process crash consistency between queue and transcript, and the coarse first-token shell allowlist / absent network-egress policy.

## Item 2 — Native skill execution (vertical slice; exact-head CI passed, independent audit pending)

### Goal
Turn a registered native skill into a real, bounded sequence of native tool calls. Skill definitions must not gain authority from their text or choose arbitrary code, tools, paths, network destinations, or permissions.

### Implementation
- chatgpt-home/runtime/skills.execution.json is the executable manifest. It is separate from the discovery/reference index skills.index.json.
- skill.run is a registered native model tool. It resolves one manifest ID and executes its declarative steps through NativeToolRuntime.execute.
- The first skill, runtime-self-check, runs the fixed native registry validator and unit-test commands.
- The host must set BLIND_SNIPER_SKILLS_ALLOWED=1; an optional BLIND_SNIPER_SKILL_ALLOWLIST narrows enabled skill IDs.
- Every nested tool must also appear in the invoking agent's tool_allowlist. Nested calls use distinct deterministic IDs and receive their own lease-bound queue start/completion receipts; the outer skill call receives its own receipt.
- The runtime and registry validator fail closed on unknown IDs, malformed manifests, duplicate steps, extra arguments, unsupported tool names, and unsupported command IDs.

### Deliberate limits in this first increment
- Executable skill steps are restricted to verification.run with the two fixed command IDs. No shell, repository writes, arbitrary Python, dynamic imports, arbitrary network, or browser operations can be invoked through a skill.
- The 14 native skill documents and 33 mirrored reference skill files remain guidance/reference material unless separately represented in the executable manifest.
- External plugins are **not** implemented by this skill runner. They require separately reviewed native adapters and must not turn imported plugin files into executable code.
- Exact-head CI and focused tests have passed (PR #165); the feature remains unaccepted until the required independent audit returns PASS.

## Items 3–4 (not built)

- **3. Multi-repo targeting:** the coder binds GH_TASK_REPO, an OIDC audience, and PLAN_ROOTS=['tests','scripts','docs']. Widening this is a security decision: per-repo allowlist, scoped tokens, and a clone/checkout boundary.
- **4. Provider-level engine swap:** the Worker coder hard-codes Gemini generateContent. The native runtime is already provider-swappable via BLIND_SNIPER_MODEL_BASE_URL; the coder needs an adapter layer (OpenAI-compatible first) and a config entry, with no paid fallback.
