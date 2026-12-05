# pi-peer-review

**Same environment. Independent context. Different perspective.** A private Pi package that reviews a committed change, lets its author challenge the reviewer, validates fixes, and can push exactly the reviewed result. No other AI CLI, service, credentials store, Docker, GitHub API or tmux is used by the extension. The Git remote need not be GitHub.

## Install

Requires Pi **1.8.0** APIs, Node 22.19+ (development/CI uses 24), Git on PATH, and an authenticated Pi provider. Supports native Windows, Linux and macOS. On Windows install Git for Windows; WSL isn't needed. The primary needs a callable Pi shell for validating fixes. A reviewer needs no shell.

Give Git read access to the private `olsh/pi-peer-review` repository first (for example, `gh auth login` followed by `gh auth setup-git`, or your Git credential manager). Do not embed a token in a URL. Then use Pi's Git package installer:

```sh
pi install git:github.com/olsh/pi-peer-review@v0.1.0
```

Restart Pi or `/reload`. For local development, from the checkout use `npm ci` and `pi install .` (or `pi -e .` for one invocation). Use `pi list` to see the installed source. To uninstall, `pi remove git:github.com/olsh/pi-peer-review@v0.1.0` or `pi remove <local-source>`; restart/reload. Optionally delete `peer-review.json` from the Pi agent directory. There is no registry publication or hook installed by the package.

## Settings

Run **`/peer-review-settings`** to see current values. Use **↑/↓** and **Enter** to open a setting, change it, and return to the list. For example, choose **Transcript log level → debug → Save**. **Esc** backs out of a picker without changing its value; **Esc** on the settings page discards all unsaved edits. RPC clients use standard selection dialogs for the same flow.

On first setup, choose **Reviewer model** and its thinking level before saving. The model picker starts with models from connected providers. Type to filter by provider, model ID, or display name. Press **Tab** to switch between **Connected** and **All** without clearing the search. All labels unavailable models; use `/login` or configure a Pi custom provider to connect. RPC clients get separate scope, search, and model dialogs. Changing models keeps the current thinking level if the new model supports it. Both agents may use the same model, but there is no fallback to the primary model or another provider.

Review and debate limits are 1–10. Auto-show is off and the transcript log level is `info` by default. Turning on **Auto-show live transcript** opens the terminal overlay once at the start of each review. Without configuration, automatic review is **on** and pushes are **blocked**, not passed through.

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

## Optional: automatic Plan Advisor

The package includes a separately loadable [Plan Mode](src/plan-mode/README.md). It is **not loaded by default**. To switch, first disable your existing Plan Mode (for an auto-discovered copy, move its folder out of `~/.pi/agent/extensions/`). Do not load both copies: they register the same `/plan` command and shortcut.

From this checkout, try it for one invocation with `pi -e ./src/plan-mode/index.ts`. To load it every time, add the absolute path to the checkout's `src/plan-mode/index.ts` to the `extensions` array in your Pi agent directory's `settings.json`, then restart or `/reload`. This also works with the copy in an installed package checkout. You can load it with or without the main peer-review extension.

Run **`/plan-advisor-settings`**, select **On**, and pick a model from your Pi registry. The default is **Off**. Settings are saved separately in `plan-advisor.json`; no code reviewer setup is required. After that, use **`/plan`** normally. In interactive Pi, a new numbered `Plan:` draft is automatically reviewed before the Execute menu. If the advisor raises concerns, the primary gets one drafting follow-up to revise or explain disagreements. The revision is not re-reviewed. Only choosing **Execute** starts implementation. If the advisor times out or fails, the menu marks the draft **unreviewed**; cancelling the run closes it without an execution prompt.

**On** is draft-only, including for existing settings. The advisor receives only the visible `Plan:` block, any goal supplied with `/plan <goal>`, and any text entered in **Refine the plan** for that draft. Ordinary prompts, hidden reasoning, images, prior tool results, and the conversation history are not forwarded.

Choose **Project-aware** in `/plan-advisor-settings` to let the advisor verify the plan against the live workspace. Confirm the workspace and advisor model before sending any project-aware data. The defaults are the active native file readers (`read`, `grep`, `find`, `ls`) and `plan_git`. `plan_git` reads the current branch, status, staged and unstaged diffs, and recent history from the approved Git root. Built-in shells and writers stay blocked.

To include evidence from elsewhere, open `/plan-advisor-settings` → **Manage planning tools**. You can approve individual custom and connected MCP tools, including deferred MCP tools, and the bounded `plan_batch` runner. Use `plan_batch` with no arguments to list approved callable tools, or pass `calls` to batch up to four. The primary planner needs the runner for MCP tools that Pi does not declare directly. The advisor can call approved deferred tools directly through Pi; interactive model-only tools stay primary-only. Pi’s dispatch permissions still apply. General-purpose runners such as `codemode` are not shared in Project-aware mode. Run `/plan-advisor-tools` to inspect access and exclusions for each planner.

Project-aware approval is bound to the named workspace and exact advisor model and replaces global draft-only sharing. Tool approvals are separate: changes to a tool or its server can require reapproval. Approved custom and MCP tools may access data beyond the workspace or have side effects. Tool arguments may reach those services and tool results may reach the advisor provider. Approve only trusted tools and accounts.

Treat the draft, workspace guidance and tool results as data sent to the selected advisor provider. These can include uncommitted or ignored content and sensitive information. Advisor feedback and Pi's bounded nested-call metadata follow normal session storage. Tool restrictions are a workflow guard, not an OS sandbox; use trusted workspaces, tool implementations and extensions.

## Use it

| Command | Action |
| --- | --- |
| `/peer-review [base]` | Review committed HEAD using only local Git data. Use the merge base with the given ref, otherwise the tracking branch, otherwise the empty tree. Fixes are additive commits. Never pushes. |
| `/peer-review transcript` or **Alt+R** | Toggle the read-only live transcript, even while review is running. RPC clients can use the slash command for a snapshot in a dialog. |
| `/peer-review permissions` | Inspect the latest round’s complete shared and excluded tool list, even if older transcript entries have been dropped. |
| `/peer-review-stop` | Cancel, dispose review state and withhold approval. |
| `/peer-review-settings` | Configure the reviewer and policy. |

The overlay follows the latest exchange. Use **↑/↓** or **Page Up/Page Down** to scroll, **End** to resume following, and **Esc** or **Alt+R** to close without cancelling review. At `info`, the transcript shows each round’s scope (for example, `3 commits, 5 files, +756/-123`), findings, discussion, fixes, and the final result. Author and Reviewer have distinct terminal colors and show their `provider/model` next to their names. To see tool activity, workflow diagnostics, and unvalidated reviewer text while it streams, set **Transcript log level** to `debug` in `/peer-review-settings` before starting the next review. Neither level shows raw tool inputs/results, the input diff, or private reasoning. The most recent run stays available in memory until the next review or session shutdown; very large entries and older history may be clipped.

The primary can call `peer_review` with an optional `base`. `peer_review_exchange` and `peer_review_validate` are model-only workflow tools. Do not call them from another orchestration tool. The status line shows the reviewer model, current round and cumulative findings by priority, e.g. `PR (sol6.2) 1/3: P0 1, P2 3, P3 4`. Zero counts are omitted. The line stays visible after the review ends until the next conversation turn starts. The final record includes disposition and fix counts, priority totals, validation evidence, stop reason and push result.

### Automatic push

1. Commit what you intend to push. Staged, unstaged, and untracked files do not block the review and are not included in the diff or push. Have the agent run a standalone `git push` or, for example, `git push -u origin HEAD:refs/heads/topic`.
2. Pi **blocks the shell call** and starts review in the original conversation. Once the source and destination are known, it reviews the local commits even if transport settings prevent the eventual push.
3. A new reviewer sees the complete net diff, not merely the latest commit. It can inspect the committed files and outgoing commit history. It submits the original Codex verdict. The orchestrator validates it and assigns IDs like `R1F2`.
4. The primary investigates **every** finding and accepts, challenges or requests evidence. The same reviewer confirms, withdraws or revises. A revision goes back to the author; it isn't silently accepted. Outstanding disagreement at the turn limit is a visible dispute.
5. If review confirms defects, the checkout must be clean before the agent starts fixes, so unrelated staged changes cannot get swept into a fix commit. The primary commits only the fixes and tests them through its normal Pi shell on a clean checkout. A successful tool exit, unchanged committed scope, clean checkout, and matching structured fix report are required. Test selection and evidence are the author's responsibility; exit zero is not proof of correctness.
6. **Only continuation** uses the severity threshold. Fixed P0/P1 defects still cause another fresh review at threshold P1 if rounds remain. Withdrawn P1s don't. Confirmed P2/P3s are fixed even when no further round is needed. Disputed findings block push, but do not prevent remediation of other confirmed findings. The final permitted round still debates and fixes; its fixes are explicitly reported as not independently re-reviewed.
7. Only after a successful review does the extension attempt a push. It pushes the exact commit using a lease on the cached destination OID, with no separate remote probe. If the push is rejected because the destination changed, fetch and start a fresh review. No reusable approval token or second model-issued push exists. A high-priority fix in the last allowed round is not permission to skip tests. On cancellation/error the original push stays blocked. Like any Git client, a disconnect once transmission has started can have an unknown outcome: check the remote before retrying.

### Scope, permission and enforcement boundaries

- Supports a checked-out branch, a named remote and one branch refspec, with optional `-u`/`--set-upstream`. Supports ordinary `simple`, `upstream` and `current` modes subject to unambiguous tracking. For a new branch use an explicit remote and source/destination. Review compares HEAD to its common ancestor with the local destination tracking ref, or to the empty tree if there is no tracking ref or the histories are unrelated. If shallow history hides pending commits, deepen the checkout. If there are multiple common ancestors, supply a base explicitly to `/peer-review`. This shows the pending changes on your branch even if the destination has advanced. A divergent branch is reviewable, but it cannot be pushed until it can fast-forward. Diff and history reads ignore the working tree and index. Older Git versions without committed attribute lookup use Git's normal binary detection.
- Automatic push does not support force-push, deletion, tags, wildcards, mirrors, multiple destinations or push URLs, submodule pushes, shallow checkouts, or shell pipelines. Review fixes never amend or rebase. Unsupported visible compound pushes are rejected **as a whole**. Separate a command such as `git commit ... && git push` into two calls. A destination after `:` must use `refs/heads/...` so review never treats a tag as a branch. The reviewed commit is held fixed throughout investigation and debate. Only linear descendant commits are accepted during remediation.
- The remote name, push endpoint fingerprint, source/destination refs, base, tip and repository are rechecked. An explicit `--force-with-lease=<ref>:<old>` implements the remote-side equality check **only after** proving the old commit is an ancestor of the exact new OID (or that the branch is new). This cannot authorize a non-fast-forward update. Never use an unconditional force flag. Git config, remotes, hooks, credentials and executables are trusted local infrastructure and must not be modified concurrently with replay. Git hooks still run. `-u` configures tracking after successful transport.
- Interception is a Pi workflow guard, **not an OS security sandbox or a server-side branch policy**. The extension observes model `bash`/`powershell` tools, nested tool calls through Pi, interactive `!` commands, and rejects recognizable custom push tools and directly visible Git aliases. It does not interpret arbitrary programs, shell aliases, generated scripts/commands, transport APIs or shell escapes. It cannot stop another process, a hostile primary, commands outside Pi or another extension that executes Git directly. Use server-side controls for mandatory organizational enforcement.
- Each reviewer uses a native in-memory `Agent` and the active model registry. It receives loaded project context and the skill inventory, **not** the primary system prompt, messages, previous rounds or conclusions. Loaded context files inside the checkout come from the reviewed commit; local-only context files are omitted. Loaded external context is inherited. The reviewer can list/inspect tracked files at the frozen commit, inspect outgoing commits and read discovered skills. It has no general shell, editor, writer or peer-review controls. It cannot run tests itself. Filesystem writes, deployment and remediation belong to the primary.
- Native MCP and custom tools run through the primary's **existing** `ctx.executeTool` capability and permission hooks. No duplicate MCP server is spawned. A callable tool is shared only if it declares `readOnlyHint: true`; tools marked destructive, tools that can call other tools, shells, writers, and the primary's unscoped file tools are excluded. The latest round’s shared and excluded callable tools are available in `/peer-review permissions`. Annotations are unverified: a mislabeled tool can have side effects, and even genuinely read-only tools can return sensitive data to the selected reviewer provider. Only connect trusted servers and scope their credentials accordingly.
- Review is in memory, not a durable background job. Interruption loses approval. The primary's normal Pi messages, tool arguments and nested-call metadata are subject to Pi's usual session storage and provider retention; use `--no-session` when appropriate. Never submit a secret as a validation command, put sensitive evidence in a commit or share a transcript without inspecting it. Inspect repository content before sending it to another provider. No telemetry, transcript files or credentials are written by this extension.

## Troubleshooting

**Push blocked / no reviewer:** select an exact model and supported level. Check authentication in Pi. Invalid/malformed output gets one corrective attempt; repeated schema errors, provider errors, validation failures, unresolved defects or disputes fail closed. Inspect `/peer-review transcript`, resolve the blocker, then ask Pi to push again for a fresh review. To retry explicitly, send a new request or run `!git push` in Pi. The agent won't retry a failure on its own in the same turn; no reset command is needed.

**Git failure:** inspect `git status`, `git branch -vv`, the intended destination and credentials privately. Fetch missing destination commits rather than rewriting history. If the destination changes, start over. There is a cross-session lock directory `pi-peer-review.lock` in the Git common directory; after a process crash remove it **only** when certain no review owns it. Do not delete a live lock.

**Large change or resource unavailable:** the entire net patch must fit the selected reviewer's context and the 240,000-character transport limit. Oversize input fails; it isn't silently truncated and approved. Split oversized pushes. Binary changes may require a safe inspection tool. Connect the read-only MCP tool in the primary first and verify its exact registered name. If the primary cannot run validation, enable its Bash or PowerShell tool. Low-effort models may need a higher thinking level or better protocol-following model.

## Development

```sh
npm ci
npm run hooks:install
npm run format
npm run check
```

`hooks:install` sets **this clone's** `core.hooksPath` to `.githooks`. Inspect existing hook configuration first; if you already have hooks, integrate the two scripts with those hooks instead. The pre-commit hook checks formatting, TypeScript and lint; pre-push also runs tests. Neither hook calls a model. Restore the previous hooks path or `git config --local --unset core.hooksPath` to undo. Runtime installation never changes repository hooks.

`tsc --noEmit`, Biome and type-aware ESLint (`typescript-eslint`, including floating/misused promises and exhaustiveness) run in CI on Ubuntu, Windows and macOS. Tests use temporary working and bare repositories. The SDK test uses actual Pi extension events, retained agent sessions, a stdio MCP server and real Git, **with scripted provider replies**. `npm test` requires no model credentials or model charges.

See [research, architecture and Codex provenance](docs/design.md). `src/protocol.ts` validates wire messages and finding states; `workflow.ts` owns phase transitions; `git.ts` resolves and replays intent; `reviewer.ts` isolates context/tools; `extension.ts` joins these to Pi lifecycle and cancellation. Settings and UI live in `config.ts` and `ui.ts`. [Apache-2.0](LICENSE); the unmodified [Codex rubric](docs/vendor/rubric.md) has its own [upstream notice](docs/vendor/NOTICE).
