# Plan Mode Extension

Adapted from Pi 1.8.0’s [Plan Mode](https://github.com/earendil-works/pi/tree/800bd82733d8ef7bbface0d9dc687b9bb857af19/packages/coding-agent/examples/extensions/plan-mode) under the [MIT license](LICENSE). See the [package README](../../README.md#optional-automatic-plan-advisor) for installation.

- Run `/plan` (Ctrl+Alt+P or `--plan`) and request a numbered plan. `/plan <goal>` supplies a separate goal. Bold step titles become progress labels.
- Use `/plan-advisor-settings` to select a model and turn the advisor On. Legacy settings keep their model but start Off.
- Chat shows only the final plan: removals are struck through and additions highlighted. RPC and print use `−` and `+` markers. Failed or cancelled reviews never offer the draft for execution.
- **Execute**, **Stay**, and **Refine** operate on the clean plan. `/todos` shows progress. Standalone `<!-- [DONE:n] -->` comments (or legacy `[DONE:n]`) mark steps complete and update the checklist. Mode and progress follow the active branch.

## Tools and data

The primary drafts and revises privately; its requests use Pi’s system-aware context filters. A local dispatcher uses Pi’s permission-checked nested calls without its own network requests. Active workspace-scoped native readers and `plan_git` are shared automatically, subject to Pi permissions. `plan_git` can read root Git status, staged/unstaged diffs, and recent history. `plan_batch {}` lists available inspections or accepts up to four `calls` with `name` and `args`. Shells, writers, unrestricted runners and unverified custom/MCP tools stay out. These guards are not an OS sandbox.

With the advisor On, its provider receives the draft, explicit goal and unmodified Refine text (if any), workspace guidance and permitted inspection results. These can include uncommitted or ignored files. Ordinary chat history, reasoning and the primary’s private evidence are not forwarded to the advisor. Nested tool activity can appear in Pi’s RPC events and metadata; the final diff intentionally retains struck-through lines. Old transcripts are not rewritten.
