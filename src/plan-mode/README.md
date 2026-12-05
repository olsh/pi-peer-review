# Plan Mode Extension

This optional extension is adapted from Pi 1.8.0’s [`packages/coding-agent/examples/extensions/plan-mode`](https://github.com/earendil-works/pi/tree/800bd82733d8ef7bbface0d9dc687b9bb857af19/packages/coding-agent/examples/extensions/plan-mode) under the [MIT license](LICENSE). See the [package README](../../README.md#optional-automatic-plan-advisor) for installation and migration.

## Usage

1. Run `/plan` (or press Ctrl+Alt+P, or start Pi with `--plan`). You can supply separate advisor context with `/plan <goal>`. Ask Pi for a plan: it should put a numbered list under a visible `Plan:` header, with optional `Goal:` and `Constraints:` lines before the steps.
2. Optionally turn on automatic feedback and choose a model with `/plan-advisor-settings`. When enabled, the Execute menu waits for the advisor and any one-pass revision. The advisor itself has no tools.
3. Choose Execute, Stay, or Refine. During execution, each completed step needs an explicit visible `[DONE:n]` on its own line. `/todos` shows progress. Mode and progress follow the active session branch.

Plan Mode omits Bash, PowerShell, edit and write from model requests and blocks model calls to them. It never enables or restores tools on your behalf: use dedicated inspection tools from your Pi tool selection. Other active extension tools can still be present during exploration, but no tools are advertised in the advisor-driven drafting follow-up. These restrictions are a workflow guard, not a security sandbox.
