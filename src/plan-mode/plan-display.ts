import {
	getMarkdownTheme,
	type MessageRenderer,
} from "@earendil-works/pi-coding-agent";
import { Markdown, Text } from "@earendil-works/pi-tui";
import { planSourceBlocks } from "./utils.ts";

export const finalPlanType = "plan-final";
const maxLines = 500;
export const isDisplayablePlan = (text: string) =>
	text.length <= 30_000 && text.split("\n", maxLines + 1).length <= maxLines;

type Edit = { kind: "keep" | "add" | "remove"; text: string };
type Block = Edit | { kind: "inline"; spans: Edit[] };
const word = /^[\p{L}\p{M}\p{N}_]+$/u;
const tokens = (text: string) =>
	text.match(/[\p{L}\p{M}\p{N}_]+|[^\S\n]+|[^\s]|\n/gu) ?? [];

function profile(block: string) {
	// Ignore the list label for alignment only. Numbering changes still get diffed.
	const body = block.replace(/^[ \t]*\d{1,9}[.)][ \t]+/, "").trimEnd();
	const first = body.split("\n", 1)[0];
	const title = /^(\*\*|__)(\S.*?)\1/u.exec(first)?.[2] ?? first;
	const words = new Set<string>();
	for (const { 0: token } of body.matchAll(/[\p{L}\p{M}\p{N}_]{3,}/gu)) {
		words.add(token.toLowerCase());
		if (words.size === 64) break;
	}
	const wordSequence = body.match(/[\p{L}\p{M}\p{N}_]+/gu)?.join(" ");
	return { body, title, words, wordSequence };
}

type Profile = ReturnType<typeof profile>;
function affinity(old: Profile, next: Profile) {
	if (old.body === next.body) return 200;
	// Short steps can differ only in punctuation yet have no fuzzy match.
	if (old.wordSequence && old.wordSequence === next.wordSequence) return 160;
	if (old.title && old.title === next.title) return 125;
	let overlap = 0;
	for (const word of old.words) if (next.words.has(word)) overlap++;
	const score = Math.floor(
		(200 * overlap) / (old.words.size + next.words.size),
	);
	return overlap >= 2 && score >= 33 ? score : 0;
}

const blockCharacters = 8_192;
const blockCells = 90_000;
const planCells = 300_000;
function compareTokens(
	before: string,
	after: string,
	budget: { cells: number },
	preamble: boolean,
): Edit[] | undefined {
	if (before.length > blockCharacters || after.length > blockCharacters) return;
	const old = tokens(before);
	const next = tokens(after);
	const cells = (old.length + 1) * (next.length + 1);
	if (cells > blockCells || cells > budget.cells) return;
	budget.cells -= cells;
	const common = Array.from(
		{ length: old.length + 1 },
		() => new Uint16Array(next.length + 1),
	);
	const isWord = old.map((token) => word.test(token));
	for (let i = old.length - 1; i >= 0; i--)
		for (let j = next.length - 1; j >= 0; j--)
			common[i][j] =
				old[i] === next[j]
					? (isWord[i] ? 6 : 1) + common[i + 1][j + 1]
					: Math.max(common[i + 1][j], common[i][j + 1]);
	const spans: Edit[] = [];
	const append = (kind: Edit["kind"], text: string) => {
		const last = spans.at(-1);
		if (last?.kind === kind) last.text += text;
		else spans.push({ kind, text });
	};
	let i = 0;
	let j = 0;
	let kept = 0;
	while (i < old.length || j < next.length) {
		if (i < old.length && j < next.length && old[i] === next[j]) {
			if (isWord[i]) kept++;
			append("keep", next[j++]);
			i++;
		} else if (
			i < old.length &&
			(j === next.length || common[i + 1][j] >= common[i][j + 1])
		) {
			append("remove", old[i++]);
		} else append("add", next[j++]);
	}
	// Common punctuation and whitespace alone do not make two steps alike.
	const words =
		isWord.filter(Boolean).length + next.filter((t) => word.test(t)).length;
	return preamble || kept * 6 >= words ? spans : undefined;
}

function comparePlanBlocks(before: string, after: string): Block[] | undefined {
	if (before === after) return;
	const blocks: Block[] = [];
	const budget = { cells: planCells };
	const replace = (old: string, next: string, preamble = false) => {
		if (old === next) blocks.push({ kind: "keep", text: next });
		else {
			const spans = compareTokens(old, next, budget, preamble);
			if (spans) blocks.push({ kind: "inline", spans });
			else
				blocks.push({ kind: "remove", text: old }, { kind: "add", text: next });
		}
	};
	const old = isDisplayablePlan(before) ? planSourceBlocks(before) : undefined;
	const next = isDisplayablePlan(after) ? planSourceBlocks(after) : undefined;
	if (!old || !next)
		return [
			{ kind: "remove", text: before },
			{ kind: "add", text: after },
		];
	replace(old[0], next[0], true);
	const from = old.slice(1).map(profile);
	const to = next.slice(1).map(profile);
	// At most 499 x 499 cells, each scoring a bounded profile. Prefer exact
	// bodies and titles, with order-preserving matches across insertions/deletions.
	const best = Array.from(
		{ length: from.length + 1 },
		() => new Uint32Array(to.length + 1),
	);
	for (let i = from.length - 1; i >= 0; i--)
		for (let j = to.length - 1; j >= 0; j--) {
			const score = affinity(from[i], to[j]);
			best[i][j] = Math.max(
				best[i + 1][j],
				best[i][j + 1],
				score ? score + best[i + 1][j + 1] : 0,
			);
		}
	let i = 0;
	let j = 0;
	while (i < from.length || j < to.length) {
		const score =
			i < from.length && j < to.length ? affinity(from[i], to[j]) : 0;
		if (score && best[i][j] === score + best[i + 1][j + 1]) {
			replace(old[++i], next[++j]);
		} else if (
			i < from.length &&
			(j === to.length || best[i + 1][j] >= best[i][j + 1])
		) {
			blocks.push({ kind: "remove", text: old[++i] });
		} else blocks.push({ kind: "add", text: next[++j] });
	}
	return blocks;
}

type LegacyLine = { kind: Edit["kind"]; line: string };
const displayVersion = 2;
type InlineDetails = {
	version: typeof displayVersion;
	blocks?: Block[];
	clean: string;
};
type PlanDetails =
	| InlineDetails
	| { changes?: LegacyLine[]; clean: string }
	| LegacyLine[];
const sign = (kind: Edit["kind"]) => (kind === "add" ? "+" : "−");
const inlineMarker = ({ kind, text }: Edit) =>
	kind === "keep" ? text : `⟦${sign(kind)}${text}⟧`;
const blockMarker = ({ kind, text }: Edit) =>
	kind === "keep"
		? text
		: text
				.split("\n")
				.map((line) => `${sign(kind)} ${line}`)
				.join("\n");

export function planMessage(text: string, before?: string) {
	const blocks =
		before === undefined ? undefined : comparePlanBlocks(before, text);
	const details: InlineDetails = {
		version: displayVersion,
		blocks,
		clean: text,
	};
	return {
		customType: finalPlanType,
		display: true,
		content: blocks
			? blocks
					.map((block) =>
						block.kind === "inline"
							? block.spans.map(inlineMarker).join("")
							: blockMarker(block),
					)
					.join("\n")
			: text,
		details,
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
	if (details && typeof details === "object" && "version" in details) return;
	if (Array.isArray(details)) {
		const changes = details as LegacyLine[];
		return changes
			.filter(({ kind }) => kind !== "remove")
			.map(({ line }) => line)
			.join("\n");
	}
	return typeof content === "string" ? content : undefined;
}

export const renderPlan: MessageRenderer<PlanDetails> = (
	message,
	{ outputPad },
	theme,
) => {
	const style = (kind: Edit["kind"], text: string) => {
		if (kind === "remove")
			return theme.style(text, { fg: "error", strikethrough: true });
		if (kind === "add") return theme.style(text, { fg: "success", bold: true });
		return text;
	};
	const details = message.details;
	if (details && "version" in details) {
		if (details.blocks)
			return new Text(
				details.blocks
					.map((block) =>
						block.kind === "inline"
							? block.spans
									.map((span) =>
										style(
											span.kind,
											span.text.trim() ? span.text : inlineMarker(span),
										),
									)
									.join("")
							: style(block.kind, blockMarker(block)),
					)
					.join("\n"),
				outputPad,
				0,
			);
	} else {
		const lines = Array.isArray(details) ? details : details?.changes;
		if (lines)
			return new Text(
				lines
					.map(({ kind, line }) =>
						style(kind, blockMarker({ kind, text: line })),
					)
					.join("\n"),
				outputPad,
				0,
			);
	}
	return new Markdown(
		typeof message.content === "string" ? message.content : "",
		outputPad,
		0,
		getMarkdownTheme(),
	);
};
