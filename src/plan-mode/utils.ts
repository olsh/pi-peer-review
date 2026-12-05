/** Plan parsing and progress utilities, adapted from Pi 1.8.0 (see README.md and LICENSE). */

export interface TodoItem {
	step: number;
	text: string;
	completed: boolean;
}

const planHeading =
	/^[ \t]{0,3}(?:#{1,6}[ \t]+)?(?:\*\*)?Plan:(?:\*\*)?[ \t]*$/i;
const stepLine = /^([ \t]*)(\d{1,9})[.)]([ \t]+)(\S.*)$/;
const fence = /^[ \t]{0,3}(`{3,}|~{3,})(.*)$/;

function* proseLines(lines: readonly string[]) {
	let delimiter: string | undefined;
	for (let i = 0; i < lines.length; i++) {
		const marker = fence.exec(lines[i]);
		if (marker) {
			if (!delimiter) delimiter = marker[1];
			else if (marker[1].startsWith(delimiter) && !marker[2].trim())
				delimiter = undefined;
		} else if (!delimiter) yield i;
	}
}

export function extractPlan(
	message: string,
): { text: string; steps: TodoItem[] } | undefined {
	const lines = message.split(/\r?\n/);
	let heading = -1;
	for (const i of proseLines(lines))
		if (planHeading.test(lines[i])) heading = i;
	if (heading < 0) return;

	let i = heading + 1;
	while (i < lines.length && !lines[i].trim()) i++;
	const first = stepLine.exec(lines[i] ?? "");
	if (!first || first[1].length > 3 || first[1].includes("\t")) return;
	const baseIndent = first[1].length;
	const steps: TodoItem[] = [];
	const seen = new Set<number>();
	let bodyIndent = baseIndent;
	for (; i < lines.length; i++) {
		const line = lines[i];
		if (!line.trim()) continue;
		const indent = /^[ \t]*/.exec(line)?.[0] ?? "";
		if (indent.length >= bodyIndent && indent.length > baseIndent) continue; // continuation or nested list
		const match = stepLine.exec(line);
		if (!match || indent.length !== baseIndent) break;
		const step = Number(match[2]);
		if (step === 0 || seen.has(step)) return;
		seen.add(step);
		bodyIndent = baseIndent + match[2].length + 1 + match[3].length;
		steps.push({ step, text: match[4].trim(), completed: false });
	}
	return { text: lines.slice(heading, i).join("\n").trim(), steps };
}

export function markCompletedSteps(text: string, items: TodoItem[]): number {
	const lines = text.split(/\r?\n/);
	const done = new Set<number>();
	for (const i of proseLines(lines)) {
		const match = /^[ \t]{0,3}\[DONE:[ \t]*(\d+)\][ \t]*$/i.exec(lines[i]);
		if (match) done.add(Number(match[1]));
	}
	let marked = 0;
	for (const item of items) {
		if (!item.completed && done.has(item.step)) {
			item.completed = true;
			marked++;
		}
	}
	return marked;
}
