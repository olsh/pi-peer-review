import assert from "node:assert/strict";
import test from "node:test";
import { normalizeContext } from "@earendil-works/pi-ai";
import { contextOverflowDetails } from "../src/reviewer-overflow.ts";

const request = normalizeContext({
	messages: [{ role: "user", content: "x".repeat(400), timestamp: 1 }],
});

await test("overflow prefers provider counts to local estimates without echoing errors", () => {
	for (const error of [
		"prompt is too long: 213,462 tokens > 200,000 maximum",
		"Input length (213462) exceeds model's maximum context length (200000).",
		"The input token count (213462) exceeds the maximum number of tokens allowed (200000)",
		"prompt token count of 213462 exceeds the limit of 200000",
		"This model's maximum context length is 200000 tokens. However, you requested 213462 tokens (including output).",
		"This model's maximum context length is 200000 tokens, however you requested 213462 tokens.",
		"This model's maximum prompt length is 200000 but the request contains 213462 tokens",
		"Your request exceeded model token limit: 200000 (requested: 213462)",
	]) {
		assert.equal(
			contextOverflowDetails(`${error} PRIVATE_PROVIDER_DETAIL`, 80, request),
			"Provider-reported request: 213,462 tokens; limit: 200,000 tokens (13,462 tokens over).",
		);
	}
});

await test("overflow uses a reported limit when only that count is available", () => {
	const details = contextOverflowDetails(
		"Requested token count exceeds the model's maximum context length of 90 tokens",
		80,
		request,
	);
	assert.match(
		details,
		/Estimated input: ~100 tokens; Provider-reported limit: 90 tokens \(estimated ~10 tokens over\)/,
	);
	assert.match(details, /enough information to determine the exact overage/);
});

await test("overflow does not invent an overage when the estimate fits or the limit is unknown", () => {
	const error = "Your input exceeds the context window of this model";
	const fits = contextOverflowDetails(error, 200, request);
	assert.match(
		fits,
		/Estimated input: ~100 tokens; Pi model context window: 200 tokens\./,
	);
	assert.doesNotMatch(fits, /tokens over/);
	assert.match(fits, /enough information to determine the exact overage/);

	const unknown = contextOverflowDetails(error, 0, request);
	assert.match(unknown, /Estimated input: ~100 tokens\./);
	assert.doesNotMatch(unknown, /context window:|tokens over/);
});

await test("overflow distinguishes an explicit request-size limit from a token limit", () => {
	const details = contextOverflowDetails("413 request_too_large", 80, request);
	assert.match(details, /request-size limit/);
	assert.doesNotMatch(details, /Estimated input|tokens over/);
});
