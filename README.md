# Blind Sniper

This repository is **Blind Sniper**: the owner's own coding agent, controlled from ChatGPT and GitHub.

- Operating home and rules: `chatgpt-home/` and `ENGINEERING_EXECUTION_OS.md`
- Runtime and tools: `scripts/`, `tests/`, `docs/`, `.blind-sniper/`
- Model-coder workflow and trusted CI runner: `.github/coder/` and `.github/workflows/blind-sniper-coder*.yml`

## Miss Noor static preview (also hosted here)

The repository root also serves a static preview build of the Miss Noor app on GitHub Pages. It is a build output only, not the app source. The app source lives in the separate repository `madnessgate44-debug/Amina`. The preview files (`index.html`, `404.html`, `sw.js`, `manifest.webmanifest`, `icon*`, `assets/`, `.nojekyll`) and the live URL are unchanged and are not part of Blind Sniper's code.

Live preview build of the Miss Noor app.

**Live site:** https://madnessgate44-debug.github.io/Blind-sniper-/

Miss Noor is an AI school companion for a Grade 5 learner (École Girard,
Alexandria — French track, Egyptian curriculum). Navigation: HOME | FEED |
LIBRARY | NOUR.

### Repository history note

On 2026-10-25 the root of this repository was changed to host the Miss Noor preview (commit 55ee9bf). The earlier prototype is preserved in the git tag `archive/pre-miss-noor-2026-10-25`. Blind Sniper development continued in this same repository afterwards and is the repository's purpose.

### How this build is produced

From the `madnessgate44-debug/Amina` repository:

```bash
npx vite build --base=/Blind-sniper-/
# then copy dist/* to the root of this repository
```

### Limits of this static preview

GitHub Pages serves static files only. The AI routes defined in Amina's
`server.ts` (`/api/chat`, `/api/tutor-*`, `/api/stt`, `/api/tts`,
`/api/check-homework`, `/api/reconstruct-day`) are not present here, so tutor
chat and speech fall back to the app's built-in offline copy. Everything else is
fully browsable: onboarding, HOME, FEED, LIBRARY, NOUR, save/revisit, My Books.

Live model answers require the server target.
