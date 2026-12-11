import type { Config } from "./config.ts";
import type { Scope } from "./git.ts";
import {
	author,
	check,
	findings,
	message,
	obj,
	priorities,
	replies,
	resolve,
	string,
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
	| {
			type: "outcome";
			phase: "complete" | "failed";
			summary: ReturnType<Workflow["summary"]>;
	  };

export interface Host {
	scope: Scope;
	create(scope: Scope): Reviewer | Promise<Reviewer>;
	note(event: WorkflowEvent): void;
	signal: AbortSignal;
}

export type Phase = "investigate" | "debate" | "complete" | "failed";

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
	phase: Phase = "investigate";
	readonly round = 1; // Retain the v1 exchange envelope.
	private turn = 0;
	private findings: Finding[] = [];
	private agent?: Reviewer;
	private invalid = 0;
	stopReason = "";
	last =
		"Call peer_review_exchange with reply={} to begin independent investigation.";
	readonly cfg: Config;
	readonly host: Host;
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
					task: "Explain why the review discussion could not complete and summarize any findings already available.",
				}),
			),
		);
	}
	summary() {
		const counts = (state: Finding["state"]) =>
			this.findings.filter((f) => f.state === state).length;
		return {
			findings: this.findings.length,
			byPriority: Object.fromEntries(
				priorities.map((p) => [
					p,
					this.findings.filter((f) => f.priority === p).length,
				]),
			),
			confirmed: counts("confirmed"),
			withdrawn: counts("withdrawn"),
			disputed: counts("disputed"),
			stopReason: this.stopReason,
		};
	}
	private output(text: string) {
		this.last = text;
		return text;
	}
	private reviewerRetry = () =>
		this.host.note({ type: "reviewer-retry", round: this.round });

	private complete(reviewerReplies: ReturnType<typeof replies> = []) {
		this.dispose();
		this.phase = "complete";
		this.stopReason = this.findings.some((f) => f.state === "disputed")
			? "Discussion ended with disputed findings"
			: this.findings.length
				? "Discussion complete"
				: "No findings";
		this.host.note({
			type: "outcome",
			phase: "complete",
			summary: this.summary(),
		});
		return this.output(
			JSON.stringify(
				message("REVIEW_COMPLETED", this.round, {
					...this.summary(),
					items: this.findings,
					reviewerReplies,
					task: [
						"Start with a short **Peer review:** line with counts and priorities for confirmed, disputed, and withdrawn findings, using the final items. If there are no findings, say so. Name any disputed findings without implying consensus.",
						"Only if you already fixed issues in this session as part of separately requested work, add **Fixed in this session (N):** with one bullet per fix: its known priority and a short title. If a fix has no known priority, say so rather than guessing. Review outcomes do not establish that anything was fixed.",
						"Add a brief **Simplified:** line only for simplifications you already made as part of separately requested work. This review is advisory: do not edit, commit, verify fixes, or run a cleanup pass for it.",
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
				text: "Independent investigation",
			});
			const scope = this.host.scope;
			this.agent = await this.host.create(scope);
			const verdict = await structured(
				this.agent,
				JSON.stringify(
					message("REVIEW_REQUEST", this.round, {
						base: scope.base,
						tip: scope.tip,
						task: "Review the changes between the frozen base and tip. Start with review_diff to list changed paths, then request patches by exact path and follow offsets as needed. Inspect surrounding code and use history to check outgoing commits, including changes later reverted. Return only the Codex verdict JSON.",
					}),
				),
				(v) => ({
					items: findings(v, this.round),
					explanation: string(obj(v).overall_explanation),
				}),
				this.reviewerRetry,
			);
			this.findings = verdict.items;
			this.host.note({ type: "findings", round: this.round, ...verdict });
			this.host.signal.throwIfAborted();
			if (!this.findings.length) return this.complete();
			this.phase = "debate";
			return this.authorRequest();
		}

		const open = this.findings.filter((f) => f.state === "open");
		let args: ReturnType<typeof author>;
		try {
			args = author(value, this.round, open);
		} catch (e) {
			return this.repair(e);
		}
		this.invalid = 0;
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
		this.host.signal.throwIfAborted();
		this.host.note({ type: "reviewer", round: this.round, items: answer });
		resolve(open, args, answer, this.turn >= this.cfg.review.maxDebateTurns);
		const disputed = open.filter((f) => f.state === "disputed");
		if (disputed.length)
			this.host.note({
				type: "dispute",
				ids: disputed.map((f) => f.id),
			});
		if (this.findings.some((f) => f.state === "open"))
			return this.authorRequest(answer);
		return this.complete(answer);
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
					checkout: this.host.scope.root,
					base: this.host.scope.base,
					tip: this.host.scope.tip,
					items: this.findings.filter((f) => f.state === "open"),
					counterarguments,
					task: [
						"Discuss the findings without editing. Inspect the frozen base and tip in the specified checkout, not the working tree or current HEAD. For EVERY open finding, try to disprove it before agreeing: independently inspect the reviewed code, callers, requirements, and relevant tests. Check both what the code does and why it matters for a supported input, a reachable caller, or a documented invariant. A hypothetical example alone does not establish that it applies; a reported production incident is not required.",
						"Accept only an independently supported defect. Challenge with counterevidence. If a material premise is unverified, use needs_evidence and ask a specific question. Do not accept based on reviewer confidence, and do not manufacture objections. On follow-up, check the actual reply or revision.",
						"Judge the defect separately from the suggested remedy: note any unsupported scope in establishes, even when accepting the defect. In checked, cite specific locations, checks performed, or evidence searched for; in establishes, say what those checks do and do not show. Use question for an unresolved material premise of the finding, or null if none (required for accept).",
						`Submit peer_review_exchange with reply={version:1,type:"AUTHOR_RESPONSE",round:${this.round},payload:{items:[{id,decision:"accept"|"challenge"|"needs_evidence",evidence:{checked:"...",establishes:"...",question:null|"specific question"}}]}}.`,
					].join(" "),
				}),
			),
		);
	}
}
