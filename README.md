# Blind Sniper OS

Autonomous operating system for ChatGPT (Codex) and Claude Code.

**Repository:** `madnessgate44-debug/Blind-sniper-`
**Status:** Active development. Production execution: NO-GO pending secret configuration.

## What this repository is

Blind Sniper is a standalone AI operating system controlled through conversational interfaces. It provides a unified control plane, task lifecycle, skill registry, agent hierarchy, and execution runtime that works with both ChatGPT (via Codex) and Claude Code.

## Entry points

- **ChatGPT / Codex:** Load `chatgpt-home/BLIND_SNIPER.md`
- **Claude Code:** Load `claude-home/CLAUDE.md`
- **Engineering rules:** `ENGINEERING_EXECUTION_OS.md`

## Execution path

The canonical execution path is: chat (ChatGPT or Claude) -> Cloudflare Worker MCP in `worker/` -> `.github/workflows/blind-sniper-coder.yml` -> draft pull request. The Python runtime under `scripts/` and `api/` is legacy: it is not an execution route any more, but its tests stay and keep running.

On 2026-12-03, four workflows were disabled manually (`blind-sniper-executor.yml`, `blind-sniper-allowlisted-executor.yml`, `blind-sniper-live-local-model.yml`, and `blind-sniper-daemon-once-smoke.yml`) after the `agent_smoke` task kind was removed from the Worker task tools.

## GitHub Pages

This repository also hosts a static preview of the Miss Noor app at:
https://madnessgate44-debug.github.io/Blind-sniper-/

The preview files (index.html, assets/, sw.js, manifest.webmanifest, icons) are preserved and untouched. They are unrelated to the Blind Sniper OS.

## Secrets required for live execution

Configure in GitHub Actions → Settings → Secrets:
- `BLIND_SNIPER_LEDGER_TOKEN` — least-privilege token for the private continuity repository
- `BLIND_SNIPER_MODEL_API_KEY` — model provider API key (Gemini Free tier or OpenAI-compatible)

Do not paste secret values into chat or commit them to this repository.
