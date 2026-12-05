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
	type Finding,
} from "./protocol.ts";
export interface Reviewer {
	ask(text: string): Promise<string>;
	dispose(): void;
}
export type WorkflowEvent =
	| { type: "status"; text: string }
	| { type: "dispute"; ids: string[] }
	| { type: "reviewer-retry"; round: number }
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
	create(scope: Scope): Reviewer | Promise<Reviewer>;
	patch(scope: Scope, round: number): Promise<string>;
	finish(scope: Scope): Promise<string>;
	note(event: WorkflowEvent): void;
	signal: AbortSignal;
}
export type Phase =
	| "investigate"
	| "debate"
	| "remediate"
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
	current: Finding[] = [];
	agent?: Reviewer;
	scope?: Scope;
	validated?: { tip: string; command: string };
	invalid = 0;
	stopReason = "";
	push = "not authorized";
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
			stopReason: this.stopReason,
			push: this.push,
		};
	}
	private output(text: string) {
		this.last = text;
		return text;
	}
	private reviewerRetry = () =>
		this.host.note({ type: "reviewer-retry", round: this.round });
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
			this.validated = undefined;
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
		this.push = await this.host.finish(this.scope);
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
			JSON.stringify(message("REVIEW_COMPLETED", this.round, this.summary())),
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
			this.agent = await this.host.create(this.scope);
			const patch = await this.host.patch(this.scope, this.round);
			check(
				patch.length <= 240000,
				"Patch exceeds single-review input limit (240000 characters)",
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
			check(
				report.passed &&
					this.validated?.tip === scope.tip &&
					report.head === scope.tip &&
					scope.tip !== this.scope?.tip &&
					report.items.every((f) => f.status === "fixed"),
				"Missing tested fix commit, unsuccessful validation, or failed remediation",
			);
			for (const f of confirmed) f.fix = "fixed";
			this.validations.push(`${this.validated.command}: ${report.validation}`);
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
					task: `Reinvestigate this evidence. Return {version:1,type:"REVIEWER_RESPONSE",round:${this.round},payload:{items:[{id,decision:"confirm"|"withdraw"|"revise",evidence:"..."}]}}. For revise include revision: a full Codex finding object. Do not force agreement.`,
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
					task: `Fix every confirmed defect, regardless of priority. Commit only the fixes as new commits (no amend/rebase); leave unrelated local edits and staged changes alone. Do not push. Run peer_review_validate with appropriate tests on the clean committed fix state. Then call peer_review_exchange with reply={version:1,type:"FIX_RESULT",round:${this.round},payload:{items:[{id,status:"fixed"|"failed",evidence:"..."}],head:"<full tested commit>",passed:true|false,validation:"results"}}.`,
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
					task: `Independently inspect implementation, requirements, call sites and tests for EVERY listed finding. Do not edit yet. Submit peer_review_exchange with reply={version:1,type:"AUTHOR_RESPONSE",round:${this.round},payload:{items:[{id,decision:"accept"|"challenge"|"needs_evidence",evidence:"specific files/lines/tests"}]}}. Accept or challenge on evidence, not authorship.`,
				}),
			),
		);
	}
}
