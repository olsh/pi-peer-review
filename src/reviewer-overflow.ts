import type { TranscriptContext } from "@earendil-works/pi-ai";
import { estimateTokens } from "@earendil-works/pi-coding-agent";

// Extract only labeled token counts; provider errors can echo private input.
const requestedAndLimit = [
	/prompt (?:is )?too long:\s*(?<requested>[\d,]+) tokens?\s*>\s*(?<limit>[\d,]+) maximum/i,
	/input (?:length|token count)\s*\((?<requested>[\d,]+)\) exceeds (?:the )?(?:model'?s )?maximum (?:context length|number of tokens allowed)\s*\((?<limit>[\d,]+)\)/i,
	/prompt token count of (?<requested>[\d,]+) exceeds the limit of (?<limit>[\d,]+)\b/i,
	/maximum context length is (?<limit>[\d,]+) tokens?[.,]\s+however,?\s+you requested (?<requested>[\d,]+) tokens?/i,
	/maximum prompt length is (?<limit>[\d,]+) but the request contains (?<requested>[\d,]+) tokens?/i,
	/exceeded model token limit:\s*(?<limit>[\d,]+)\s*\(requested:\s*(?<requested>[\d,]+)\)/i,
];

const tokenCount = (value?: string) => {
	if (!value || !/^(?:\d+|\d{1,3}(?:,\d{3})+)$/.test(value)) return;
	const n = Number(value.replaceAll(",", ""));
	return Number.isSafeInteger(n) && n > 0 ? n : undefined;
};
const format = (n: number) => n.toLocaleString("en-US");

export function contextOverflowDetails(
	error: string,
	contextWindow: number,
	request?: TranscriptContext,
): string {
	for (const pattern of requestedAndLimit) {
		const counts = pattern.exec(error)?.groups;
		if (!counts) continue;
		const requested = tokenCount(counts.requested);
		const limit = tokenCount(counts.limit);
		if (requested && limit && requested > limit)
			return `Provider-reported request: ${format(requested)} tokens; limit: ${format(limit)} tokens (${format(requested - limit)} tokens over).`;
	}

	if (/\b(?:request_too_large|decoded body exceeds \d+ bytes)\b/i.test(error))
		return "The provider reported a request-size limit, not a token count; the token overage is unknown.";

	const limitMatch =
		/maximum context length(?: of ([\d,]+) tokens?|\s*\(([\d,]+)\))/i.exec(
			error,
		);
	const reportedLimit = tokenCount(limitMatch?.[1] ?? limitMatch?.[2]);
	const limit = reportedLimit ?? tokenCount(String(contextWindow));
	const estimate = request?.messages.reduce(
		(n, message) => n + estimateTokens(message),
		0,
	);
	const parts = [];
	if (estimate !== undefined)
		parts.push(`Estimated input: ~${format(estimate)} tokens`);
	if (limit) {
		const label = reportedLimit
			? "Provider-reported limit"
			: "Pi model context window";
		parts.push(`${label}: ${format(limit)} tokens`);
	}
	const estimatedOverage =
		estimate !== undefined && limit && estimate > limit
			? ` (estimated ~${format(estimate - limit)} tokens over)`
			: "";
	const summary = parts.length
		? `${parts.join("; ")}${estimatedOverage}. `
		: "";
	return `${summary}The provider did not report enough information to determine the exact overage.`;
}
