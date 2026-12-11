/** Plan progress utilities, adapted from Pi 1.8.0 (see README.md and LICENSE). */

export interface TodoItem {
	step: number;
	// Older saved checklists only have Markdown text.
	title?: string;
	text: string;
	completed: boolean;
}

export interface Plan {
	text: string;
	steps: TodoItem[];
}

const fence = /^([ \t]*(?:(?:[-+*]|\d{1,9}[.)])[ \t]+)?)(`{3,}|~{3,})(.*)$/;

function fenceLineScanner() {
	let delimiter: string | undefined;
	return (line: string) => {
		const marker = fence.exec(line);
		if (!marker) return delimiter ? "code" : "prose";
		if (!delimiter) {
			delimiter = marker[2];
			return "code";
		}
		if (
			!marker[1].trim() &&
			marker[2].startsWith(delimiter) &&
			!marker[3].trim()
		)
			delimiter = undefined;
		return "code";
	};
}

function* proseLines(lines: readonly string[]) {
	const scanFence = fenceLineScanner();
	for (let i = 0; i < lines.length; i++)
		if (scanFence(lines[i]) === "prose") yield i;
}

function completionMarker(line: string): number | undefined {
	const match =
		/^ {0,3}(?:<!--[ \t]*\[DONE:[ \t]*(\d+)\][ \t]*-->|\[DONE:[ \t]*(\d+)\])[ \t]*$/i.exec(
			line,
		);
	return match ? Number(match[1] ?? match[2]) : undefined;
}

export function completedSteps(text: string): Set<number> {
	const lines = text.split(/\r?\n/);
	const done = new Set<number>();
	for (const i of proseLines(lines)) {
		const step = completionMarker(lines[i]);
		if (step !== undefined) done.add(step);
	}
	return done;
}

/** Read only newly completed lines and preserve Markdown fence state across chunks. */
export class CompletionScanner {
	private scanFence = fenceLineScanner();
	private partial = "";

	push(delta: string): number[] {
		const lines = delta.split("\n");
		lines[0] = this.partial + lines[0];
		this.partial = lines.pop() ?? "";
		const steps: number[] = [];
		for (const raw of lines) {
			const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
			if (this.scanFence(line) !== "prose") continue;
			const step = completionMarker(line);
			if (step !== undefined) steps.push(step);
		}
		return steps;
	}
}

export function markCompletedSteps(text: string, items: TodoItem[]): number {
	const done = completedSteps(text);
	let marked = 0;
	for (const item of items) {
		if (!item.completed && done.has(item.step)) {
			item.completed = true;
			marked++;
		}
	}
	return marked;
}
