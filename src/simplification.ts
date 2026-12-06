import { check, integer, obj, string } from "./protocol.ts";

const categories = [
	"duplicate-test",
	"redundant-check",
	"unneeded-code",
	"simpler-approach",
] as const;
const maxSuggestions = 3;

export interface Suggestion {
	category: (typeof categories)[number];
	title: string;
	file: string;
	line: number;
	evidence: string;
	change: string;
}

export type SimplificationResult =
	| { status: "not-run" | "no-changes" | "unavailable" }
	| { status: "complete"; suggestions: Suggestion[] };

export const simplificationPrompt = `You are doing a separate, advisory simplification review of the final committed net diff. Do not look for or report defects, assign severity, or return a correctness verdict. Inspect the committed code and applicable project instructions to verify your suggestions. Anchor each suggestion to a tip-side line in a displayed hunk (added or context line), using the repo-relative file path. Do not report unrelated pre-existing cleanup. Recommend only small changes that preserve intended behavior and meaningful coverage:
- duplicate-test: name the retained test and show that it covers the same behavior and failure mode. Similar setup alone is not evidence.
- redundant-check: identify the invariant that makes the check unnecessary on all relevant paths. Do not remove checks at trust boundaries just because today's callers are careful.
- unneeded-code: show the lack of reachable consumers or the existing code that already does the same job. Account for public contracts and dynamic use.
- simpler-approach: point to the concrete branch, layer, or duplicate source of truth that would disappear, and explain why the smaller approach preserves behavior.
Skip style preferences, speculative rewrites, and suggestions you cannot substantiate. Return at most ${maxSuggestions} distinct suggestions, strongest first. Return an empty list if there is nothing worth changing.
Return only JSON: {"suggestions":[{"category":"duplicate-test","title":"...","file":"...","line":1,"evidence":"specific tests, callers or invariants checked","change":"concrete, behavior-preserving simplification"}]}. Valid categories: ${categories.join(", ")}.`;

const gitEscapes: Readonly<Record<string, string>> = {
	a: "\x07",
	b: "\b",
	f: "\f",
	n: "\n",
	r: "\r",
	t: "\t",
	v: "\v",
	'"': '"',
	"\\": "\\",
};
function patchPath(header: string) {
	// With --no-prefix Git prints the repo-relative path, optionally C-quoted.
	// A literal tab after an unquoted path is a separator, not part of the name.
	const path = header.slice(4).replace(/\t$/, "");
	if (path === "/dev/null") return undefined;
	if (!path.startsWith('"')) return path;
	return path
		.slice(1, -1)
		.replace(/(?:\\[0-7]{3})+|\\([abfnrtv"\\])/g, (token, named?: string) =>
			named
				? gitEscapes[named]
				: Buffer.from(
						token
							.slice(1)
							.split("\\")
							.map((octal) => Number.parseInt(octal, 8)),
					).toString("utf8"),
		);
}

function tipHunks(patch: string) {
	const files = new Map<string, { start: number; end: number }[]>();
	let ranges: { start: number; end: number }[] | undefined;
	let expectPath = false;
	for (const row of patch.split("\n")) {
		if (row.startsWith("diff --git ")) {
			expectPath = true;
			ranges = undefined;
		} else if (expectPath && row.startsWith("+++ ")) {
			expectPath = false;
			const file = patchPath(row);
			if (file !== undefined) {
				ranges = [];
				files.set(file, ranges);
			}
		} else if (ranges && row.startsWith("@@ ")) {
			const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(row);
			if (!hunk) continue;
			const start = Number(hunk[1]);
			const count = Number(hunk[2] ?? 1);
			if (count) ranges.push({ start, end: start + count - 1 });
		}
	}
	return files;
}

export function parseSuggestions(value: unknown, patch: string): Suggestion[] {
	const { suggestions } = obj(value);
	check(Array.isArray(suggestions), "Expected a suggestions array");
	check(
		suggestions.length <= maxSuggestions,
		`Expected at most ${maxSuggestions} suggestions`,
	);
	if (!suggestions.length) return [];
	const files = tipHunks(patch);
	return suggestions.map((item) => {
		const s = obj(item);
		const category = categories.find((c) => c === s.category);
		check(category, "Invalid simplification category");
		const file = string(s.file);
		const line = integer(s.line, 1, 1e9);
		check(
			files.get(file)?.some(({ start, end }) => line >= start && line <= end),
			"Every suggestion must point to a tip-side line in a displayed hunk",
		);
		return {
			category,
			title: string(s.title),
			file,
			line,
			evidence: string(s.evidence),
			change: string(s.change),
		};
	});
}
