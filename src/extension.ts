import {
	getAgentDir,
	type ExtensionAPI,
	type ExtensionContext,
	type ExtensionToolContext,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { defaults, load, modelFor, type TranscriptLogLevel } from "./config.ts";
import {
	branchCheckout,
	captureReviewEdits,
	checkoutKey,
	checkoutRoot,
	diff,
	localGit as git,
	gitOperationInProgress,
	hasCompoundPush,
	hasGhRepoCreatePush,
	intercept,
	lock,
	PushOutsideReview,
	pushScope,
	pushTargetKey,
	pushTip,
	resolvePushTarget,
	same,
	scope,
	scopeStats,
	simplificationDiff,
	verifyReviewEdits,
	verifyReviewIndex,
	type Checkout,
	type Intent,
	type Scope,
	type Shell,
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
const pushHandoff = (s: Scope) =>
	`Review complete for checkout ${JSON.stringify(s.root)} at ${s.tip}. You may now run the original git push in the main session if still requested. Peer review has not pushed anything.`;
function validationCommand(shell: Shell, root: string, command: string) {
	const cd =
		shell === "bash"
			? `builtin cd -- '${root.replaceAll("'", "'\\''")}' || exit 1`
			: `try { Set-Location -LiteralPath '${root.replaceAll(/[‘’']/gu, "$&$&")}' -ErrorAction Stop } catch { throw }`;
	return `${cd}\n${command}`;
}
const modelLabel = (model: ExtensionContext["model"]) =>
	model ? `${model.provider}/${model.id}` : undefined;
const count = (n: number, unit: string) => `${n} ${unit}${n === 1 ? "" : "s"}`;
const costLabel = (cost: number) =>
	cost > 0 ? `~$${cost.toFixed(3)}` : undefined;
type Approval = { checkout: string; tip: string };
type Run = {
	controller: AbortController;
	checkout?: Checkout;
	busy: boolean;
	release?: () => Promise<void>;
	wf?: Workflow;
	live?: ExtensionToolContext;
	agent?: ReturnType<typeof reviewer>;
	reminders: number;
	reviewerCost: number;
	transcriptRun: number;
	target?: string;
};
export default function extension(pi: ExtensionAPI) {
	let run: Run | undefined,
		preflight: AbortController | undefined,
		resources: Resources | undefined,
		pushAttempt: { id: string; target: string } | undefined;
	const failedCheckouts = new Set<string>();
	const approvedTargets = new Map<string, Approval>();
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
		r.busy = true;
		r.wf?.dispose();
		try {
			await r.release?.();
		} catch (e) {
			reason ??= error(e);
		}
		const signal = r.controller.signal;
		if (signal.aborted) reason ??= error(signal.reason);
		const failure =
			reason ?? (r.wf?.phase === "failed" ? r.wf.stopReason : undefined);
		r.controller.abort();
		run = undefined;
		if (failure) {
			if (r.checkout) {
				const checkout = checkoutKey(r.checkout);
				failedCheckouts.add(checkout);
				if (r.target !== undefined) approvedTargets.delete(r.target);
				else {
					// A failed manual reassessment has no destination; invalidate only
					// approvals for the branch it was reviewing.
					for (const [key, approval] of approvedTargets)
						if (approval.checkout === checkout) approvedTargets.delete(key);
				}
			}
			if (r.wf && r.wf.phase !== "failed") r.wf.fail(failure);
			if (!r.wf) record(r, "Result", `Failed · ${failure}`);
		}
		let handoff: string | undefined;
		const reviewed = r.wf?.scope;
		if (
			!failure &&
			r.target !== undefined &&
			r.wf?.phase === "complete" &&
			reviewed
		) {
			approvedTargets.set(pushTargetKey(reviewed), {
				checkout: checkoutKey(reviewed),
				tip: reviewed.tip,
			});
			handoff = pushHandoff(reviewed);
			record(r, "Handoff", handoff);
		}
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
		const cleanupText = result?.cleanup
			? ` · Cleanups ${result.cleanup.status}`
			: "";
		const summary = failure
			? `Peer review failed · ${failure}${costText}`
			: result
				? `Peer review completed · ${count(result.findings, "finding")} · ${result.fixed} fixed${advisoryText}${cleanupText}${costText}\n${result.stopReason}${handoff ? `\n${handoff}` : ""}`
				: "Review ended";
		ctx.ui.notify(summary, failure ? "warning" : "info");
		return handoff;
	}
	async function cancel(ctx: ExtensionContext, reason: string) {
		const cancellation = new Error(reason);
		preflight?.abort(cancellation);
		const r = run;
		if (!r) return;
		r.controller.abort(cancellation);
		if (!r.busy) await close(ctx, r, reason);
	}
	async function start(
		ctx: ExtensionContext,
		push?: { intent: Intent; scope: Scope },
		base?: string,
	) {
		check(!run, "Review already active; finish it before retrying");
		check(
			!preflight && !pushAttempt,
			"Wait for the pending push check or attempt",
		);
		const intent = push?.intent;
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
			checkout: push?.scope,
			busy: true,
			reminders: 0,
			reviewerCost: 0,
			transcriptRun: transcript.runId,
			target: push && pushTargetKey(push.scope),
		};
		run = r;
		const signal = r.controller.signal;
		try {
			// Finish identifying the branch even if setup is cancelled mid-lookup.
			r.checkout ??= await branchCheckout(ctx.cwd);
			signal.throwIfAborted();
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
			const checkout = push?.scope.root ?? ctx.cwd;
			r.release = await lock(checkout);
			const initial =
				push?.scope ?? (await scope(checkout, undefined, signal, base));
			r.checkout = initial;
			const snapshotIntent = intent && { ...intent, directory: undefined };
			const primaryRoot =
				intent?.directory === undefined
					? initial.root
					: await checkoutRoot(ctx.cwd, signal).catch(() => undefined);
			signal.throwIfAborted();
			if (cfg.ui?.autoShowTranscript) view.show(ctx);
			const model = await modelFor(ctx, cfg);
			signal.throwIfAborted();
			let protectedEdits:
				| Awaited<ReturnType<typeof captureReviewEdits>>
				| undefined;
			const snapshot: Workflow["host"]["snapshot"] = async (mode) => {
				const previous = r.wf?.scope ?? initial;
				const now = await scope(initial.root, snapshotIntent, signal, base);
				const allowFix = mode === "fix";
				if (mode === "before-fix")
					check(
						!(await gitOperationInProgress(now.root, signal)),
						"Finish the in-progress Git operation before starting review fixes.",
					);
				check(
					same(now, previous, allowFix),
					"Review scope or Git state changed",
				);
				if (mode === "before-fix")
					protectedEdits = await captureReviewEdits(now, signal);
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
					check(
						protectedEdits,
						"Missing local edit snapshot from before review changes",
					);
					await verifyReviewEdits(previous, now.tip, protectedEdits, signal);
				} else if (mode === "skip-cleanup") {
					check(
						protectedEdits,
						"Missing local edit snapshot from before cleanup",
					);
					await verifyReviewIndex(now.root, protectedEdits, signal);
				}
				return now;
			};
			r.wf = new Workflow(cfg, {
				signal,
				snapshot,
				cleanupBlocker: push
					? async (s) => {
							if (await gitOperationInProgress(s.root, signal))
								return "A Git operation is in progress; local changes were left alone.";
							protectedEdits = await captureReviewEdits(s, signal);
						}
					: undefined,
				async create(s: Scope, purpose) {
					const live = r.live;
					check(live && resources, "Missing live Pi tool or resource context");
					const inheritedResources = {
						...resources,
						contextFiles: await reviewContext(
							resources.contextFiles,
							s,
							signal,
							primaryRoot === s.root ? undefined : getAgentDir(),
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
			failedCheckouts.clear();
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
		pushAttempt = undefined;
		if (e.aborted || (run && !run.busy))
			await cancel(ctx, "Primary session stopped before review completed");
	});
	pi.on("session_shutdown", async (_e, ctx) => {
		view.close();
		transcript.reset();
		ctx.ui.setStatus(statusKey, undefined);
		await cancel(ctx, "Session ended");
		resources = undefined;
		pushAttempt = undefined;
		approvedTargets.clear();
		failedCheckouts.clear();
	});
	pi.on("tool_execution_end", (e) => {
		if (!pushAttempt || e.toolCallId !== pushAttempt.id) return;
		if (!e.isError) approvedTargets.delete(pushAttempt.target);
		pushAttempt = undefined;
	});
	pi.on("tool_call", async (e, ctx) => {
		const { command } = e.input as Record<string, unknown>;
		if (
			(e.toolName !== "bash" && e.toolName !== "powershell") ||
			typeof command !== "string"
		)
			return;
		const intent = hasGhRepoCreatePush(command, e.toolName)
			? "gh-create-push"
			: intercept(command, e.toolName);
		if (
			!intent ||
			(intent === "unsupported" && !hasCompoundPush(command, e.toolName))
		)
			return;
		if (preflight)
			return { block: true, reason: "Already checking the scope of a push" };
		const checking = new AbortController();
		preflight = checking;
		const { signal } = checking;
		let checkout: Checkout | undefined;
		try {
			const cfg = await load(getAgentDir());
			signal.throwIfAborted();
			if (cfg?.triggers.beforePush === false) {
				approvedTargets.clear();
				return;
			}
			if (intent === "gh-create-push")
				return {
					block: true,
					reason:
						"GitHub repository creation with --push blocked before any commands ran. Create the repository without --push, then run a standalone git push to start peer review.",
				};
			if (intent === "unsupported")
				return {
					block: true,
					reason:
						'Compound push blocked before any commands ran. Run other commands separately, then use a standalone git push or git -C "<repo>" push to start peer review.',
				};
			// MSYS can remap /paths before Git sees them; native Git invoked by
			// this extension would resolve them relative to the current drive.
			check(
				process.platform !== "win32" ||
					e.toolName !== "bash" ||
					!/^\/(?!\/)/.test(intent.directory ?? ""),
				'Use a relative path or a native absolute path such as git -C "C:/path/to/repo" push in Git Bash on Windows.',
			);
			checkout = await branchCheckout(ctx.cwd, signal, intent.directory);
			signal.throwIfAborted();
			const target = await resolvePushTarget(checkout, intent, signal);
			signal.throwIfAborted();
			check(!run, "Review already active; finish it before retrying");
			check(
				!failedCheckouts.has(checkoutKey(checkout)),
				"Review did not complete. Do not retry automatically; the operator can push directly or request a fresh review.",
			);
			check(
				!pushAttempt,
				"An approved push is already running; wait for its result.",
			);
			const key = pushTargetKey(target);
			const approval = approvedTargets.get(key);
			if (approval) {
				const tip = await pushTip(target, signal);
				signal.throwIfAborted();
				if (approval.tip === tip) {
					pushAttempt = { id: e.toolCallId, target: key };
					return;
				}
				approvedTargets.delete(key);
			}
			const outgoing = await pushScope(target, signal);
			signal.throwIfAborted();
			preflight = undefined;
			const next = await start(ctx, { intent, scope: outgoing });
			return { block: true, reason: `Push deferred for peer review. ${next}` };
		} catch (e) {
			if (signal.aborted) {
				if (checkout) failedCheckouts.add(checkoutKey(checkout));
				return { block: true, reason: error(signal.reason) };
			}
			if (!(e instanceof PushOutsideReview))
				return { block: true, reason: error(e) };
		} finally {
			if (preflight === checking) preflight = undefined;
		}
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
			if (w.phase === "complete" || w.phase === "failed") {
				const handoff = await close(ctx, r);
				return handoff ? result(w.last, handoff) : result(w.last);
			}
			status(ctx, r);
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
		label: "Validate review changes",
		description:
			"Run appropriate tests via the primary shell after committing fixes or cleanups. Tests run at the root of the reviewed checkout, so unrelated local edits can affect results. Select a test command whose exit status reports success/failure. Do not include secrets.",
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
				const cleaning = w.phase === "cleanup";
				const name =
					shell ??
					(ctx.tools.some((t) => t.name === "bash") ? "bash" : "powershell");
				check(
					(cleaning || w.phase === "remediate") && !intercept(command, name),
					"Validation requires active remediation or cleanup and a non-push test command",
				);
				const before = await w.host.snapshot("fix");
				check(
					before.tip !== w.scope?.tip,
					cleaning
						? "Commit cleanups before validation"
						: "Commit fixes before validation",
				);
				record(r, "Validation", `Running tests on ${before.tip}…`, "debug");
				try {
					const outcome = await ctx.executeTool(
						name,
						{ command: validationCommand(name, before.root, command) },
						{ signal: r.controller.signal },
					);
					check(!outcome.isError, "Validation command failed");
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
				return `Validation succeeded on ${before.tip}. Submit ${cleaning ? "CLEANUP_RESULT" : "FIX_RESULT"}.`;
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
		description: "Cancel the active review",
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
				const text = await start(ctx, undefined, args.trim() || undefined);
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
