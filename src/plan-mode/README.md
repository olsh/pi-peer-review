# Plan Mode Extension

Adapted from Pi 1.8.0’s [Plan Mode](https://github.com/earendil-works/pi/tree/800bd82733d8ef7bbface0d9dc687b9bb857af19/packages/coding-agent/examples/extensions/plan-mode) under the [MIT license](LICENSE). Loaded by default with `pi-peer-review`. See the [package README](../../README.md#plan-mode-and-plan-advisor) for configuration.

- Run `/plan` (Ctrl+Alt+P or `--plan`) and describe what to plan. `/plan <goal>` supplies a separate goal. Plan Mode numbers the steps and uses their titles as progress labels.
- Describe what you want planned. If a decision materially affects the plan, Plan Mode uses the installed `@eko24ive/pi-ask` extension’s `ask_user` tool in Pi’s terminal. It can open one form with up to three questions and, only if necessary, a one-question follow-up. Then it drafts privately, consults the advisor if enabled, and presents the final plan. It never executes the work until you choose **Execute**. If `ask_user` is inactive, absent, or the session is not in the terminal UI, the planner proceeds with explicit assumptions and puts any unresolved decisions before implementation.
- Automatic feedback is off by default. Use `/plan-advisor-settings` to select a model and turn the advisor On. Legacy settings keep their model but start Off.
- **Execute**, **Stay**, and **Refine** operate on the clean plan. `/todos` shows progress. Standalone `<!-- [DONE:n] -->` comments (or legacy `[DONE:n]`) mark steps complete and update the checklist. Mode and progress follow the active branch.

## Revisions and warnings

When the advisor prompts a revision, Plan Mode publishes the revised Markdown without a diff. Below it, before **Execute**, **Stay**, and **Refine**, a short recap shows each suggestion as **Accepted**, **Discarded**, or **Not reported**. The planner selects a suggestion category and reason code in the same revision pass; the recap renders only fixed labels, not free text. The advisor does not review the revision again. Missing, invalid, or duplicate decisions are not inferred. If there were no material gaps, the recap says so in one line. If the advisor is off or the run fails or is cancelled, no recap is shown.

The recap is a terminal/RPC UI notification, not part of the plan, saved history, model context, execution input, or print output. The recap never interpolates critique, workspace evidence, or free-form model text. Print mode and other non-UI runs request just the revised Markdown, with no decision report. Older saved plan diffs are still read as clean plans; existing transcripts are not rewritten.

Plan Mode adds no per-run request, context, evidence, or time budgets. Pi and the selected providers still enforce their own limits, and you can cancel a run at any time.

The primary submits drafts and revisions as structured steps through `plan_submit`. This private output channel cannot execute tools or start work. Plan Mode validates the steps and generates the Markdown heading, numbering, and checklist itself. The primary model must support tool calls; a free-form Markdown reply is not treated as a plan. If a completed reply contains only prose instead of a tool call, Plan Mode retries once per run with the existing context, no inspection tools, and an explicit submission instruction. It does not replay or publish the rejected prose. The existing limits on clarification still apply.

An invalid-draft warning means Plan Mode did not accept the primary planner’s submission, not that the advisor rejected it. Plan Mode saves the failure reason as a `plan-failure` entry in Pi session history, without quoting the private reply or provider diagnostics. An invalid draft or an unsuccessful or cancelled review or revision never offers a plan for execution.

To diagnose **Not reported**, run `/plan-debug on` in the local Pi terminal before reproducing it. After the revised plan appears, choose **Stay** and run `/plan-debug`. The advisor diagnostics show whether the revision supplied a decisions array, how many entries were valid, and why suggestions were not reported. They contain only counts and fixed labels, not critique, plan text, or model-supplied values. Debugging does not retry or change the plan.

The same command previews the visible text of a rejected draft. That text may contain sensitive content and is clipped. Neither preview captures reasoning, tool calls or results, or raw advisor and revision replies. Previews are kept in memory, never sent to a model or saved to the transcript, and cleared on the next planning request, a branch or session change, or with `/plan-debug off`.

## Tools and data

The primary drafts and revises privately; its requests use Pi’s system-aware context filters. A local dispatcher uses Pi’s permission-checked nested calls without its own network requests. Neither planner nor advisor gets shell access in Plan Mode. Clarification forms run as native, permission-checked `ask_user` tool calls; Pi saves their questions and answers in the session. The advisor does not receive the raw forms or answers unless the planner includes a decision in the draft.

Active workspace-scoped native readers and `plan_git` are available to both models, subject to Pi permissions. `plan_git` can read root Git status, staged/unstaged diffs, and recent history. `plan_batch {}` lists available inspections or accepts `calls` with `name` and `args`. Other shells, writers, unrestricted runners and unverified custom/MCP tools stay out. These guards are not an OS sandbox.

With the advisor On, its provider receives the draft, explicit goal and unmodified Refine text (if any), workspace guidance and permitted inspection results. These can include uncommitted or ignored files. Ordinary chat history, reasoning and the primary’s private evidence are not forwarded to the advisor. Nested tool activity can appear in Pi’s RPC events and metadata.
