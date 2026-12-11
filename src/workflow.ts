import type { Config } from "./config.ts";
import type { Scope } from "./git.ts";
import {
	author,
	check,
	findings,
	fixes,
	message,
	obj,
	replies,
	string,
	repeat,
	resolve,
	simplificationResult,
	type Finding,
} from "./protocol.ts";
import {
	isTipHunkLine,
	parseSuggestions,
	type SimplificationResult,
} from "./simplification.ts";

export type ReviewPurpose = "correctness" | "simplification";
export interface Reviewer {
	ask(text: string): Promise<string>;
	patchForFile(path: string): Promise<string>;
	dispose(): void;
}
export type WorkflowEvent =
	| { type: "status"; text: string }
	| { type: "dispute"; ids: string[] }
	| { type: "reviewer-retry"; round: number; purpose?: ReviewPurpose }
	| { type: "simplification"; result: SimplificationResult }
	| {
			type: "simplification-result";
			report: ReturnType<typeof simplificationResult>;
	  }
	| { type: "findings"; round: number; items: Finding[]; explanation: string }
	| { type: "author"; round: number; items: ReturnType<typeof author> }
	| { type: "reviewer"; round: number; items: ReturnType<typeof replies> }
	| { type: "fixes"; round: number; report: ReturnType<typeof fixes> }
	| {
			type: "outcome";
			phase: "complete" | "failed";
			summary: ReturnType<Workflow["summary"]>;
	  };
export interface Host {
	snapshot(mode?: "before-fix" | "fix"): Promise<Scope>;
	create(
		scope: Scope,
		purpose: ReviewPurpose,
		round: number,
	): Reviewer | Promise<Reviewer>;
	hasChanges(scope: Scope): Promise<boolean>;
	changedCommitPaths(scope: Scope): Promise<string[]>;
	gitOperationInProgress(scope: Scope): Promise<boolean>;
	note(event: WorkflowEvent): void;
	signal: AbortSignal;
}
export type Phase =
	| "investigate"
	| "debate"
	| "remediate"
	| "simplify"
	| "complete"
	| "failed";
async function structured<T>(
	agent: Reviewer,
	prompt: string,
	parse: (v: unknown) => T | Promise<T>,
	onRetry: () => void,
) {
	for (let attempt = 0; ; attempt++) {
		const raw = await agent.ask(prompt);
		try {
			return await parse(JSON.parse(raw));
		} catch (e) {
			if (attempt === 1)
				throw new Error(
					"Invalid structured reviewer response after correction",
				);
			onRetry();
			prompt = `Repair the previous JSON, without markdown or additional commentary. ${e instanceof Error ? e.message : "Invalid schema"}`;
		}
	}
}
export class Workflow {
	readonly cfg: Config;
	readonly host: Host;
	phase: Phase = "investigate";
	round = 1;
	completed = 0;
	turn = 0;
	history: Finding[] = [];
	private readonly fixedChanges: {
		id: string;
		title: string;
		head: string;
		evidence: string;
	}[] = [];
	simplification: SimplificationResult = { status: "not-run" };
	private simplificationReport?: ReturnType<typeof simplificationResult>;
	current: Finding[] = [];
	agent?: Reviewer;
	scope?: Scope;
	invalid = 0;
	stopReason = "";
	last =
		"Call peer_review_exchange with reply={} to begin independent investigation.";
	constructor(cfg: Config, host: Host) {
		this.cfg = cfg;
		this.host = host;
	}
	dispose() {
		this.agent?.dispose();
		this.agent = undefined;
	}
	fail(reason: string) {
		this.dispose();
		this.phase = "failed";
		this.stopReason = reason;
		this.host.note({
			type: "outcome",
			phase: "failed",
			summary: this.summary(),
		});
		return this.output(
			JSON.stringify(
				message("REVIEW_FAILED", this.round, {
					reason,
					summary: this.summary(),
					fixedChanges: this.fixedChanges,
					task: "Tell the user why the review did not complete. Briefly summarize any committed fixes in fixedChanges and committed simplifications in summary.simplificationReport without implying that the review passed or that a push is ready.",
				}),
			),
		);
	}
	summary() {
		const counts = (state: Finding["state"]) =>
			this.history.filter((f) => f.state === state).length;
		return {
			rounds: this.completed,
			started: this.round,
			findings: this.history.length,
			byPriority: Object.fromEntries(
				["P0", "P1", "P2", "P3"].map((p) => [
					p,
					this.history.filter((f) => f.priority === p).length,
				]),
			),
			confirmed: counts("confirmed"),
			withdrawn: counts("withdrawn"),
			disputed: counts("disputed"),
			fixed: this.history.filter((f) => f.fix === "fixed").length,
			simplification: this.simplification,
			simplificationReport: this.simplificationReport,
			stopReason: this.stopReason,
		};
	}
	private output(text: string) {
		this.last = text;
		return text;
	}
	private reviewerRetry = () =>
		this.host.note({ type: "reviewer-retry", round: this.round });
	private async simplify(scope: Scope): Promise<SimplificationResult> {
		try {
			const changed = await this.host.hasChanges(scope);
			this.host.signal.throwIfAborted();
			if (!changed) return { status: "no-changes" };
			this.host.note({
				type: "status",
				text: "Final committed diff · Advisory simplification review",
			});
			const agent = await this.host.create(scope, "simplification", this.round);
			this.agent = agent;
			const items = await structured(
				agent,
				JSON.stringify({
					base: scope.base,
					tip: scope.tip,
					task: "Start with review_diff to list changes between the frozen base and tip. Request patches by exact path and follow offsets as needed. Inspect the final committed changes for simplification suggestions.",
				}),
				async (v) => {
					const suggestions = parseSuggestions(v);
					const patches = new Map<string, string>();
					for (const { file, line } of suggestions) {
						if (!patches.has(file))
							patches.set(file, await agent.patchForFile(file));
						check(
							isTipHunkLine(patches.get(file) ?? "", file, line),
							"Every suggestion must point to a tip-side line in a diff hunk",
						);
					}
					return suggestions;
				},
				() =>
					this.host.note({
						type: "reviewer-retry",
						round: this.round,
						purpose: "simplification",
					}),
			);
			return { status: "complete", suggestions: items };
		} catch {
			// The advisory pass can fail without undoing a successful correctness review.
			this.host.signal.throwIfAborted();
			return { status: "unavailable" };
		} finally {
			this.dispose();
		}
	}
	private async done() {
		this.dispose();
		this.completed++;
		if (this.current.some((f) => f.state === "disputed"))
			return this.fail(
				"Debate limit reached with disputed findings; user resolution required",
			);
		const more = repeat(this.current, this.cfg.review.continueThreshold);
		if (more && this.round < this.cfg.review.maxRounds) {
			this.round++;
			this.turn = 0;
			this.phase = "investigate";
			this.host.note({
				type: "status",
				text: `Confirmed severity requires a fresh review in round ${this.round}.`,
			});
			return this.output(
				`Confirmed severity requires a fresh round ${this.round}. Call peer_review_exchange with reply={}.`,
			);
		}
		const scope = await this.host.snapshot();
		this.scope = scope;
		this.host.signal.throwIfAborted();
		const simplification = await this.simplify(scope);
		this.host.signal.throwIfAborted();
		const cleanupBlocked =
			simplification.status === "complete" &&
			simplification.suggestions.length > 0 &&
			(await this.host.gitOperationInProgress(scope));
		await this.host.snapshot();
		this.host.signal.throwIfAborted();
		this.simplification = simplification;
		this.host.note({ type: "simplification", result: simplification });
		const items = this.simplificationItems();
		if (cleanupBlocked) {
			this.noteSimplificationReport({
				head: scope.tip,
				items: items.map(({ id }) => ({
					id,
					status: "declined",
					evidence:
						"A Git operation is in progress; cleanup must not edit or commit in this checkout.",
				})),
			});
		} else if (items.length) {
			this.phase = "simplify";
			this.host.note({
				type: "status",
				text: "Waiting for the author to apply or decline simplification suggestions.",
			});
			return this.output(
				JSON.stringify(
					message("SIMPLIFICATION_REQUEST", this.round, {
						checkout: scope.root,
						headBeforeCleanup: scope.tip,
						items,
						task: [
							"Independently assess every suggestion against the code, callers and tests. Apply each verified, in-scope simplification that preserves behavior and meaningful coverage now; do not leave an agreed safe change for later.",
							"Decline any suggestion you disagree with, cannot verify, or cannot safely apply and test. Give a concrete reason for each decline; declining does not fail correctness review. Do not expand scope or ask for permission to expand it in this step.",
							"Work only in the specified checkout. Leave unrelated staged and unstaged edits alone and decline changes that cannot be isolated or if a Git operation is in progress. Do not continue or abort the operator's Git operation. Run relevant checks, and commit only the verified cleanup as a new commit without amending or rewriting history. Only files cited by applied suggestions may be changed. If a change cannot be completed safely within those files, leave no edits from the attempt and report it declined.",
							"Do not push. If anything was applied, inspect the committed diff from headBeforeCleanup to HEAD before reporting what changed and what passed. The cleanup does not trigger another correctness round. If everything was declined, leave HEAD unchanged.",
							`Submit peer_review_exchange with reply={version:1,type:"SIMPLIFICATION_RESULT",round:${this.round},payload:{items:[{id,status:"applied"|"declined",evidence:"specific change and checks, or reason for declining"}],head:"<full commit at HEAD>"}}.`,
						].join(" "),
					}),
				),
			);
		}
		return this.complete();
	}
	private simplificationItems() {
		return this.simplification.status === "complete"
			? this.simplification.suggestions.map((item, i) => ({
					...item,
					id: `S${i + 1}`,
				}))
			: [];
	}
	private async recordSimplifications(value: unknown) {
		const items = this.simplificationItems();
		let report: ReturnType<typeof simplificationResult>;
		try {
			report = simplificationResult(
				value,
				this.round,
				items.map(({ id }) => id),
			);
		} catch (e) {
			return this.repair(e);
		}
		this.invalid = 0;
		const applied = report.items.some(({ status }) => status === "applied");
		const before = this.scope;
		check(before, "Missing pre-cleanup review scope");
		const scope = await this.host.snapshot(applied ? "fix" : undefined);
		this.host.signal.throwIfAborted();
		check(
			report.head === scope.tip,
			"Simplification report HEAD does not match the current review tip",
		);
		check(
			applied === (scope.tip !== before.tip),
			applied
				? "Applying a simplification requires a new commit"
				: "HEAD changed without any applied simplifications",
		);
		if (applied) {
			const delta = { ...scope, base: before.tip };
			check(
				await this.host.hasChanges(delta),
				"Applying a simplification requires a committed tree change",
			);
			const allowed = new Set(
				items
					.filter(({ id }) =>
						report.items.some(
							(item) => item.id === id && item.status === "applied",
						),
					)
					.map(({ file }) => file),
			);
			const paths = await this.host.changedCommitPaths(delta);
			check(
				paths.length > 0 && paths.every((path) => allowed.has(path)),
				"Cleanup commits changed files outside the applied simplification suggestions",
			);
			this.scope = scope;
			await this.host.snapshot();
			this.host.signal.throwIfAborted();
		}
		this.noteSimplificationReport(report);
		return this.complete(applied);
	}
	private noteSimplificationReport(
		report: ReturnType<typeof simplificationResult>,
	) {
		this.simplificationReport = report;
		this.host.note({ type: "simplification-result", report });
	}
	private complete(cleanupsApplied = false) {
		this.phase = "complete";
		this.stopReason =
			(repeat(this.current, this.cfg.review.continueThreshold)
				? "Round limit reached"
				: "Continuation threshold not met") +
			(this.current.some((f) => f.fix === "fixed")
				? "; final fixes have not had another independent full review"
				: "") +
			(cleanupsApplied
				? "; simplifications were not independently re-reviewed"
				: "");
		this.host.note({
			type: "outcome",
			phase: "complete",
			summary: this.summary(),
		});
		return this.output(
			JSON.stringify(
				message("REVIEW_COMPLETED", this.round, {
					...this.summary(),
					fixedChanges: this.fixedChanges,
					task: [
						"In your final reply to the user, briefly report the review outcome and what changed to fix confirmed findings across all rounds, even if the last round found nothing. Use fixedChanges to describe the actual committed changes, not just the issue titles or counts. Group related fixes. If none were made, say so.",
						"Report simplification outcomes separately from correctness findings. If simplificationReport is present, briefly summarize what was applied and why any suggestions were declined. Do not reapply them or start another review for those cleanups.",
					].join(" "),
				}),
			),
		);
	}
	async step(value: unknown) {
		check(
			this.phase !== "failed" && this.phase !== "complete",
			"Workflow ended",
		);
		this.host.signal.throwIfAborted();
		if (this.phase === "investigate") {
			this.host.note({
				type: "status",
				text: `Round ${this.round} · Independent investigation`,
			});
			this.scope = await this.host.snapshot();
			this.agent = await this.host.create(
				this.scope,
				"correctness",
				this.round,
			);
			const verdict = await structured(
				this.agent,
				JSON.stringify(
					message("REVIEW_REQUEST", this.round, {
						base: this.scope.base,
						tip: this.scope.tip,
						task: "Review the changes between the frozen base and tip. Start with review_diff to list changed paths, then request patches by exact path and follow offsets as needed. Inspect surrounding code and use history to check outgoing commits, including changes later reverted. Return only the Codex verdict JSON.",
					}),
				),
				(v) => ({
					items: findings(v, this.round),
					explanation: string(obj(v).overall_explanation),
				}),
				this.reviewerRetry,
			);
			this.current = verdict.items;
			this.host.note({ type: "findings", round: this.round, ...verdict });
			this.history.push(...this.current);
			if (!this.current.length) return this.done();
			this.phase = "debate";
			return this.authorRequest();
		}
		if (this.phase === "simplify") return this.recordSimplifications(value);
		const confirmed = this.current.filter((f) => f.state === "confirmed");
		const open = this.current.filter((f) => f.state === "open");
		if (this.phase === "remediate") {
			let report: ReturnType<typeof fixes>;
			try {
				report = fixes(value, this.round, confirmed);
			} catch (e) {
				return this.repair(e);
			}
			this.invalid = 0;
			const scope = await this.host.snapshot("fix");
			check(
				report.head === scope.tip,
				"Fix report HEAD does not match the current review tip",
			);
			check(
				!report.items.some((f) => f.status === "fixed") ||
					scope.tip !== this.scope?.tip,
				"Fix report must identify a new commit when reporting a finding fixed",
			);
			for (const f of confirmed) {
				const row = report.items.find((row) => row.id === f.id);
				check(row, "Missing fix result");
				f.fix = row.status;
				if (row.status === "fixed")
					this.fixedChanges.push({
						id: f.id,
						title: f.title,
						head: report.head,
						evidence: row.evidence,
					});
			}
			this.host.note({ type: "fixes", round: this.round, report });
			this.scope = scope;
			if (report.items.some((f) => f.status === "failed"))
				return this.fail(
					"Failed remediation: not all confirmed findings were fixed",
				);
			return this.done();
		}
		let args: ReturnType<typeof author>;
		try {
			args = author(value, this.round, open);
		} catch (e) {
			return this.repair(e);
		}
		this.invalid = 0;
		await this.host.snapshot();
		check(this.agent, "Lost reviewer context");
		this.host.note({ type: "author", round: this.round, items: args });
		this.turn++;
		const answer = await structured(
			this.agent,
			JSON.stringify(
				message("AUTHOR_RESPONSE", this.round, {
					items: args,
					task: [
						"Reinvestigate each finding against the author's checks. Address any counterevidence or open question directly with a specific source, reachable code path, test, or governing requirement. Do not just repeat the original claim.",
						"If only a narrower defect is supported, revise it; if the finding is unsupported, withdraw it. Do not force agreement. Distinguish the evidence for the defect from the scope of any suggested remedy.",
						`Return {version:1,type:"REVIEWER_RESPONSE",round:${this.round},payload:{items:[{id,decision:"confirm"|"withdraw"|"revise",evidence:"..."}]}}. For revise include revision: a full Codex finding object.`,
					].join(" "),
				}),
			),
			(v) => replies(v, this.round, open),
			this.reviewerRetry,
		);
		this.host.note({ type: "reviewer", round: this.round, items: answer });
		resolve(open, args, answer, this.turn >= this.cfg.review.maxDebateTurns);
		const disputed = open.filter((f) => f.state === "disputed");
		if (disputed.length)
			this.host.note({
				type: "dispute",
				ids: disputed.map((f) => f.id),
			});
		if (this.current.some((f) => f.state === "open"))
			return this.authorRequest(answer);
		this.dispose();
		const todo = this.current.filter((f) => f.state === "confirmed");
		if (!todo.length) return this.done();
		const before = await this.host.snapshot("before-fix");
		this.scope = before;
		this.phase = "remediate";
		this.host.note({
			type: "status",
			text: `Waiting for the author to fix ${todo.length} confirmed finding(s).`,
		});
		return this.output(
			JSON.stringify(
				message("FIX_REQUEST", this.round, {
					checkout: before.root,
					headBeforeFix: before.tip,
					items: todo,
					debate: answer,
					task: [
						"Address every confirmed defect, regardless of priority. Prefer the smallest in-scope fix supported by the evidence; confirming a defect does not endorse the reviewer's proposed remedy or speculative extensions.",
						"Fix bugs and edge cases without asking when the fix restores intended behavior. Judge scope by what the change does, not by patch size or finding severity. Keep simplification suggestions out of correctness fixes; they have a separate apply-or-decline step.",
						"Before making a fix that adds functionality or substantially changes intended behavior, use ask_user if available in the primary session. Explain the specific proposed behavior change and why it would address the finding. Wait for explicit approval before editing; a declined, missing, canceled, or ambiguous answer is not approval.",
						"Without approval, use an in-scope fix if possible. Otherwise report the finding as unresolved (status failed), explaining what would change and why it was not applied. Still fix and report other confirmed findings that can be addressed. Submit FIX_RESULT to close the review without a push handoff; do not retry the push.",
						"If ask_user was unavailable and no in-scope fix existed, submit FIX_RESULT and wait for the review to end before asking in chat whether to make the specific change. Do not ask again if the user already declined. If the user later explicitly approves, apply only the approved change, commit it, and start a fresh review of the original checkout and scope; do not resume the failed review.",
						"If the original push is still requested and still covered by automatic pre-push review, use the original standalone push to trigger that review for the same checkout and destination. Wait for the new handoff before publishing. Otherwise, use manual review only if it can cover the original scope. If it cannot, ask the user to start review in the target checkout rather than silently reviewing the session checkout.",
						"Commit only the fixes as new commits (no amend/rebase); leave unrelated local edits and staged changes alone. Do not push. Make all edits and commits in the specified checkout. Before reporting a finding fixed, inspect the committed diff from headBeforeFix to HEAD and cite what the commit changes to address it. Do not count staged or unstaged edits as evidence.",
						`Then call peer_review_exchange with reply={version:1,type:"FIX_RESULT",round:${this.round},payload:{items:[{id,status:"fixed"|"failed",evidence:"..."}],head:"<full commit at HEAD>"}}.`,
					].join(" "),
				}),
			),
		);
	}
	private repair(e: unknown) {
		if (++this.invalid > 1)
			throw new Error("Invalid author response after correction");
		this.host.note({
			type: "status",
			text: "The author’s response did not match the protocol; requesting one correction.",
		});
		return `Invalid reply: ${e instanceof Error ? e.message : "schema error"}. Retry once. ${this.last}`;
	}
	private authorRequest(counterarguments?: unknown) {
		this.host.note({
			type: "status",
			text: "Waiting for the author to assess the open findings.",
		});
		return this.output(
			JSON.stringify(
				message("REVIEW_FINDINGS", this.round, {
					items: this.current.filter((f) => f.state === "open"),
					counterarguments,
					task: [
						"Do not edit yet. For EVERY open finding, try to disprove it before agreeing: independently inspect the reviewed code, callers, requirements, and relevant tests. Check both what the code does and why it matters for a supported input, a reachable caller, or a documented invariant. A hypothetical example alone does not establish that it applies; a reported production incident is not required.",
						"Accept only an independently supported defect. Challenge with counterevidence. If a material premise is unverified, use needs_evidence and ask a specific question. Do not accept based on reviewer confidence, and do not manufacture objections. On follow-up, check the actual reply or revision.",
						"Judge the defect separately from the suggested remedy: note any unsupported scope in establishes, even when accepting the defect. In checked, cite specific locations, checks performed, or evidence searched for; in establishes, say what those checks do and do not show. Use question for an unresolved material premise of the finding, or null if none (required for accept).",
						`Submit peer_review_exchange with reply={version:1,type:"AUTHOR_RESPONSE",round:${this.round},payload:{items:[{id,decision:"accept"|"challenge"|"needs_evidence",evidence:{checked:"...",establishes:"...",question:null|"specific question"}}]}}.`,
					].join(" "),
				}),
			),
		);
	}
}
