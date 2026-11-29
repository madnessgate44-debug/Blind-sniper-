# Blind Sniper coder pipeline note

This document outlines the Blind Sniper coder pipeline:

1.  **Task Creation**: New tasks are initiated.
2.  **Policy Approval**: Tasks undergo policy approval, specifically for documentation-only paths.
3.  **Workflow Dispatch**: Approved tasks are dispatched to a GitHub Actions workflow.
4.  **Sandbox Testing**: Code changes are tested within a secure sandbox environment.
5.  **Branch Publication**: Upon successful testing, changes are published to a `bs/` task branch for review.
