# pi-peer-review

**Same environment. Independent context. Different perspective.** A Pi package that reviews a committed change, lets its author challenge the reviewer, tracks committed fixes, and suggests simplifications. It can start a review before an agent push, but never publishes anything itself. No other AI CLI, service, credentials store, Docker, GitHub API or tmux is used by the extension. The Git remote need not be GitHub.

## Install

Requires Pi **1.8.0** APIs, Node 22.19+ (development/CI uses 24), Git on PATH, and an authenticated Pi provider. Supports native Windows, Linux and macOS. On Windows install Git for Windows; WSL isn't needed. The primary needs a callable Pi shell for validating fixes. A reviewer needs no shell.

Install directly from GitHub using Pi's Git package installer:

```sh
pi install git:github.com/olsh/pi-peer-review
```

Restart Pi or `/reload`. For local development, from the checkout use `npm ci` and `pi install .` (or `pi -e .` for one invocation). Use `pi list` to see the installed source. To uninstall, `pi remove git:github.com/olsh/pi-peer-review` or `pi remove <local-source>`; restart/reload. Optionally delete `peer-review.json` and `plan-advisor.json` from the Pi agent directory. There is no registry publication or hook installed by the package.

## Settings

Run **`/peer-review-settings`** to see current values. Use **↑/↓** and **Enter** to open a setting, change it, and return to the list. For example, choose **Transcript log level → debug → Save**. **Esc** backs out of a picker without changing its value; **Esc** on the settings page discards all unsaved edits. RPC clients use standard selection dialogs for the same flow.

On first setup, choose **Reviewer model** and its thinking level before saving. The model picker starts with models from connected providers. Type to filter by provider, model ID, or display name. Press **Tab** to switch between **Connected** and **All** without clearing the search. All labels unavailable models; use `/login` or configure a Pi custom provider to connect. RPC clients get separate scope, search, and model dialogs. Changing models keeps the current thinking level if the new model supports it. Both agents may use the same model, but there is no fallback to the primary model or another provider.

Review and debate limits are 1–10. Auto-show is off and the transcript log level is `info` by default. Turning on **Auto-show live transcript** opens the terminal overlay once at the start of each review. Automatic pre-push review is **on** by default. Configure a reviewer to use it, or turn it off to use only manual review.

The user-level file is `<Pi agent directory>/peer-review.json` (normally `~/.pi/agent/peer-review.json`). The following is the file format, **not** a model recommendation:

```json
{
  "version": 2,
  "reviewer": { "provider": "openai-codex", "model": "<pick a registered ID>", "thinkingLevel": "high" },
  "review": { "maxRounds": 3, "maxDebateTurns": 3, "continueThreshold": "P1" },
  "triggers": { "beforePush": true },
  "ui": { "autoShowTranscript": false, "logLevel": "info" }
}
```

New settings automatically share callable tools marked read-only by Pi, subject to the exclusions below. Older settings keep their `readOnlyTools` list as an additional limit (no tools if omitted or empty). If a listed tool is unavailable or no longer eligible, review stops and `/peer-review permissions` names it. To switch to automatic sharing, open **Read-only tool sharing** in `/peer-review-settings`, confirm the migration, then select **Save**. Ordinary edits leave the legacy allowlist in place. To restrict what the reviewer can access, hide tools or disable untrusted MCP servers in Pi. Do not put credentials in this file. A repository cannot opt itself out via a project-local settings file.

## Plan Mode and Plan Advisor

[Plan Mode](src/plan-mode/README.md) loads with `pi-peer-review`; no separate install is needed. If you previously added `src/plan-mode/index.ts` to your Pi settings, your standalone copy stays active until you remove that manual entry. Removing it also clears any duplicate `--plan` flag warning. If you use another Plan Mode extension, disable one copy to avoid conflicting `/plan` commands. You can disable the bundled entry with `pi config`.

Automatic advisor feedback is off by default. Run `/plan-advisor-settings` to select a **Model**, then reopen it and set **Advisor → On**. Legacy settings retain their model and start Off. With the advisor On, the draft and permitted workspace evidence can be sent to that provider, including uncommitted content. Native inspection is automatic; Pi permissions still apply. The primary can use active Bash to draft the plan, but the advisor cannot.

`/plan` shows only the final plan, without a diff. The draft and critique stay private, and only **Execute** starts work on the plan. See the [Plan Mode README](src/plan-mode/README.md) for tool scope and data sharing.

## Use it

| Command | Action |
| --- | --- |
| `/peer-review [base]` | Review committed HEAD using only local Git data. Use the merge base with the given ref, otherwise the tracking branch, otherwise the empty tree. Fixes are additive commits. Never pushes. |
| `/peer-review transcript` or **Alt+R** | Toggle the read-only live transcript, even while review is running. RPC clients can use the slash command for a snapshot in a dialog. |
| `/peer-review permissions` | Inspect the latest round’s complete shared and excluded tool list, even if older transcript entries have been dropped. |
| `/peer-review-stop` | Cancel the active review. |
| `/peer-review-settings` | Configure the reviewer and policy. |

The overlay fills the terminal height and follows the latest exchange. Use **↑/↓** or **Page Up/Page Down** to scroll, **End** to resume following, and **Esc** or **Alt+R** to close without cancelling review. At `info`, the transcript shows each round’s scope (for example, `3 commits, 5 files, +756/-123`), findings, discussion, fixes, simplification suggestions, and the final result. Finding titles and decisions lead the discussion, with a plain-language reference such as `Round 2 · Finding 1 · P2` underneath. Author and Reviewer have distinct terminal colors and show their `provider/model` next to their names. To see tool activity, workflow diagnostics, and unvalidated reviewer text while it streams, set **Transcript log level** to `debug` in `/peer-review-settings` before starting the next review. Neither level shows raw tool inputs/results, the input diff, or private reasoning. The most recent run stays available in memory until the next review or session shutdown; very large entries and older history may be clipped.

The primary can call `peer_review` with an optional `base`. `peer_review_exchange` is a model-only workflow tool. Do not call it from another orchestration tool. The status line shows the reviewer model, estimated reviewer cost, current round and cumulative findings by priority, e.g. `PR (gpt-6.2-sol ~$0.042) 1/3: P0 1, P2 3, P3 4`. The USD estimate is separate from the primary agent’s total and includes all review rounds and the simplification pass; it is not a bill, and is omitted if no priced usage is reported. Zero finding counts are omitted. The line stays visible after the review ends until the next conversation turn starts. The completion notice also shows the estimate. The final record includes disposition and fix counts, priority totals and the stop reason.

### Simplification suggestions

Manual and pre-push reviews automatically run a separate simplification pass once the correctness review and any fixes are complete. A fresh reviewer using the same configured model inspects the final committed net diff and reports up to three evidence-backed suggestions: duplicate tests, redundant checks, unneeded code, or a simpler way to preserve behavior. Empty diffs skip the pass, and no suggestions is a normal result.

The primary must assess each suggestion. It applies, tests, and commits verified cleanups that preserve behavior and meaningful coverage. It can decline any suggestion with a concrete reason, including disagreement, lack of evidence, or an inability to apply it safely. If a Git operation is already in progress, suggestions are declined without asking the primary to make edits. Declines and an unavailable simplification pass do not fail correctness review. The transcript and final reply report applied and declined suggestions separately from correctness fixes.

If any cleanup is committed, a fresh correctness round reviews the new tip before handoff, even if the normal round limit was reached. There is only one simplification pass per review. If all suggestions are declined, the already-reviewed tip stays eligible without another round.

The primary also gives a short recap of the fixes committed during review, including earlier rounds when the last round finds nothing. The completion notification still shows counts rather than the fix list.

### Automatic pre-push review

1. Commit what you intend to push. Staged, unstaged, and untracked files do not block the review and are not included in the diff or push. Have the agent run a standalone `git push` or, for example, `git push -u origin HEAD:refs/heads/topic`. To push another checkout in the same Pi session, use `git -C "../repo B" push origin HEAD:refs/heads/topic`. Bash and PowerShell accept literal relative and absolute paths; in Git Bash on Windows use a native absolute path such as `C:/src/repo B` instead of `/c/src/repo B`.
2. Pi defers the agent’s push and starts review of the target checkout in the original conversation. A session reviews one checkout at a time. No commits are sent to the remote.
3. A new reviewer starts with the frozen base and tip, not an embedded patch. Like Codex, it decides what evidence to read: `review_diff` lists changed files and returns per-file patches in pages; `inspect` and `history` provide surrounding code and outgoing commits, including changes later reverted. The reviewer submits the original Codex verdict. The orchestrator validates it and assigns IDs like `R1F2`; it does not require a read of every file.
4. The primary tries to disprove **every** finding before accepting. It records what it checked and what that establishes, challenges with counterevidence, and asks a specific question if a material premise is still unverified. A confirmed defect doesn't endorse a particular fix. The same reviewer addresses the evidence or question and confirms, withdraws or revises. A revision goes back to the author; it isn't silently accepted. Outstanding disagreement at the turn limit is a visible dispute.
5. If review confirms defects, the primary fixes bugs and edge cases that restore intended behavior without asking. Before adding functionality or substantially changing intended behavior, it explains the proposal and asks for explicit approval via `ask_user` when available (for example, with `@eko24ive/pi-ask`). What matters is the behavior change, not patch size or finding severity. Without approval, the primary uses an in-scope fix if possible.
   - If approval is needed but `ask_user` is unavailable, the primary reports the finding as unresolved and ends the review without a push handoff before asking in chat. If you approve later, the primary commits the approved change and starts a fresh review of the original checkout and scope. If the original push is still requested and covered by pre-push review, the same standalone push triggers the fresh review before anything is published.
   - The primary commits only the fixes and leaves unrelated staged and unstaged changes alone. It reports HEAD and explains what addressed each finding or why it remains unresolved. The extension checks HEAD against the checkout and requires a new commit for any claimed fix. Committed fixes still count if another finding remains unresolved, but the review fails and there is no push handoff. The extension does not run or require tests, and local edits do not block approval, even on files changed by a fix commit.
6. **Only continuation** uses the severity threshold. Fixed P0/P1 defects still cause another fresh review at threshold P1 if rounds remain. Withdrawn P1s don't. Confirmed P2/P3s are fixed even when no further round is needed. Disputed findings prevent a successful review handoff, but do not prevent remediation of other confirmed findings. The final permitted round still debates and fixes; its fixes are explicitly reported as not independently re-reviewed.
7. The primary applies or declines any simplification suggestions. Committed cleanups get a fresh correctness review; declines do not block the push.
8. After successful review, the extension reports the checkout and final reviewed commit. The main session retries the original push as a normal shell command. Git owns authentication, hooks, timeouts, and diagnostics. Review completion does not mean a push happened.

### Scope, permission and enforcement boundaries

- Supports a checked-out branch, a named remote and one branch refspec, with optional `-u`/`--set-upstream`. Supports ordinary `simple`, `upstream` and `current` modes subject to unambiguous tracking. For a new branch use an explicit remote and source/destination. Review compares HEAD to its common ancestor with the local destination tracking ref. If there is no cached destination commit, it uses the selected remote’s local `HEAD` or, if unavailable, the unique local ref mapped from `refs/heads/main` by the remote’s fetch refspecs. The patch and outgoing history start at that common ancestor; without one, review uses the empty tree and all of HEAD’s history. If shallow history hides pending commits, deepen the checkout. If there are multiple common ancestors, supply a base explicitly to `/peer-review`. This shows the pending changes on your branch even if the destination has advanced. A divergent branch is reviewable, but it cannot be pushed until it can fast-forward. Diff and history reads ignore the working tree and index. Older Git versions without committed attribute lookup use Git's normal binary detection.
- Only supported standalone pushes from the agent’s `bash` or `powershell` tool trigger review. With pre-push review enabled, recognizable direct pushes combined with other shell commands are blocked before any part runs. For example, `cd repo && git push` and `git -C "repo B" push && echo done` are blocked. Run the other commands separately, then retry with standalone `git -C "repo B" push`. These checks recognize common shell separators; they are not a shell parser and do not enforce review through arbitrary aliases, wrappers, custom push tools, or operator `!` commands. The automatic review covers one branch and one push URL; Git settings that also publish tags or submodule commits fall outside this scope. Use server-side controls if review must be enforced.
- Recognizable pushes with Git config overrides (such as `git -c safe.directory=… push` or `git --config-env=… push`) are blocked before any command runs when pre-push review is enabled. The extension does not apply the overrides. If Git reports dubious ownership, verify that you trust the checkout, then run `git config --global --add safe.directory "<absolute-checkout-path>"` as the operator and have the agent retry with standalone `git push`. Do not use a wildcard.
- With pre-push review enabled, recognizable `gh repo create` and `gh repo new` calls with `--push` are also blocked before any command in the call runs. For a first publish, create the remote **without `--push`**, then have the agent run a standalone `git push -u origin HEAD:refs/heads/main` (substitute the actual remote and branch).
- Approval matches the checkout, source branch, named remote, destination branch, push URL, and final reviewed commit, including committed fixes. A changed tip requires a new review for that target; updates to tracking refs alone do not. A failed Git push keeps approval for the same tip; a successful push consumes it. A failed or cancelled review blocks automatic retries for its checkout and source branch in the current turn, without blocking other checkouts. Disabling pre-push review clears cached approvals when the agent next attempts a push. The extension checks the tip before handing control to the shell; it does not probe the remote, pin refs during shell execution, or rewrite the command. During investigation and debate the reviewed commit is still held fixed; remediation accepts only linear descendants and never amends or rebases.
- Each correctness round and the simplification pass uses a fresh native in-memory `Agent` and the active model registry. It receives loaded project context and the skill inventory, **not** the primary system prompt, messages, previous rounds or conclusions. Loaded context files inside the primary checkout are read from the reviewed commit; local-only files are omitted. When reviewing another checkout, the reviewer uses that checkout’s committed root instructions (`AGENTS.md` or another Pi-supported instruction filename), not the primary project’s instructions. Loaded global Pi guidance and skills are still inherited. The reviewer can list/inspect tracked files at the frozen commit, inspect outgoing commits and read discovered skills. It has no general shell, editor, writer or peer-review controls. It cannot run tests itself. Filesystem writes, deployment and remediation belong to the primary.
- Native MCP and custom tools run through the primary's **existing** `ctx.executeTool` capability and permission hooks. No duplicate MCP server is spawned. A callable tool is shared only if it declares `readOnlyHint: true`; tools marked destructive, tools that can call other tools, shells, writers, and the primary's unscoped file tools are excluded. The latest round’s shared and excluded callable tools are available in `/peer-review permissions`. Annotations are unverified: a mislabeled tool can have side effects, and even genuinely read-only tools can return sensitive data to the selected reviewer provider. Only connect trusted servers and scope their credentials accordingly.
- Review is in memory, not a durable background job. Interrupted reviews do not issue a handoff. The primary's normal Pi messages, tool arguments and nested-call metadata are subject to Pi's usual session storage and provider retention; use `--no-session` when appropriate. Never put sensitive evidence in a commit or share a transcript without inspecting it. Inspect repository content before sending it to another provider. No telemetry, transcript files or credentials are written by this extension.

## Troubleshooting

**Review could not complete:** select an exact model and supported level, check authentication, and inspect `/peer-review transcript`. Invalid output gets one corrective attempt. A failed or cancelled review does not issue a handoff or restart automatically in the same turn. Send a new request for a fresh review. The operator can use `!git push` at any time; peer review does not intercept it.

**Git failure:** inspect `git status`, `git branch -vv`, the intended destination and credentials privately. Fetch missing destination commits rather than rewriting history. If the destination changes, start over. There is a cross-session lock directory `pi-peer-review.lock` in the Git common directory; after a process crash remove it **only** when certain no review owns it. Do not delete a live lock.

**Large change or resource unavailable:** neither review pass embeds the patch in the first request. The reviewer can fetch diff pages as needed, but page results, instructions, tool schemas and exchanges still accumulate in its context. If the provider reports a context overflow, the review stops and shows the request size, limit, and overage when it can read those counts from the provider error. Otherwise, it shows a rough input estimate for the failing request and Pi’s configured context window (or the provider’s limit if known). The estimate excludes output and may differ from the provider’s count. Choose a reviewer with a larger context window or split the outgoing changes. Binary changes may require a safe inspection tool. Connect the read-only MCP tool in the primary first and verify its exact registered name. Low-effort models may need a higher thinking level or better protocol-following model.

## Development

```sh
npm ci
npm run hooks:install
npm run format
npm run check
```

`hooks:install` sets **this clone's** `core.hooksPath` to `.githooks`. Inspect existing hook configuration first; if you already have hooks, integrate the two scripts with those hooks instead. The pre-commit hook checks formatting, TypeScript and lint; pre-push also runs tests. Neither hook calls a model. Restore the previous hooks path or `git config --local --unset core.hooksPath` to undo. Runtime installation never changes repository hooks.

`tsc --noEmit`, Biome and type-aware ESLint (`typescript-eslint`, including floating/misused promises and exhaustiveness) run in CI on Ubuntu, Windows and macOS. Tests use temporary working and bare repositories. The SDK test uses actual Pi extension events, retained agent sessions, a stdio MCP server and real Git, **with scripted provider replies**. `npm test` requires no model credentials or model charges.

See [research, architecture and Codex provenance](docs/design.md). `src/protocol.ts` validates wire messages and finding states; `workflow.ts` owns phase transitions; `git.ts` resolves review scope from push intent; `reviewer.ts` isolates context/tools; `extension.ts` joins these to Pi lifecycle and cancellation. Settings and UI live in `config.ts` and `ui.ts`. [Apache-2.0](LICENSE); the unmodified [Codex rubric](docs/vendor/rubric.md) has its own [upstream notice](docs/vendor/NOTICE).
