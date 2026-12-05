import {
	replaceControlCharacters,
	stripTerminalSequences,
} from "@earendil-works/pi-tui";
import type { Finding } from "./protocol.ts";
import type { ReviewerActivity } from "./reviewer.ts";
import type { WorkflowEvent } from "./workflow.ts";

export const transcriptTitle = "Peer review transcript (session only)";
export type TranscriptEntry = Readonly<{ label: string; text: string }>;
const maxEntries = 200;
const maxText = 8_000;
const clipped = "\n[Text truncated in transcript]";
const clean = (text: string) =>
	stripTerminalSequences(text)
		.replaceAll("\r\n", "\n")
		.split("\n")
		.map(replaceControlCharacters)
		.join("\n");
const findingText = (f: Finding) =>
	`${f.id} ${f.title}\n${f.file}:${f.start}${f.end === f.start ? "" : `–${f.end}`}\n${f.body}`;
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
	private permissions = "";

	get history(): readonly TranscriptEntry[] {
		return this.entries;
	}
	get dropped() {
		return this.removed;
	}
	get runId() {
		return this.generation;
	}
	get preview(): TranscriptEntry | undefined {
		if (!this.raw) return undefined;
		return {
			label: "Reviewer · streaming (unvalidated)",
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
	reset() {
		this.generation++;
		this.entries = [];
		this.raw = "";
		this.truncated = false;
		this.removed = 0;
		this.permissions = "";
		this.changed();
	}
	setPermissions(text: string) {
		// One report from the current Pi tool catalog, outside the streamed history cap.
		this.permissions = clean(text);
		this.add(
			"Tool permissions",
			"Inspect the latest round’s complete tool permissions with /peer-review permissions.",
		);
	}
	permissionSnapshot() {
		return this.permissions || "No reviewer tool permissions recorded.";
	}
	add(label: string, text: string) {
		this.entries.push({
			label,
			text:
				clean(text.slice(0, maxText)) + (text.length > maxText ? clipped : ""),
		});
		if (this.entries.length > maxEntries) {
			this.entries.shift();
			this.removed++;
		}
		this.changed();
	}
	private clearPreview() {
		if (!this.raw) return;
		this.raw = "";
		this.truncated = false;
		this.changed();
	}
	activity(event: ReviewerActivity) {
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
				this.add("Reviewer activity", toolActivity(event.name));
				break;
			case "tool-end":
				if (event.failed)
					this.add("Reviewer activity", `${event.name} failed.`);
				break;
		}
	}
	workflow(event: WorkflowEvent) {
		switch (event.type) {
			case "status":
				this.add("Review status", event.text);
				break;
			case "reviewer-retry":
				this.clearPreview();
				this.add(
					"Review status",
					`Round ${event.round} · Reviewer reply was invalid; requesting one correction.`,
				);
				break;
			case "findings": {
				this.clearPreview();
				const label = `Reviewer · Round ${event.round}`;
				this.add(
					label,
					`${event.items.length ? `${event.items.length} finding(s)` : "No findings"}.\n${event.explanation}`,
				);
				for (const finding of event.items)
					this.add(label, findingText(finding));
				break;
			}
			case "author":
			case "reviewer": {
				if (event.type === "reviewer") this.clearPreview();
				const label = `${event.type === "author" ? "Author" : "Reviewer"} · Round ${event.round}`;
				const addDecision = (
					item: (typeof event.items)[number],
					revision?: Finding,
				) => {
					const decision =
						item.decision === "needs_evidence"
							? "needs evidence"
							: item.decision;
					const revised = revision
						? `\nRevised finding:\n${findingText(revision)}`
						: "";
					this.add(
						label,
						`${item.id} · ${decision}\n${item.evidence}${revised}`,
					);
				};
				if (event.type === "reviewer") {
					for (const item of event.items) addDecision(item, item.revision);
				} else {
					for (const item of event.items) addDecision(item);
				}
				break;
			}
			case "fixes":
				for (const { id, status, evidence } of event.report.items)
					this.add(
						`Author · Round ${event.round} fix report`,
						`${id} · ${status}\n${evidence}`,
					);
				this.add(
					"Validation",
					`${event.report.passed ? "Reported passed" : "Reported failed"} on ${event.report.head}\n${event.report.validation}`,
				);
				break;
			case "outcome": {
				this.clearPreview();
				const s = event.summary;
				this.add(
					"Review status",
					[
						`${event.phase === "complete" ? "Completed" : "Failed"} · ${s.stopReason}`,
						`${s.rounds}/${s.started} round(s) completed · ${s.findings} finding(s) (${Object.entries(
							s.byPriority,
						)
							.map(([p, n]) => `${p}: ${n}`)
							.join(", ")})`,
						`${s.confirmed} confirmed · ${s.withdrawn} withdrawn · ${s.disputed} disputed · ${s.fixed} fixed`,
						`Push: ${s.push}`,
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
				...entries.map((entry) => `${entry.label}\n${entry.text}`),
			].join("\n\n") || "No review"
		);
	}
}
