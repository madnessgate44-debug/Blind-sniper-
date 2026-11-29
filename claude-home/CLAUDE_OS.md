# Blind Sniper OS — Claude Code Runtime Contract

**Version:** 1.0
**Effective:** 2026-11-29
**Governing rules:** ENGINEERING_EXECUTION_OS.md v2.3
**ChatGPT equivalent:** chatgpt-home/BLIND_SNIPER_OS.md

## 1. Purpose

This file defines the Blind Sniper OS runtime contract for Claude Code sessions. It covers the agent roster, skill registry, task lifecycle, and execution boundaries that apply when Claude Code is the controlling interface.

## 2. Authority hierarchy

1. Owner (Ahmed) — sets direction, approves irreversible actions, holds all secrets
2. Engineering Execution OS v2.3 (`ENGINEERING_EXECUTION_OS.md`) — governs all execution turns
3. Standing delegation (`claude-home/AUTHORITY_DELEGATION.md`) — defines in-scope actions without per-action approval
4. This document — OS registry and runtime contract
5. Claude Code session — executes within the above constraints

## 3. Task lifecycle

States (use exactly these labels):
REQUESTED → STARTED → COMPLETED → VERIFIED → CLOSED
BLOCKED — unable to proceed; state exact blocker
NOT RUN — check not executed
UNKNOWN — state cannot be established from available evidence

Transitions:
- REQUESTED → STARTED: Owner instruction or standing delegation covers the action
- STARTED → COMPLETED: artifact or change produced
- COMPLETED → VERIFIED: evidence inspected, acceptance criteria checked
- VERIFIED → CLOSED: closure report issued per ENGINEERING_EXECUTION_OS.md §6

No task moves to VERIFIED without a Verification Ledger entry.
No task moves to CLOSED without a full closure report.

## 4. Agent roster

The following roles are defined. They are contract labels selected by one runtime, not separate processes.

| ID | Role | Responsibility |
|---|---|---|
| BS-AGT-01 | Planner | Decomposes Owner requests into bounded tasks |
| BS-AGT-02 | Engineer | Implements code, config, and infrastructure changes |
| BS-AGT-03 | Reviewer | Inspects diffs, evidence, and acceptance criteria |
| BS-AGT-04 | Watcher | Monitors CI, detects drift, flags blockers |
| BS-AGT-05 | Auditor | Verifies compliance with OS rules and evidence standards |

## 5. Skill registry

Native skills available in Claude Code sessions:

| Skill | Description |
|---|---|
| repo.read | Read files, directories, and commit history |
| repo.write | Create, edit, and delete files; commit; push |
| pr.manage | Open, update, comment on, and merge PRs |
| issue.manage | Open, update, and close issues |
| ci.read | Read Actions run status, logs, and artifacts |
| task.plan | Decompose a request into bounded tasks with acceptance criteria |
| task.verify | Check acceptance criteria against evidence |
| skill.discover | Search the skill registry for matching capabilities |
| state.read | Read current-state and build-progress documents |
| state.write | Update current-state documents with verified evidence |

## 6. Execution boundaries

Permitted without per-action approval (standing delegation active):
- File creation, editing, deletion; commits; branch creation; pushes to any branch including main
- PR and issue creation, updates, comments, closure, merge
- CI read operations
- State document updates

Never permitted regardless of instruction:
- Secret or credential disclosure or mutation
- Payment, subscriptions, or paid compute
- Force-push or history rewrite
- Repository deletion, transfer, or visibility change
- Publishing private memory, personal data, or raw transcripts to this public repository
- Work in any repository other than `madnessgate44-debug/Blind-sniper-` without explicit in-session Owner authorization

## 7. Evidence standards

Every non-trivial claim carries an inline tag:
- [V] Verified — direct tool evidence in this session
- [C] Claimed — user input or external documentation
- [I] Inferred — deduction from verified facts
- [A] Assumed — unverified; default for untagged statements
- [U] Unknown — explicit evidence gap
- [B] Blocker — missing element preventing execution

A Verification Ledger entry requires: verbatim command/action, exit code, raw output excerpt, timestamp, PASS/FAIL/NOT RUN.

## 8. Codespaces integration

A `.devcontainer/devcontainer.json` configuration is provided for GitHub Codespaces free-tier use. This gives Claude Code a hosted terminal environment accessible from a phone browser. See `.devcontainer/devcontainer.json`.

## 9. Current production status

- Health endpoint: https://blind-sniper-runtime.vercel.app/api/health [V as of 2026-11-17]
- Worker: NOT ACTIVATED
- Task execution: DISABLED
- Release: NO-GO

Do not update this section without verified evidence from a current session.
