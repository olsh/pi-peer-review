# pi-peer-review development

- Use native Pi infrastructure and existing provider authentication; never require external AI CLIs at runtime.
- Preserve the pinned original Codex criteria. Keep transport and debate policy separate.
- Start each review with clean reviewer context. Retain the exact reviewer and its context throughout the discussion, and retain the original primary session.
- Inherit skills, MCP and relevant environment resources via supported APIs. Make tool permission exclusions visible; do not recreate external connections merely to get tool access.
- Peer review only finds and discusses issues. Never require or track fixes, verify fix commits, run a cleanup pass, or block a push because a finding is confirmed, disputed, or unresolved.
- Never force consensus or hide disputes. Do not signal readiness to push after an unsuccessful or cancelled review.
- Defer supported agent pushes for discussion, then hand off the original push target to the main session without checking the tip again. Do not execute or rewrite pushes, or intercept operator commands. Avoid recursive review and push loops. Never automatically amend or rewrite history.
- Support native Windows and Linux (and macOS where Pi supports it). Prefer argv-based Git invocation over shell parsing or platform-specific commands.
- Keep protocol, Git and workflow policy testable without model calls. Test boundary cases using temporary repositories and bare remotes.
- Never expose or commit secrets, personal configuration, or sensitive review transcripts.
- Run tests, type checking and linting before declaring work complete. Do not describe mocked tests as live-provider verification.
