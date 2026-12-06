import {
	getAgentDir,
	type ExtensionAPI,
	type ExtensionContext,
	type ExtensionToolContext,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { defaults, load, modelFor, type TranscriptLogLevel } from "./config.ts";
import {
	checkTransport,
	diff,
	localGit as git,
	intercept,
	lock,
	replay,
	same,
	scope,
	scopeStats,
	simplificationDiff,
	type Intent,
	type Scope,
} from "./git.ts";
import { check } from "./protocol.ts";
import { result, reviewContext, reviewer, type Resources } from "./reviewer.ts";
import { Workflow } from "./workflow.ts";
import { settings } from "./ui.ts";
import { Transcript } from "./transcript.ts";
import { transcriptShortcut, transcriptView } from "./transcript-view.ts";
const error = (e: unknown) =>
	e instanceof Error ? e.message : "Peer review failed";
const statusKey = "peer-review";
const scopeStatsBudgetMs = 2_000;
const modelLabel = (model: ExtensionContext["model"]) =>
	model ? `${model.provider}/${model.id}` : undefined;
const count = (n: number, unit: string) => `${n} ${unit}${n === 1 ? "" : "s"}`;
const costLabel = (cost: number) =>
	cost > 0 ? `~$${cost.toFixed(3)}` : undefined;
type Run = {
	controller: AbortController;
	busy: boolean;
	release?: () => Promise<void>;
	wf?: Workflow;
	live?: ExtensionToolContext;
	agent?: ReturnType<typeof reviewer>;
	reminders: number;
	reviewerCost: number;
	transcriptRun: number;
};
export default function extension(pi: ExtensionAPI) {
	let run: Run | undefined,
		resources: Resources | undefined,
		failedThisTurn = false;
	const transcript = new Transcript();
	const view = transcriptView(transcript);
	const record = (
		r: Run,
		label: string,
		text: string,
		level?: TranscriptLogLevel,
	) => {
		if (r.transcriptRun === transcript.runId)
			transcript.add(label, text, { level });
	};
	const status = (ctx: ExtensionContext, r: Run) => {
		const w = r.wf;
		if (!w) return;
		const cost = costLabel(r.reviewerCost);
		const counts = Object.entries(w.summary().byPriority)
			.filter(([, count]) => count > 0)
			.map(([priority, count]) => `${priority} ${count}`)
			.join(", ");
		ctx.ui.setStatus(
			statusKey,
			`PR (${w.cfg.reviewer.model}${cost ? ` ${cost}` : ""}) ${w.round}/${w.cfg.review.maxRounds}${counts ? `: ${counts}` : ""}`,
		);
	};
	async function close(ctx: ExtensionContext, r: Run, reason?: string) {
		if (run !== r) return;
		if (reason) {
			if (r.wf && r.wf.phase !== "failed") r.wf.fail(reason);
			if (!r.wf)
				record(r, "Result", `Failed · ${reason}\nPush: not authorized`);
		}
		const failure =
			reason ?? (r.wf?.phase === "failed" ? r.wf.stopReason : undefined);
		if (failure) failedThisTurn = true;
		r.wf?.dispose();
		r.controller.abort();
		try {
			await r.release?.();
		} finally {
			run = undefined;
			if (r.transcriptRun === transcript.runId) status(ctx, r);
			const cost = costLabel(r.reviewerCost);
			const costText = cost ? ` · Reviewer ${cost}` : "";
			const result = r.wf?.summary();
			const advisory = result?.simplification;
			const advisoryText =
				advisory?.status === "complete"
					? ` · ${count(advisory.suggestions.length, "simplification suggestion")}`
					: advisory?.status === "unavailable"
						? " · Simplification review unavailable"
						: "";
			const summary = failure
				? `Peer review failed · ${failure}${costText}`
				: result
					? `Peer review completed · ${count(result.findings, "finding")} · ${result.fixed} fixed${advisoryText}${costText} · Push: ${result.push}\n${result.stopReason}`
					: "Review ended";
			ctx.ui.notify(summary, failure ? "warning" : "info");
		}
	}
	async function cancel(ctx: ExtensionContext, reason: string) {
		const r = run;
		if (!r) return;
		r.controller.abort(new Error(reason));
		if (!r.busy) await close(ctx, r, reason);
	}
	async function start(
		ctx: ExtensionContext,
		intent?: Intent,
		base?: string,
		operator = false,
	) {
		check(
			!run,
			"Review already active; do not start another or retry the push",
		);
		check(
			operator || !failedThisTurn,
			"Review failed or the push could not proceed this turn. Do not retry automatically; the operator can run !git push or send a fresh request.",
		);
		const planState = ctx.sessionManager
			.getBranch()
			.findLast(
				(entry) => entry.type === "custom" && entry.customType === "plan-mode",
			);
		check(
			!(
				pi.getCommands().some(({ name }) => name === "plan") &&
				planState?.type === "custom" &&
				(planState.data as { enabled?: boolean } | undefined)?.enabled === true
			),
			"Exit Plan Mode before starting peer review.",
		);
		transcript.reset(true);
		ctx.ui.setStatus(statusKey, undefined);
		const r: Run = {
			controller: new AbortController(),
			busy: true,
			reminders: 0,
			reviewerCost: 0,
			transcriptRun: transcript.runId,
		};
		run = r;
		const signal = r.controller.signal;
		try {
			const cfg = await load(getAgentDir());
			check(cfg, "Select a reviewer in /peer-review-settings first");
			signal.throwIfAborted();
			transcript.configure(
				cfg.ui?.logLevel ?? defaults.ui.logLevel,
				`${cfg.reviewer.provider}/${cfg.reviewer.model}`,
			);
			record(
				r,
				"Review status",
				intent ? "Preparing pre-push review…" : "Preparing manual review…",
				"debug",
			);
			r.release = await lock(ctx.cwd);
			const initial = await scope(ctx.cwd, intent, signal, base);
			const behind =
				initial.old !== "" &&
				initial.base === initial.tip &&
				initial.old !== initial.tip;
			if (
				intent &&
				(behind || (!intent.upstream && initial.old === initial.tip))
			) {
				const message = behind
					? "Local branch is behind the destination; no pending commits to review. Update your branch before pushing."
					: "Local remote-tracking ref already matches HEAD; nothing outgoing. Fetch if the ref is stale.";
				record(r, "Result", message);
				await close(ctx, r);
				return message;
			}
			const transportError =
				intent && (await checkTransport(initial, signal).catch(error));
			if (cfg.ui?.autoShowTranscript) view.show(ctx);
			const model = await modelFor(ctx, cfg);
			signal.throwIfAborted();
			const snapshot: Workflow["host"]["snapshot"] = async (mode) => {
				const previous = r.wf?.scope ?? initial;
				const now = await scope(ctx.cwd, intent, signal, base);
				const allowFix = mode === "fix";
				if (mode === "before-fix" || allowFix)
					check(
						!(await git(
							now.root,
							[
								"status",
								"--porcelain",
								"--untracked-files=normal",
								"--ignore-submodules=none",
							],
							signal,
						)),
						"Confirmed findings need fixes, but the checkout is dirty. Preserve local changes separately before retrying.",
					);
				check(
					same(now, previous, allowFix),
					"Review scope or Git state changed",
				);
				if (allowFix && now.tip !== previous.tip) {
					await git(
						now.root,
						["merge-base", "--is-ancestor", previous.tip, now.tip],
						signal,
					);
					check(
						!(await git(
							now.root,
							["rev-list", "--merges", `${previous.tip}..${now.tip}`],
							signal,
						)),
						"Merge commits during remediation unsupported",
					);
				}
				return now;
			};
			r.wf = new Workflow(cfg, {
				signal,
				snapshot,
				async create(s: Scope, purpose) {
					const live = r.live;
					check(live && resources, "Missing live Pi tool or resource context");
					const inheritedResources = {
						...resources,
						contextFiles: await reviewContext(
							resources.contextFiles,
							s,
							signal,
						),
					};
					signal.throwIfAborted();
					r.agent = reviewer(
						live,
						inheritedResources,
						model,
						cfg,
						s,
						purpose,
						signal,
						(text) => {
							if (r.transcriptRun !== transcript.runId) return;
							if (transcript.setPermissions(text))
								ctx.ui.notify(
									"See shared and excluded reviewer tools in /peer-review permissions",
									"info",
								);
						},
						() => pi.getAllTools(),
						(event) => {
							if (run !== r || r.transcriptRun !== transcript.runId) return;
							if (event.type !== "reply-cost") {
								transcript.activity(event);
								return;
							}
							if (!Number.isFinite(event.cost) || event.cost <= 0) return;
							r.reviewerCost += event.cost;
							try {
								status(ctx, r);
							} catch {
								// A live display refresh must not break the review.
							}
						},
					);
					r.agent.bind(live);
					return r.agent;
				},
				async patch(s, round, purpose) {
					if (purpose === "simplification")
						return simplificationDiff(s, signal);
					const [patch, stats] = await Promise.all([
						diff(s, signal),
						// Display-only statistics must not hold the reviewer for Git’s full timeout.
						scopeStats(
							s,
							AbortSignal.any([
								signal,
								AbortSignal.timeout(scopeStatsBudgetMs),
							]),
						).catch(() => undefined),
					]);
					signal.throwIfAborted();
					record(
						r,
						`Scope · Round ${round}`,
						stats
							? `${count(stats.commits, "commit")}, ${count(stats.files, "file")}, +${stats.added}/-${stats.deleted}`
							: `Change counts unavailable (${s.base.slice(0, 12)}..${s.tip.slice(0, 12)})`,
					);
					record(
						r,
						"Git scope",
						`${s.root}\n${s.base}..${s.tip}\n${s.source} → ${intent ? `${s.remote}/${s.dest}` : "manual review only"}`,
						"debug",
					);
					return patch;
				},
				async finish(s) {
					if (!intent) return "manual; no push requested";
					if (transportError) {
						failedThisTurn = true;
						return `not attempted · ${transportError}`;
					}
					return replay(s, intent, signal);
				},
				note: (event) => {
					if (r.transcriptRun === transcript.runId)
						transcript.workflow(event, modelLabel(r.live?.model));
				},
			});
			status(ctx, r);
			r.busy = false;
			return r.wf.last;
		} catch (e) {
			await close(ctx, r, error(e));
			throw e;
		}
	}
	pi.on("before_agent_start", (e, ctx) => {
		if (!run && e.messageType === "custom")
			ctx.ui.setStatus(statusKey, undefined);
		resources = {
			skills: e.systemPromptOptions.skills,
			contextFiles: e.systemPromptOptions.contextFiles,
		};
	});
	pi.on("message_start", (e, ctx) => {
		// Queued user prompts can start a conversation turn within the same agent run.
		if (e.message.role === "user") {
			failedThisTurn = false;
			if (!run) ctx.ui.setStatus(statusKey, undefined);
		}
	});
	pi.on("agent_before_settle", async (e, ctx) => {
		const r = run;
		if (!r?.wf || r.busy) return;
		if (
			e.outcome !== "completed" ||
			!e.context.canContinue ||
			++r.reminders > 2
		) {
			await cancel(ctx, "Primary stopped without a valid workflow response");
			return;
		}
		return {
			entries: [
				...e.entries,
				{
					type: "custom_message",
					customType: "peer-review",
					display: false,
					content: `Complete the active peer review before settling. ${r.wf.last}`,
				},
			],
			continue: true,
		};
	});
	pi.on("agent_settled", async (e, ctx) => {
		if (e.aborted || (run && !run.busy))
			await cancel(ctx, "Primary session stopped before review completed");
	});
	pi.on("session_shutdown", async (_e, ctx) => {
		view.close();
		transcript.reset();
		ctx.ui.setStatus(statusKey, undefined);
		await cancel(ctx, "Session ended");
		resources = undefined;
	});
	const trigger = async (
		ctx: ExtensionContext,
		command: string,
		operator = false,
	) => {
		const i = intercept(command);
		const verbs = i
			? []
			: Array.from(command.matchAll(/\bgit(?:\.exe)?[ \t]+([\w-]+)/gi), (m) =>
					m[1].toLowerCase(),
				);
		if (!i && !verbs.length) return;
		try {
			if (!run && (await load(getAgentDir()))?.triggers.beforePush === false)
				return;
			if (!i) {
				const aliases = await git(
					ctx.cwd,
					["config", "--name-only", "--get-regexp", "^alias\\."],
					undefined,
					true,
				);
				if (verbs.some((v) => aliases.split(/\r?\n/).includes(`alias.${v}`)))
					return "Git aliases are not replayable while pre-push review is enabled; use the explicit Git command.";
				return;
			}
			if (i === "unsupported")
				throw new Error(
					"Push blocked: use a standalone git push [remote [branch[:refs/heads/destination]]] from the repository, not a wrapper, compound command, or unsupported flag",
				);
			return await start(ctx, i, undefined, operator);
		} catch (e) {
			return error(e);
		}
	};
	pi.on("tool_call", async (e, ctx) => {
		const args = e.input as Record<string, unknown>;
		if (
			(e.toolName === "bash" || e.toolName === "powershell") &&
			typeof args.command === "string"
		) {
			const reason = await trigger(ctx, args.command);
			if (reason) return { block: true, reason };
		} else if (/(?:^|[_.-])push(?:$|[_.-])/i.test(e.toolName)) {
			try {
				if (!run && (await load(getAgentDir()))?.triggers.beforePush === false)
					return;
			} catch {
				/* invalid settings: stay closed */
			}
			return {
				block: true,
				reason: "Custom push tool not replayable. Use standalone git push.",
			};
		}
	});
	pi.on("user_bash", async (e, ctx) => {
		const reason = await trigger(ctx, e.command, true);
		if (!reason) return;
		if (run?.wf && ctx.isIdle())
			pi.sendMessage(
				{ customType: "peer-review", display: false, content: run.wf.last },
				{ triggerTurn: true },
			);
		return {
			result: {
				output: reason,
				exitCode: 1,
				cancelled: false,
				truncated: false,
			},
		};
	});
	pi.registerTool({
		name: "peer_review",
		label: "Start peer review",
		description:
			"Begin independent review of committed HEAD against optional base. Manual mode never pushes.",
		exposure: "model-only",
		parameters: Type.Object({ base: Type.Optional(Type.String()) }),
		async execute(_id, { base }, _s, _u, ctx) {
			return result(await start(ctx, undefined, base));
		},
	});
	async function withRun(
		ctx: ExtensionToolContext,
		s: AbortSignal | undefined,
		fn: (r: Run, w: Workflow) => Promise<string>,
	) {
		const r = run;
		check(r?.wf && !r.busy, "No available active review");
		const w = r.wf;
		r.busy = true;
		r.live = ctx;
		r.agent?.bind(ctx);
		const abort = () =>
			r.controller.abort(new Error("Review exchange cancelled"));
		s?.addEventListener("abort", abort, { once: true });
		try {
			s?.throwIfAborted();
			r.controller.signal.throwIfAborted();
			const out = await fn(r, w);
			r.controller.signal.throwIfAborted();
			r.reminders = 0;
			if (w.phase === "complete" || w.phase === "failed") await close(ctx, r);
			else status(ctx, r);
			return result(out);
		} catch (e) {
			await close(ctx, r, error(e));
			throw e;
		} finally {
			s?.removeEventListener("abort", abort);
			r.agent?.unbind();
			r.live = undefined;
			r.busy = false;
		}
	}
	pi.registerTool({
		name: "peer_review_exchange",
		label: "Review exchange",
		description:
			"Advance the active review by one step. Pass {} inside reply to start an investigation or the requested v1 protocol message.",
		parameters: Type.Object({ reply: Type.Unknown() }),
		exposure: "model-only",
		executionMode: "sequential",
		reachesTools: () => "all",
		execute: (_id, { reply }, s, _u, ctx) =>
			withRun(ctx, s, (_r, w) => w.step(reply)),
	});
	pi.registerTool({
		name: "peer_review_validate",
		label: "Validate review fixes",
		description:
			"Run appropriate tests via the primary shell on the clean committed fix state. Select a test command whose exit status reports success/failure. Do not include secrets.",
		parameters: Type.Object({
			command: Type.String(),
			shell: Type.Optional(
				Type.Union([Type.Literal("bash"), Type.Literal("powershell")]),
			),
		}),
		exposure: "model-only",
		reachesTools: () => ["bash", "powershell"],
		executionMode: "sequential",
		execute: (_id, { command, shell }, s, _u, ctx) =>
			withRun(ctx, s, async (r, w) => {
				check(
					w.phase === "remediate" && !intercept(command),
					"Validation requires remediation and a non-push test command",
				);
				const before = await w.host.snapshot("fix");
				check(before.tip !== w.scope?.tip, "Commit fixes before validation");
				const name =
					shell ??
					(ctx.tools.some((t) => t.name === "bash") ? "bash" : "powershell");
				record(r, "Validation", `Running tests on ${before.tip}…`, "debug");
				try {
					const outcome = await ctx.executeTool(
						name,
						{ command },
						{ signal: r.controller.signal },
					);
					check(!outcome.isError, "Validation command failed; push is blocked");
					check(
						same(before, await w.host.snapshot("fix")),
						"Committed Git scope changed during tests",
					);
				} catch (e) {
					record(r, "Validation", `Failed · ${error(e)}`, "debug");
					throw e;
				}
				w.validated = { tip: before.tip, command };
				record(r, "Validation", `Tests passed on ${before.tip}.`, "debug");
				return `Validation succeeded on ${before.tip}. Submit FIX_RESULT.`;
			}),
	});
	pi.registerCommand("peer-review-settings", {
		description: "View and edit peer review settings",
		async handler(_a, ctx) {
			try {
				check(!run, "Stop the active review first");
				await settings(ctx);
			} catch (e) {
				ctx.ui.notify(error(e), "warning");
			}
		},
	});
	pi.registerCommand("peer-review-stop", {
		description: "Cancel active review; no push approval",
		async handler(_a, ctx) {
			await cancel(ctx, "Cancelled by operator");
		},
	});
	pi.registerShortcut(transcriptShortcut, {
		description: "Toggle live peer review transcript",
		handler: (ctx) => view.toggle(ctx),
	});
	pi.registerCommand("peer-review", {
		description:
			"Review committed changes [base] or inspect transcript or permissions",
		async handler(args, ctx) {
			try {
				if (args.trim() === "transcript") {
					await view.toggle(ctx);
					return;
				}
				if (args.trim() === "permissions") {
					if (ctx.hasUI) {
						view.close();
						await ctx.ui.editor(
							"Peer review tool permissions (latest round)",
							transcript.permissionSnapshot(),
						);
					}
					return;
				}
				resources = ctx.getSystemPromptOptions();
				const text = await start(
					ctx,
					undefined,
					args.trim() || undefined,
					true,
				);
				pi.sendMessage(
					{ customType: "peer-review", content: text, display: true },
					{ triggerTurn: true },
				);
			} catch (e) {
				ctx.ui.notify(error(e), "warning");
			}
		},
	});
}
