# Plan Mode Extension

This optional extension is adapted from Pi 1.8.0’s [`packages/coding-agent/examples/extensions/plan-mode`](https://github.com/earendil-works/pi/tree/800bd82733d8ef7bbface0d9dc687b9bb857af19/packages/coding-agent/examples/extensions/plan-mode) under the [MIT license](LICENSE). See the [package README](../../README.md#optional-automatic-plan-advisor) for installation and migration.

## Usage

1. Run `/plan` (or press Ctrl+Alt+P, or start Pi with `--plan`). You can supply separate advisor context with `/plan <goal>`. Ask Pi for a plan: it should put a numbered list under a visible `Plan:` header, with optional `Goal:` and `Constraints:` lines before the steps.
2. Optionally turn on automatic feedback and choose a model with `/plan-advisor-settings`. **On** sends the draft with no tools. **Project-aware** asks you to approve sending workspace data to the selected provider/model. The Execute menu waits for the advisor and any one-pass revision.
3. Choose Execute, Stay, or Refine. During execution, each completed step needs an explicit visible `[DONE:n]` on its own line. `/todos` shows progress. Mode and progress follow the active session branch.

Plan Mode omits Bash, PowerShell, edit and write from model requests and blocks model calls to them. It never overrides your active tool selection. In draft-only Plan Mode, other active extension tools can still be present during exploration.

In approved Project-aware Plan Mode, the primary and advisor share scoped native `read`, `grep`, `find`, and `ls` if active. `plan_git` is registered by Plan Mode and reads status/branch, staged and unstaged diffs, or recent history; it needs the working directory to be the repository root. Staged inspection includes submodule pointer changes; status and unstaged inspection explicitly exclude submodule state. Custom tools, MCP, shells, writes and tool runners are excluded from both planners. Use `/plan-advisor-tools` to see the current inspection tools and exclusions. Uncommitted or ignored files and Git history may contain sensitive data; approve only workspaces and providers you trust.

Pi's permission hooks run for the advisor's tool calls, including the native `read` calls used to collect live guidance. If `read` is inactive or denied, that guidance is omitted. Other extensions can hide declarations from the primary model after Plan Mode filters the request. Hiding a declaration alone does not revoke Pi tool permission; use the active tool selection or a dispatch permission hook to restrict both planners. Plan Mode checks file paths and symlink targets at dispatch but is not an OS sandbox or a defense against concurrent filesystem/config changes, hard links, or malicious extensions. No inspection tools are available in the drafting-only follow-up.
