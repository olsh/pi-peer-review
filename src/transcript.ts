import {
	replaceControlCharacters,
	stripTerminalSequences,
} from "@earendil-works/pi-tui";
import type { TranscriptLogLevel } from "./config.ts";
import type { Finding } from "./protocol.ts";
import type { ReviewerActivity } from "./reviewer.ts";
import type { WorkflowEvent } from "./workflow.ts";

export const transcriptTitle = "Peer review transcript (session only)";
type Role = "author" | "reviewer";
type Heading = Readonly<{ title: string; reference?: string }>;
export type TranscriptEntry = Readonly<{
	label: string;
	text: string;
	role?: Role;
	heading?: Heading;
}>;
const maxEntries = 200;
const maxText = 8_000;
const maxTitle = 240;
const clipped = "\n[Text truncated in transcript]";
const clean = (text: string) =>
	stripTerminalSequences(text)
		.replaceAll("\r\n", "\n")
		.split("\n")
		.map(replaceControlCharacters)
		.join("\n");
const speaker = (role: Role, model?: string) =>
	`${role === "author" ? "Author" : "Reviewer"}${model ? ` (${model})` : ""}`;
const findingReference = (id: string) => {
	const match = /^R(\d+)F(\d+)$/.exec(id);
	return match ? `Round ${match[1]} · Finding ${match[2]}` : id;
};
const findingDetails = (f: Finding) =>
	`${f.file}:${f.start}${f.end === f.start ? "" : `–${f.end}`}\n${f.body}`;
const authorDecision = {
	accept: "Accepted",
	challenge: "Challenged",
	needs_evidence: "Evidence requested",
} as const;
const reviewerDecision = {
	confirm: "Confirmed",
	withdraw: "Withdrawn",
	revise: "Revised",
} as const;
const toolActivity = (name: string) => {
	switch (name) {
		case "inspect":
			return "Reading committed source or a skill";
		case "files":
			return "Listing committed files";
		case "history":
			return "Inspecting outgoing history";
		default:
			return `Using read-only tool ${name}`;
	}
};

export class Transcript {
	private entries: TranscriptEntry[] = [];
	private raw = "";
	private truncated = false;
	private listeners = new Set<() => void>();
	private generation = 0;
	private removed = 0;
	private preparing = false;
	private permissions = "";
	private logLevel: TranscriptLogLevel = "info";
	private reviewerModel?: string;
	// Debate, disputes, and fixes refer to findings in the current round.
	private findings = new Map<
		string,
		{ title: string; priority: Finding["priority"] }
	>();

	get history(): readonly TranscriptEntry[] {
		return this.entries;
	}
	get dropped() {
		return this.removed;
	}
	get runId() {
		return this.generation;
	}
	get emptyMessage() {
		return this.preparing ? "Preparing review scope…" : "No review";
	}
	get preview(): TranscriptEntry | undefined {
		if (!this.raw) return undefined;
		return {
			label: `${speaker("reviewer", this.reviewerModel)} · streaming (unvalidated)`,
			role: "reviewer",
			text: clean(this.raw) + (this.truncated ? clipped : ""),
		};
	}
	private changed() {
		for (const listener of this.listeners) {
			try {
				listener();
			} catch {
				/* Display updates must not affect the review. */
			}
		}
	}
	subscribe(listener: () => void) {
		this.listeners.add(listener);
		return () => {
			this.listeners.delete(listener);
		};
	}
	reset(preparing = false) {
		this.generation++;
		this.preparing = preparing;
		this.entries = [];
		this.raw = "";
		this.truncated = false;
		this.removed = 0;
		this.permissions = "";
		this.logLevel = "info";
		this.reviewerModel = undefined;
		this.findings.clear();
		this.changed();
	}
	configure(logLevel: TranscriptLogLevel, reviewerModel: string) {
		this.logLevel = logLevel;
		this.reviewerModel = clean(reviewerModel).replaceAll("\n", " ");
	}
	setPermissions(text: string) {
		// One report from the current Pi tool catalog, outside the streamed history cap.
		const firstReport = !this.permissions;
		this.permissions = clean(text);
		this.add(
			"Tool permissions",
			"Inspect the latest round’s complete tool permissions with /peer-review permissions.",
			{ level: "debug" },
		);
		return firstReport;
	}
	permissionSnapshot() {
		return this.permissions || "No reviewer tool permissions recorded.";
	}
	add(
		label: string,
		text: string,
		options?: { level?: TranscriptLogLevel; role?: Role; heading?: Heading },
	) {
		if (options?.level === "debug" && this.logLevel !== "debug") return;
		const heading = options?.heading;
		const budget = heading
			? maxText - heading.title.length - (heading.reference?.length ?? 0) - 2
			: maxText;
		this.entries.push({
			label: clean(label).replaceAll("\n", " "),
			role: options?.role,
			heading,
			text:
				clean(text.slice(0, budget)) + (text.length > budget ? clipped : ""),
		});
		if (this.entries.length > maxEntries) {
			this.entries.shift();
			this.removed++;
		}
		this.changed();
	}
	private rememberFinding(finding: Finding) {
		const title = finding.title.slice(`[${finding.priority}]`.length).trim();
		this.findings.set(finding.id, {
			title:
				clean(title.slice(0, maxTitle)).replaceAll("\n", " ").trim() +
				(title.length > maxTitle ? "…" : ""),
			priority: finding.priority,
		});
	}
	private findingHeading(id: string, decision?: string): Heading {
		const finding = this.findings.get(id);
		const reference = findingReference(id);
		const title = finding?.title || reference;
		return {
			title: decision ? `${title} · ${decision}` : title,
			reference: finding?.title
				? `${reference} · ${finding.priority}`
				: finding?.priority,
		};
	}
	private clearPreview() {
		if (!this.raw) return;
		this.raw = "";
		this.truncated = false;
		this.changed();
	}
	activity(event: ReviewerActivity) {
		if (this.logLevel !== "debug") return;
		switch (event.type) {
			case "reply-start":
				this.clearPreview();
				break;
			case "text": {
				if (!event.delta || this.truncated) break;
				const remaining = maxText - this.raw.length;
				this.raw += event.delta.slice(0, remaining);
				this.truncated = event.delta.length > remaining;
				this.changed();
				break;
			}
			case "tool-start":
				this.clearPreview();
				this.add("Reviewer activity", toolActivity(event.name), {
					level: "debug",
				});
				break;
			case "tool-end":
				if (event.failed)
					this.add("Reviewer activity", `${event.name} failed.`, {
						level: "debug",
					});
				break;
		}
	}
	workflow(event: WorkflowEvent, authorModel?: string) {
		switch (event.type) {
			case "status":
				this.add("Review status", event.text, { level: "debug" });
				break;
			case "dispute": {
				const label = "Unresolved disputes";
				let text = "";
				for (const id of event.ids) {
					const { title, reference } = this.findingHeading(id);
					const line = reference ? `${title} — ${reference}` : title;
					if (text && text.length + 1 + line.length > maxText) {
						this.add(label, text);
						text = "";
					}
					text = text ? `${text}\n${line}` : line;
				}
				if (text) this.add(label, text);
				break;
			}
			case "reviewer-retry":
				this.clearPreview();
				this.add(
					"Review status",
					`${event.purpose === "simplification" ? "Simplification review" : `Round ${event.round}`} · Reviewer reply was invalid; requesting one correction.`,
					{ level: "debug" },
				);
				break;
			case "findings": {
				this.clearPreview();
				const role = "reviewer";
				const label = `${speaker(role, this.reviewerModel)} · Round ${event.round}`;
				this.add(
					label,
					`${event.items.length ? `${event.items.length} ${event.items.length === 1 ? "finding" : "findings"}` : "No findings"}.\n${event.explanation}`,
					{ role },
				);
				this.findings.clear();
				for (const finding of event.items) {
					this.rememberFinding(finding);
					this.add(label, findingDetails(finding), {
						role,
						heading: this.findingHeading(finding.id),
					});
				}
				break;
			}
			case "author": {
				const label = `${speaker("author", authorModel)} · Round ${event.round}`;
				for (const { id, decision, evidence } of event.items) {
					const lines = [
						`Checked: ${evidence.checked}`,
						`Establishes: ${evidence.establishes}`,
					];
					if (evidence.question)
						lines.push(`Open question: ${evidence.question}`);
					this.add(label, lines.join("\n"), {
						role: "author",
						heading: this.findingHeading(id, authorDecision[decision]),
					});
				}
				break;
			}
			case "reviewer": {
				this.clearPreview();
				const label = `${speaker("reviewer", this.reviewerModel)} · Round ${event.round}`;
				for (const { id, decision, evidence, revision } of event.items) {
					if (revision) this.rememberFinding(revision);
					const revised = revision
						? `\nRevised finding:\n${findingDetails(revision)}`
						: "";
					this.add(label, `${evidence}${revised}`, {
						role: "reviewer",
						heading: this.findingHeading(id, reviewerDecision[decision]),
					});
				}
				break;
			}
			case "simplification": {
				this.clearPreview();
				const role = "reviewer";
				const label = `${speaker(role, this.reviewerModel)} · Simplification (advisory)`;
				const { result } = event;
				if (result.status === "unavailable")
					this.add(
						label,
						"Simplification review unavailable; the correctness verdict is unchanged.",
						{ role },
					);
				else if (result.status === "no-changes")
					this.add(label, "Skipped: no net changes to simplify.", { role });
				else if (result.status === "complete") {
					if (!result.suggestions.length)
						this.add(label, "No simplification suggestions.", { role });
					for (const s of result.suggestions)
						this.add(
							label,
							`${s.title} (${s.category})\n${s.file}:${s.line}\nEvidence: ${s.evidence}\nSuggestion: ${s.change}`,
							{ role },
						);
				}
				break;
			}
			case "cleanup": {
				const { report } = event;
				this.add(
					"Cleanups",
					`${report.status === "applied" ? "Applied" : "Skipped"} · ${report.summary}`,
					{ role: "author" },
				);
				if (report.status === "applied")
					this.add(
						"Validation",
						`Reported passed on ${report.head.slice(0, 12)}\n${report.validation}`,
					);
				break;
			}
			case "fixes":
				for (const { id, status, evidence } of event.report.items)
					this.add(
						`${speaker("author", authorModel)} · Round ${event.round} fix report`,
						evidence,
						{
							role: "author",
							heading: this.findingHeading(
								id,
								status === "fixed" ? "Fixed" : "Fix failed",
							),
						},
					);
				this.add(
					"Validation",
					`${event.report.passed ? "Reported passed" : "Reported failed"} on ${event.report.head.slice(0, 12)}\n${event.report.validation}`,
				);
				break;
			case "outcome": {
				this.clearPreview();
				const s = event.summary;
				const priorities = Object.entries(s.byPriority)
					.filter(([, count]) => count > 0)
					.map(([priority, count]) => `${priority}: ${count}`)
					.join(", ");
				this.add(
					"Result",
					[
						`${event.phase === "complete" ? "Completed" : "Failed"} · ${s.stopReason}`,
						`${s.rounds}/${s.started} rounds completed · ${s.findings} ${s.findings === 1 ? "finding" : "findings"}${priorities ? ` (${priorities})` : ""}`,
						`${s.confirmed} confirmed · ${s.withdrawn} withdrawn · ${s.disputed} disputed · ${s.fixed} fixed`,
					].join("\n"),
				);
				break;
			}
		}
	}
	snapshot() {
		const preview = this.preview;
		const entries = preview ? [...this.entries, preview] : this.entries;
		return (
			[
				...(this.dropped
					? [`${this.dropped} older transcript entries omitted.`]
					: []),
				...entries.map(({ label, heading, text }) =>
					[label, heading?.title, heading?.reference, text]
						.filter((line) => line !== undefined)
						.join("\n"),
				),
			].join("\n\n") || this.emptyMessage
		);
	}
}
