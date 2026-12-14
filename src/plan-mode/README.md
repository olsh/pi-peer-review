# Plan Mode Extension

Adapted from Pi 1.8.0’s [Plan Mode](https://github.com/earendil-works/pi/tree/800bd82733d8ef7bbface0d9dc687b9bb857af19/packages/coding-agent/examples/extensions/plan-mode) under the [MIT license](LICENSE). Loaded by default with `pi-peer-review`. See the [package README](../../README.md#plan-mode-and-plan-advisor) for configuration.

- Run `/plan` (Ctrl+Alt+P or `--plan`) and describe what to plan. `/plan <goal>` supplies a separate goal. Plan Mode numbers the steps and uses their titles as progress labels.
- Start with an explicit request such as “Let’s brainstorm.” Plan Mode discusses options and asks focused questions without submitting a plan on that turn. Continue the discussion by answering normally. Once the planner has enough answers, it can submit a plan for approval; the advisor and Execute menu only apply to that plan. The discussion carries across session resume.
- Automatic feedback is off by default. Use `/plan-advisor-settings` to select a model and turn the advisor On. Legacy settings keep their model but start Off.
- **Execute**, **Stay**, and **Refine** operate on the clean plan. `/todos` shows progress. Standalone `<!-- [DONE:n] -->` comments (or legacy `[DONE:n]`) mark steps complete and update the checklist. Mode and progress follow the active branch.

## Revisions and warnings

When the advisor prompts a revision, Plan Mode publishes the revised Markdown without a diff. Below it, before **Execute**, **Stay**, and **Refine**, a short recap shows each suggestion as **Accepted**, **Discarded**, or **Not reported**. The planner selects a suggestion category and reason code in the same revision pass; the recap renders only fixed labels, not free text. The advisor does not review the revision again. Missing, invalid, or duplicate decisions are not inferred. If there were no material gaps, the recap says so in one line. If the advisor is off or the run fails or is cancelled, no recap is shown.

The recap is a terminal/RPC UI notification, not part of the plan, saved history, model context, execution input, or print output. The recap never interpolates critique, workspace evidence, or free-form model text. Print mode and other non-UI runs request just the revised Markdown, with no decision report. Older saved plan diffs are still read as clean plans; existing transcripts are not rewritten.

Plan Mode adds no per-run request, context, evidence, or time budgets. Pi and the selected providers still enforce their own limits, and you can cancel a run at any time.

The primary submits drafts and revisions as structured steps through `plan_submit`. This private output channel cannot execute tools or start work. Plan Mode validates the steps and generates the Markdown heading, numbering, and checklist itself. The primary model must support tool calls; a free-form Markdown reply is not treated as a plan.

An invalid-draft warning means Plan Mode did not accept the primary planner’s submission, not that the advisor rejected it. Plan Mode saves the failure reason as a `plan-failure` entry in Pi session history, without quoting the private reply or provider diagnostics. An invalid draft or an unsuccessful or cancelled review or revision never offers a plan for execution.

For a reproducible invalid draft, run `/plan-debug on` in the local Pi terminal before retrying, then `/plan-debug` to inspect the rejected draft’s visible text. The preview may contain sensitive content; it is clipped, kept only in memory, and never sent to a model or saved to the transcript. It does not capture reasoning, tool calls or results, or advisor and revision replies. The preview is cleared on the next planning request, on a branch or session change, or with `/plan-debug off`.

## Tools and data

The primary drafts and revises privately; its requests use Pi’s system-aware context filters. A local dispatcher uses Pi’s permission-checked nested calls without its own network requests. The primary can use Pi’s built-in `bash` if it is active. Plan Mode instructs the primary to inspect only, but does not filter shell commands or make Bash read-only. Disable Bash in Pi if you need shell-free planning. The advisor has no Bash access, and Bash output is not forwarded directly to it.

Active workspace-scoped native readers and `plan_git` are available to both models, subject to Pi permissions. `plan_git` can read root Git status, staged/unstaged diffs, and recent history. `plan_batch {}` lists available inspections or accepts `calls` with `name` and `args`. Other shells, writers, unrestricted runners and unverified custom/MCP tools stay out. These guards are not an OS sandbox.

With the advisor On, its provider receives the draft, explicit goal and unmodified Refine text (if any), workspace guidance and permitted inspection results. These can include uncommitted or ignored files. Ordinary chat history, reasoning and the primary’s private evidence are not forwarded to the advisor. Nested tool activity can appear in Pi’s RPC events and metadata.
