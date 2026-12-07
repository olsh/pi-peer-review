# Plan Mode Extension

Adapted from Pi 1.8.0’s [Plan Mode](https://github.com/earendil-works/pi/tree/800bd82733d8ef7bbface0d9dc687b9bb857af19/packages/coding-agent/examples/extensions/plan-mode) under the [MIT license](LICENSE). Loaded by default with `pi-peer-review`. See the [package README](../../README.md#plan-mode-and-plan-advisor) for configuration.

- Run `/plan` (Ctrl+Alt+P or `--plan`) and request a numbered plan. `/plan <goal>` supplies a separate goal. Bold step titles become progress labels.
- Automatic feedback is off by default. Use `/plan-advisor-settings` to select a model and turn the advisor On. Legacy settings keep their model but start Off.
- **Execute**, **Stay**, and **Refine** operate on the clean plan. `/todos` shows progress. Standalone `<!-- [DONE:n] -->` comments (or legacy `[DONE:n]`) mark steps complete and update the checklist. Mode and progress follow the active branch.

## Revisions and warnings

When the advisor prompts a revision, Plan Mode aligns corresponding steps and compares their original Markdown, including the heading, goal, constraints, continuation lines, and nested blocks. Shared text appears once. The terminal strikes through removed spans and highlights additions. RPC and print use `⟦−old text⟧` and `⟦+new text⟧`. Inserted, deleted, substantially rewritten, or very large blocks use whole-line `−` and `+` prefixes instead. Version 2 stores the clean Markdown separately; both legacy line-diff formats still render and recover the clean plan.

Plan Mode adds no per-run request, context, evidence, or time budgets. Pi and the selected providers still enforce their own limits, and you can cancel a run at any time.

An invalid-draft warning means Plan Mode did not accept the primary planner’s reply. It does not mean the advisor rejected it. The expected format is an unfenced `Plan:` heading with top-level numbered steps. Standalone Markdown variants such as `## Plan` and `**Plan**:` also work. The warning reports the validation failure (for example, a missing heading or duplicate step numbers) without quoting the private reply. Failed, interrupted, and output-limited requests have separate messages. Warnings omit provider diagnostics. An invalid draft or an unsuccessful or cancelled review or revision never offers a plan for execution.

## Tools and data

The primary drafts and revises privately; its requests use Pi’s system-aware context filters. A local dispatcher uses Pi’s permission-checked nested calls without its own network requests. The primary can use Pi’s built-in `bash` if it is active. Plan Mode instructs the primary to inspect only, but does not filter shell commands or make Bash read-only. Disable Bash in Pi if you need shell-free planning. The advisor has no Bash access, and Bash output is not forwarded directly to it.

Active workspace-scoped native readers and `plan_git` are available to both models, subject to Pi permissions. `plan_git` can read root Git status, staged/unstaged diffs, and recent history. `plan_batch {}` lists available inspections or accepts `calls` with `name` and `args`. Other shells, writers, unrestricted runners and unverified custom/MCP tools stay out. These guards are not an OS sandbox.

With the advisor On, its provider receives the draft, explicit goal and unmodified Refine text (if any), workspace guidance and permitted inspection results. These can include uncommitted or ignored files. Ordinary chat history, reasoning and the primary’s private evidence are not forwarded to the advisor. Nested tool activity can appear in Pi’s RPC events and metadata; the final diff intentionally retains struck-through lines. Old transcripts are not rewritten.
