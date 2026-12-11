import test from "node:test";
import assert from "node:assert/strict";
import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import {
	createFauxCore,
	fauxAssistantMessage,
} from "@earendil-works/pi-ai/providers/faux";
import { defaults } from "../src/config.ts";
import { reviewer } from "../src/reviewer.ts";

await test("the reviewer has no local deadline", async (t) => {
	const timeout = t.mock.method(AbortSignal, "timeout", () =>
		AbortSignal.abort(),
	);
	const peer = createFauxCore({});
	const model = peer.getModel();
	const ctx = {
		tools: [],
		modelRegistry: { streamSimple: peer.streamSimple },
	} as unknown as ExtensionToolContext;
	const start = () => {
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
			new AbortController().signal,
			() => {},
			() => [],
		);
		t.after(() => session.dispose());
		session.bind(ctx);
		return session;
	};

	peer.setResponses([fauxAssistantMessage("completed")]);
	assert.equal(await start().ask("Review"), "completed");
	assert.equal(timeout.mock.callCount(), 0);
});
