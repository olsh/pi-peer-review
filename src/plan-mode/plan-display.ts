import {
	getMarkdownTheme,
	type MessageRenderer,
} from "@earendil-works/pi-coding-agent";
import { Markdown, Text } from "@earendil-works/pi-tui";

export const finalPlanType = "plan-final";
const maxLines = 500;
export const isDisplayablePlan = (text: string) =>
	text.length <= 30_000 && text.split("\n", maxLines + 1).length <= maxLines;

type Change = { kind: "keep" | "add" | "remove"; line: string };

// Compare complete lines, preserving indentation, Markdown and numbering. A
// replacement is emitted as its old lines followed by its new lines.
function compare(before: string, after: string): Change[] | undefined {
	const old = before.split("\n");
	const next = after.split("\n");
	// '## Plan:' and 'Plan:' are the same heading to the plan parser.
	old[0] = next[0];
	if (old.join("\n") === after) return;
	const common = Array.from(
		{ length: old.length + 1 },
		() => new Uint16Array(next.length + 1),
	);
	for (let i = old.length - 1; i >= 0; i--)
		for (let j = next.length - 1; j >= 0; j--)
			common[i][j] =
				old[i] === next[j]
					? 1 + common[i + 1][j + 1]
					: Math.max(common[i + 1][j], common[i][j + 1]);
	const changes: Change[] = [];
	let i = 0;
	let j = 0;
	while (i < old.length || j < next.length) {
		if (i < old.length && j < next.length && old[i] === next[j]) {
			changes.push({ kind: "keep", line: next[j++] });
			i++;
		} else if (
			i < old.length &&
			(j === next.length || common[i + 1][j] >= common[i][j + 1])
		) {
			changes.push({ kind: "remove", line: old[i++] });
		} else {
			changes.push({ kind: "add", line: next[j++] });
		}
	}
	return changes;
}

const displayLine = ({ kind, line }: Change) =>
	kind === "keep" ? line : `${kind === "add" ? "+" : "−"} ${line}`;

export function planMessage(text: string, before?: string) {
	const changes = before === undefined ? undefined : compare(before, text);
	return {
		customType: finalPlanType,
		display: true,
		content: changes ? changes.map(displayLine).join("\n") : text,
		details: { changes, clean: text },
	};
}

export function cleanPlanMessage(
	content: unknown,
	details: unknown,
): string | undefined {
	if (
		details &&
		typeof details === "object" &&
		"clean" in details &&
		typeof details.clean === "string"
	)
		return details.clean;
	if (Array.isArray(details)) {
		const changes = details as Change[];
		return changes
			.filter(({ kind }) => kind !== "remove")
			.map(({ line }) => line)
			.join("\n");
	}
	return typeof content === "string" ? content : undefined;
}

export const renderPlan: MessageRenderer<
	{ changes?: Change[]; clean: string } | Change[]
> = (message, { outputPad }, theme) => {
	const changes = Array.isArray(message.details)
		? message.details
		: message.details?.changes;
	if (!changes)
		return new Markdown(
			typeof message.content === "string" ? message.content : "",
			outputPad,
			0,
			getMarkdownTheme(),
		);
	return new Text(
		changes
			.map((item) => {
				const line = displayLine(item);
				if (item.kind === "remove")
					return theme.style(line, { fg: "error", strikethrough: true });
				if (item.kind === "add")
					return theme.style(line, { fg: "success", bold: true });
				return line;
			})
			.join("\n"),
		outputPad,
		0,
	);
};
