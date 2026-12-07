import type { Config } from "./config.ts";
import type { Scope } from "./git.ts";
import {
	author,
	check,
	cleanupResult,
	findings,
	fixes,
	message,
	obj,
	replies,
	string,
	repeat,
	resolve,
	type Finding,
} from "./protocol.ts";
import {
	parseSuggestions,
	type SimplificationResult,
	type Suggestion,
} from "./simplification.ts";

export type ReviewPurpose = "correctness" | "simplification";
export interface Reviewer {
	ask(text: string): Promise<string>;
	dispose(): void;
}
export type WorkflowEvent =
	| { type: "status"; text: string }
	| { type: "dispute"; ids: string[] }
	| { type: "reviewer-retry"; round: number; purpose?: ReviewPurpose }
	| { type: "simplification"; result: SimplificationResult }
	| { type: "cleanup"; report: ReturnType<typeof cleanupResult> }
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
	create(scope: Scope, purpose: ReviewPurpose): Reviewer | Promise<Reviewer>;
	patch(scope: Scope, round: number, purpose: ReviewPurpose): Promise<string>;
	/** Only provided for a deferred push. Returns a reason not to edit the checkout. */
	cleanupBlocker?(scope: Scope): Promise<string | undefined>;
	note(event: WorkflowEvent): void;
	signal: AbortSignal;
}
export type Phase =
	| "investigate"
	| "debate"
	| "remediate"
	| "cleanup"
	| "complete"
	| "failed";
async function structured<T>(
	agent: Reviewer,
	prompt: string,
	parse: (v: unknown) => T,
	onRetry: () => void,
) {
	for (let attempt = 0; ; attempt++) {
		const raw = await agent.ask(prompt);
		try {
			return parse(JSON.parse(raw));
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
	validations: string[] = [];
	simplification: SimplificationResult = { status: "not-run" };
	private cleanup?: { status: "applied" | "skipped"; summary: string };
	private cleanupRoundOffset = 0;
	current: Finding[] = [];
	agent?: Reviewer;
	scope?: Scope;
	validated?: { tip: string; command: string };
	invalid = 0;
	stopReason = "";
	last =
		"Call peer_review_exchange with reply={} to begin independent investigation.";
	constructor(cfg: Config, host: Host) {
		this.cfg = cfg;
		this.host = host;
	}
	get roundLimit() {
		return this.cleanupRoundOffset + this.cfg.review.maxRounds;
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
			validation: this.validations,
			simplification: this.simplification,
			...(this.cleanup && { cleanup: this.cleanup }),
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
			const patch = await this.host.patch(scope, this.round, "simplification");
			this.host.signal.throwIfAborted();
			if (!patch) return { status: "no-changes" };
			this.host.note({
				type: "status",
				text: "Final committed diff · Advisory simplification review",
			});
			this.agent = await this.host.create(scope, "simplification");
			const items = await structured(
				this.agent,
				JSON.stringify({ base: scope.base, tip: scope.tip, patch }),
				(v) => parseSuggestions(v, patch),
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
		if (more && this.round < this.roundLimit) {
			this.nextRound();
			this.host.note({
				type: "status",
				text: `Confirmed severity requires a fresh review in round ${this.round}.`,
			});
			return this.output(
				`Confirmed severity requires a fresh round ${this.round}. Call peer_review_exchange with reply={}.`,
			);
		}
		this.scope = await this.host.snapshot();
		this.host.signal.throwIfAborted();
		// A cleanup's verification runs ordinary correctness rounds, never another advisory pass.
		if (this.simplification.status === "not-run") {
			const simplification = await this.simplify(this.scope);
			const suggestions =
				simplification.status === "complete" ? simplification.suggestions : [];
			const considerCleanup =
				suggestions.length > 0 && !!this.host.cleanupBlocker;
			let blocker: string | undefined;
			if (considerCleanup) {
				try {
					blocker = await this.host.cleanupBlocker?.(this.scope);
				} catch {
					// Don't let an optional inspection with no usable result block a reviewed push.
					blocker =
						"Could not verify checkout state; local changes were left alone.";
				}
			}
			// Git-state changes or cancellation during the advisory pass fail the workflow.
			this.host.signal.throwIfAborted();
			await this.host.snapshot();
			this.host.signal.throwIfAborted();
			this.simplification = simplification;
			this.host.note({ type: "simplification", result: simplification });
			if (considerCleanup) {
				if (!blocker) return this.cleanupRequest(suggestions);
				const report = { status: "skipped" as const, summary: blocker };
				this.cleanup = report;
				this.host.note({ type: "cleanup", report });
			}
		}
		return this.complete();
	}
	private complete() {
		const more = repeat(this.current, this.cfg.review.continueThreshold);
		this.phase = "complete";
		this.stopReason =
			(more ? "Round limit reached" : "Continuation threshold not met") +
			(this.current.some((f) => f.fix === "fixed")
				? "; final fixes have not had another independent full review"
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
					task: "Report the correctness outcome separately from which cleanups were applied, how they were validated, and any suggestions left unapplied.",
				}),
			),
		);
	}
	private nextRound() {
		this.round++;
		this.turn = 0;
		this.phase = "investigate";
		this.validated = undefined;
	}
	private cleanupRequest(suggestions: Suggestion[]) {
		this.phase = "cleanup";
		this.validated = undefined;
		this.host.note({
			type: "status",
			text: "Waiting for the author to assess behavior-preserving cleanups before pushing.",
		});
		return this.output(
			JSON.stringify(
				message("CLEANUP_REQUEST", this.round, {
					suggestions,
					task: [
						"Independently verify each suggestion. Apply the small, reasonable cleanups you can substantiate as preserving application behavior and meaningful test coverage. Skip uncertain, risky, or unrelated changes. Do not edit a dirty checkout or mix unrelated changes into the cleanup.",
						"If applying any, make an additive cleanup commit (no amend/rebase), then run peer_review_validate with appropriate tests on the clean committed state. Do not push. In summary, explain what you applied or skipped and why. If validation fails, stop and report; do not claim a successful cleanup.",
						`Call peer_review_exchange with reply={version:1,type:"CLEANUP_RESULT",round:${this.round},payload:{status:"applied",summary:"...",head:"<full tested commit>",validation:"results"}} or payload:{status:"skipped",summary:"why none were safe or worthwhile"} if you made no cleanup commit.`,
					].join(" "),
				}),
			),
		);
	}
	private testedCommit(scope: Scope, head: string) {
		const validated = this.validated;
		return validated?.tip === scope.tip &&
			head === scope.tip &&
			scope.tip !== this.scope?.tip
			? validated
			: undefined;
	}
	private async finishCleanup(value: unknown) {
		let report: ReturnType<typeof cleanupResult>;
		try {
			report = cleanupResult(value, this.round);
		} catch (e) {
			return this.repair(e);
		}
		this.invalid = 0;
		if (report.status === "skipped") {
			await this.host.snapshot();
			this.host.signal.throwIfAborted();
			this.cleanup = report;
			this.host.note({ type: "cleanup", report });
			return this.complete();
		}
		const scope = await this.host.snapshot("fix");
		this.host.signal.throwIfAborted();
		const tested = this.testedCommit(scope, report.head);
		check(
			tested,
			"Missing tested cleanup commit or Git scope changed after cleanup validation",
		);
		this.validations.push(`${tested.command}: ${report.validation}`);
		this.cleanup = { status: report.status, summary: report.summary };
		this.host.note({ type: "cleanup", report });
		this.scope = scope;
		// A changed tip needs its own correctness review even if the first sequence hit its limit.
		this.cleanupRoundOffset = this.round;
		this.nextRound();
		const next =
			"Validated cleanups require a fresh correctness review before pushing.";
		this.host.note({ type: "status", text: next });
		return this.output(`${next} Call peer_review_exchange with reply={}.`);
	}
	async step(value: unknown) {
		check(
			this.phase !== "failed" && this.phase !== "complete",
			"Workflow ended",
		);
		this.host.signal.throwIfAborted();
		if (this.phase === "cleanup") return this.finishCleanup(value);
		if (this.phase === "investigate") {
			this.host.note({
				type: "status",
				text: `Round ${this.round} · Independent investigation`,
			});
			this.scope = await this.host.snapshot();
			this.agent = await this.host.create(this.scope, "correctness");
			const patch = await this.host.patch(
				this.scope,
				this.round,
				"correctness",
			);
			const verdict = await structured(
				this.agent,
				JSON.stringify(
					message("REVIEW_REQUEST", this.round, {
						base: this.scope.base,
						tip: this.scope.tip,
						patch,
						task: "Investigate the complete committed diff and use history to inspect outgoing commits, including changes later reverted. Return only the Codex verdict JSON.",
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
			this.host.note({ type: "fixes", round: this.round, report });
			const scope = await this.host.snapshot("fix");
			for (const row of report.items) {
				const f = confirmed.find((f) => f.id === row.id);
				if (f && row.status === "failed") f.fix = "failed";
			}
			const tested = this.testedCommit(scope, report.head);
			check(
				report.passed &&
					tested &&
					report.items.every((f) => f.status === "fixed"),
				"Missing tested fix commit, unsuccessful validation, or failed remediation",
			);
			for (const f of confirmed) f.fix = "fixed";
			this.validations.push(`${tested.command}: ${report.validation}`);
			this.scope = scope;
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
		await this.host.snapshot("before-fix");
		this.phase = "remediate";
		this.host.note({
			type: "status",
			text: `Waiting for the author to fix and test ${todo.length} confirmed finding(s).`,
		});
		return this.output(
			JSON.stringify(
				message("FIX_REQUEST", this.round, {
					items: todo,
					debate: answer,
					task: `Fix every confirmed defect, regardless of priority. Use the smallest fix supported by the evidence; confirming a defect does not endorse the reviewer's proposed remedy or speculative extensions. Commit only the fixes as new commits (no amend/rebase); leave unrelated local edits and staged changes alone. Do not push. Run peer_review_validate with appropriate tests on the clean committed fix state. Then call peer_review_exchange with reply={version:1,type:"FIX_RESULT",round:${this.round},payload:{items:[{id,status:"fixed"|"failed",evidence:"..."}],head:"<full tested commit>",passed:true|false,validation:"results"}}.`,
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
