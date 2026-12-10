import test from "node:test";
import assert from "node:assert/strict";
import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import {
	createFauxCore,
	fauxAssistantMessage,
} from "@earendil-works/pi-ai/providers/faux";
import { defaults } from "../src/config.ts";
import { reviewer } from "../src/reviewer.ts";

await test("correctness has no local deadline; simplification keeps its advisory deadline", async (t) => {
	const expiry = new DOMException("Test deadline expired", "TimeoutError");
	let deadline = AbortSignal.abort(expiry);
	const timeout = t.mock.method(AbortSignal, "timeout", () => deadline);
	const peer = createFauxCore({});
	const model = peer.getModel();
	const ctx = {
		tools: [],
		modelRegistry: { streamSimple: peer.streamSimple },
	} as unknown as ExtensionToolContext;
	const start = (purpose: "correctness" | "simplification") => {
		const session = reviewer(
			ctx,
			{},
			model,
			{
				...defaults,
				reviewer: {
					provider: model.provider,
					model: model.id,
					thinkingLevel: "off",
				},
			},
			{
				root: "",
				base: "",
				historyBase: "",
				tip: "",
				source: "",
				remote: "",
				dest: "",
				old: "",
				endpoint: "",
				upstream: false,
			},
			purpose,
			new AbortController().signal,
			() => {},
			() => [],
		);
		t.after(() => session.dispose());
		session.bind(ctx);
		return session;
	};

	peer.setResponses([fauxAssistantMessage("completed")]);
	assert.equal(await start("correctness").ask("Review"), "completed");
	assert.equal(timeout.mock.callCount(), 0);

	await assert.rejects(start("simplification").ask("Suggest"), expiry);
	const validationDeadline = new AbortController();
	deadline = validationDeadline.signal;
	const advisory = start("simplification");
	peer.setResponses([fauxAssistantMessage("advisory completed")]);
	assert.equal(await advisory.ask("Suggest again"), "advisory completed");
	validationDeadline.abort(expiry);
	await assert.rejects(advisory.patchForFile("value"), expiry);
	assert.deepEqual(
		timeout.mock.calls.map((call) => call.arguments),
		[[120_000], [120_000]],
	);
});
