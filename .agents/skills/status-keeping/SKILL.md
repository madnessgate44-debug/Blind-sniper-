---
name: status-keeping
description: Use at start of day or on status command. Produces per-app state, blocker, and next action.
---
Read memory files for all 5 apps.
For each app: last merged PR, current open issues, any failing checks.
Surface blockers first — anything blocking a merge or a session.
State one next action per app. No options.
Output as table: App | State | Blocker | Next Action.

Checklist

 All 5 apps covered
 Blockers on top
 One next action — not a menu
 No stale data older than last session
 Table fits a phone screen (≤5 columns)
