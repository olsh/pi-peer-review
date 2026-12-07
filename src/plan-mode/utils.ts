/** Plan parsing and progress utilities, adapted from Pi 1.8.0 (see README.md and LICENSE). */

export interface TodoItem {
	step: number;
	text: string;
	completed: boolean;
}

export interface Plan {
	text: string;
	steps: TodoItem[];
}

const planLabel = /^ {0,3}(?:Plan:|(\*\*|__)Plan:\1|(\*\*|__)Plan\2:?)[ \t]*$/i;
// Markdown headings can omit the colon and add closing hashes.
const markdownPlanHeading =
	/^ {0,3}#{1,6}[ \t]+(?:Plan:?|(\*\*|__)Plan:\1|(\*\*|__)Plan\2:?)(?:[ \t]+#+)?[ \t]*$/i;
const stepLine = /^([ \t]*)(\d{1,9})[.)]([ \t]+)(\S.*)$/;
const listItemPrefix = /^ {0,3}(?:[-+*]|\d{1,9}[.)]) +(?=\S)/;
const fence = /^([ \t]*(?:(?:[-+*]|\d{1,9}[.)])[ \t]+)?)(`{3,}|~{3,})(.*)$/;
const metadata = /^ {0,3}(?:Goal|Constraints):[ \t]+\S/i;
const sectionHeading =
	/^ {0,3}(?:#{1,6}[ \t]+\S|(?:\*\*)?[a-z][\w /-]{0,50}:(?:\*\*)?[ \t]*$)/i;
const thematicBreak =
	/^ {0,3}(?:(?:\*[ \t]*){3,}|(?:-[ \t]*){3,}|(?:_[ \t]*){3,})$/;
const otherBlock = /^ {0,3}(?:[-+*][ \t]+|>|`{3,}|~{3,}|<\w|<!|<\/)/;

function fenceLineScanner() {
	let delimiter: string | undefined;
	return (line: string) => {
		const marker = fence.exec(line);
		if (!marker) return delimiter ? "code" : "prose";
		if (!delimiter) {
			delimiter = marker[2];
			return "opening-fence";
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

// Plan headings cannot come from HTML comments. Progress markers intentionally can.
function planLineScanner() {
	const scanFence = fenceLineScanner();
	let inComment = false;
	return (line: string) => {
		if (inComment) {
			inComment = !line.includes("-->");
			return "comment";
		}
		const kind = scanFence(line);
		if (kind === "prose" && /^[ \t]*<!--/.test(line)) {
			inComment = !line.includes("-->");
			return "comment";
		}
		return kind;
	};
}

function isPlanHeading(line: string): boolean {
	return planLabel.test(line) || markdownPlanHeading.test(line);
}

function scanPlan(lines: readonly string[]) {
	const scanLine = planLineScanner();
	const prose = new Set<number>();
	let heading = -1;
	let listBodyIndent = Infinity;
	let canWrap = false;
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i];
		const kind = scanLine(line);
		if (kind === "prose") prose.add(i);
		if (!line.trim()) {
			canWrap = false;
			continue;
		}
		const item =
			(kind === "prose" || kind === "opening-fence") &&
			!thematicBreak.test(line)
				? listItemPrefix.exec(line)?.[0]
				: undefined;
		const content = line.slice(item?.length ?? 0).trimStart();
		const isParagraph =
			kind === "prose" &&
			!isPlanHeading(content) &&
			!sectionHeading.test(content) &&
			!thematicBreak.test(content) &&
			!otherBlock.test(content);
		const leading = /^[ \t]*/.exec(line)?.[0] ?? "";
		const indent = leading.includes("\t")
			? Math.max(4, leading.length)
			: leading.length;
		// Indented list children and lazy paragraph continuation lines do not
		// make a nested heading eligible to start a standalone plan.
		if (indent >= listBodyIndent || (canWrap && !item && isParagraph)) {
			canWrap = isParagraph;
			continue;
		}
		listBodyIndent = item?.length ?? Infinity;
		canWrap = !!item && isParagraph;
		if (kind === "prose" && isPlanHeading(line)) heading = i;
	}
	return { heading, prose };
}

/** Parse a plan; diagnostics must not quote the private reply. */
export function parsePlanBlock(
	message: string,
): { plan: Plan; starts: number[] } | { error: string } {
	const lines = message.split(/\r?\n/);
	const { heading, prose } = scanPlan(lines);
	if (heading < 0)
		return {
			error: "Expected a standalone Plan: heading outside a code block.",
		};

	let i = heading + 1;
	while (i < lines.length && (!lines[i].trim() || metadata.test(lines[i]))) i++;
	const first = stepLine.exec(lines[i] ?? "");
	if (!first || !prose.has(i) || first[1].length > 3 || first[1].includes("\t"))
		return {
			error:
				"Expected a top-level numbered step after the plan heading and optional metadata.",
		};
	const baseIndent = first[1].length;
	const steps: TodoItem[] = [];
	const starts: number[] = [];
	const seen = new Set<number>();
	let bodyIndent = baseIndent;
	let nestedIndent: number | undefined;
	let separated = false;
	for (; i < lines.length; i++) {
		const line = lines[i];
		if (!line.trim()) {
			separated = true;
			continue;
		}
		const indent = /^[ \t]*/.exec(line)?.[0] ?? "";
		const item = steps.at(-1);
		if (indent.length >= bodyIndent && indent.length > baseIndent) {
			const paragraph = line.trim();
			if (
				!prose.has(i) ||
				stepLine.test(paragraph) ||
				otherBlock.test(paragraph) ||
				sectionHeading.test(paragraph) ||
				isPlanHeading(paragraph) ||
				thematicBreak.test(paragraph)
			) {
				nestedIndent = indent.length;
			} else if (
				item &&
				(nestedIndent === undefined || indent.length <= nestedIndent)
			) {
				item.text += ` ${paragraph}`;
				nestedIndent = undefined;
			}
			separated = false;
			continue;
		}
		const match = stepLine.exec(line);
		if (!match || !prose.has(i) || indent.length !== baseIndent) {
			if (sectionHeading.test(line) || thematicBreak.test(line)) break;
			// Markdown permits an unindented paragraph continuation without a blank line.
			if (
				item &&
				!separated &&
				!match &&
				prose.has(i) &&
				!otherBlock.test(line) &&
				indent.length >= baseIndent
			) {
				item.text += ` ${line.trim()}`;
				continue;
			}
			// If more numbered items follow before another section, this boundary
			// is ambiguous. Do not offer the prefix as an executable plan.
			for (let j = i; j < lines.length; j++) {
				if (!prose.has(j)) continue;
				if (sectionHeading.test(lines[j]) || thematicBreak.test(lines[j]))
					break;
				const next = stepLine.exec(lines[j]);
				if (next && next[1].length <= baseIndent)
					return {
						error: "The numbered list has an ambiguous break between steps.",
					};
			}
			break;
		}
		separated = false;
		nestedIndent = undefined;
		const step = Number(match[2]);
		if (step === 0) return { error: "A step is numbered zero." };
		if (seen.has(step)) return { error: "Two steps have the same number." };
		seen.add(step);
		bodyIndent = baseIndent + match[2].length + 1 + match[3].length;
		steps.push({ step, text: match[4].trim(), completed: false });
		starts.push(i - heading);
	}
	return {
		plan: { text: lines.slice(heading, i).join("\n").trim(), steps },
		starts,
	};
}

export function extractPlan(message: string) {
	const parsed = parsePlanBlock(message);
	return "plan" in parsed ? parsed.plan : undefined;
}

/** Split an accepted plan using the same top-level item boundaries as progress tracking. */
export function planSourceBlocks(text: string): string[] | undefined {
	const parsed = parsePlanBlock(text);
	if ("error" in parsed || parsed.plan.text !== text) return;
	const lines = text.split("\n");
	return [0, ...parsed.starts].map((start, i) =>
		lines.slice(start, parsed.starts[i]).join("\n"),
	);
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
