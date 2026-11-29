# Authority Delegation — Claude Code Sessions

**Issued by:** Owner (Ahmed)
**Effective:** 2026-11-29
**Scope:** `madnessgate44-debug/Blind-sniper-` only
**Governing OS:** ENGINEERING_EXECUTION_OS.md v2.3
**ChatGPT equivalent:** chatgpt-home/AUTHORITY_DELEGATION.md

## Granted actions (no per-action approval required)

Within `madnessgate44-debug/Blind-sniper-` only:

- Repository file creation, editing, and deletion
- Commits and pushes to any branch including the default branch
- Branch creation
- PR creation, updates, comments, closure, and merge
- Issue creation, updates, comments, and closure
- CI read operations (run status, logs, artifacts)
- Application, test, dependency manifest, configuration, and CI/CD workflow changes
- State and documentation updates
- Releases and deployments through existing authorized infrastructure

## Exclusions (always require explicit in-session Owner authorization)

- Payment, subscriptions, paid compute, or card use
- Force-push, Git history rewrite, repository deletion, transfer, or visibility change
- Account, collaborator, or organization permission changes
- Secret or credential disclosure, mutation, or creation
- Publishing private memory, personal data, raw transcripts, or private attachments to this public repository
- Work in any repository other than `madnessgate44-debug/Blind-sniper-`
- Any action prohibited by platform safety or unavailable tool permissions

## Verification

This delegation is declarative. It does not substitute for actual tool permissions. Claude Code must verify that available tools support the intended action before claiming authority to perform it.

The Owner may revoke or narrow this delegation at any time by direct instruction. Platform safety and actual tool permissions always prevail.

## Activation check

On every session start, confirm:
- [ ] This file is loaded
- [ ] `ENGINEERING_EXECUTION_OS.md` is loaded
- [ ] `claude-home/CLAUDE_OS.md` is loaded
- [ ] Available tools are declared in the TOOL DECLARATION
