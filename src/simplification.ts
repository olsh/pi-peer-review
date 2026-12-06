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

export const simplificationPrompt = `You are doing a separate, advisory simplification review of the final committed net diff. Do not look for or report defects, assign severity, or return a correctness verdict. Inspect the committed code and applicable project instructions to verify your suggestions. Anchor each suggestion to a line in the diff in a repo-relative file. Do not report unrelated pre-existing cleanup. Recommend only small changes that preserve intended behavior and meaningful coverage:
- duplicate-test: name the retained test and show that it covers the same behavior and failure mode. Similar setup alone is not evidence.
- redundant-check: identify the invariant that makes the check unnecessary on all relevant paths. Do not remove checks at trust boundaries just because today's callers are careful.
- unneeded-code: show the lack of reachable consumers or the existing code that already does the same job. Account for public contracts and dynamic use.
- simpler-approach: point to the concrete branch, layer, or duplicate source of truth that would disappear, and explain why the smaller approach preserves behavior.
Skip style preferences, speculative rewrites, and suggestions you cannot substantiate. Return at most ${maxSuggestions} distinct suggestions, strongest first. Return an empty list if there is nothing worth changing.
Return only JSON: {"suggestions":[{"category":"duplicate-test","title":"...","file":"...","line":1,"evidence":"specific tests, callers or invariants checked","change":"concrete, behavior-preserving simplification"}]}. Valid categories: ${categories.join(", ")}.`;

export function parseSuggestions(value: unknown): Suggestion[] {
	const { suggestions } = obj(value);
	check(Array.isArray(suggestions), "Expected a suggestions array");
	check(
		suggestions.length <= maxSuggestions,
		`Expected at most ${maxSuggestions} suggestions`,
	);
	return suggestions.map((item) => {
		const s = obj(item);
		const category = categories.find((c) => c === s.category);
		check(category, "Invalid simplification category");
		return {
			category,
			title: string(s.title),
			file: string(s.file),
			line: integer(s.line, 1, 1e9),
			evidence: string(s.evidence),
			change: string(s.change),
		};
	});
}
