import {
	createAssistantMessageEventStream,
	type AssistantMessage,
	type SimpleStreamOptions,
	type TranscriptContext,
} from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { randomUUID } from "node:crypto";
import { handoffTool } from "./project-tools.ts";

export const dispatchProvider = "pi-private-plan";
export const dispatchModel = "local-dispatch";
const usage = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

// The local adapter is downstream of all Pi context filters. It never sends a
// network request, and its only outputs are a no-argument bridge call or final print text.
export function registerDispatch(
	pi: ExtensionAPI,
	dispatch: (
		context: TranscriptContext,
		options?: SimpleStreamOptions,
	) => "bridge" | { text: string } | undefined,
) {
	pi.registerProvider(dispatchProvider, {
		name: "Plan Mode local dispatcher",
		baseUrl: "http://localhost",
		api: "pi-private-plan-dispatch",
		apiKey: "local-dispatch-no-auth",
		models: [
			{
				id: dispatchModel,
				name: "Plan Mode (local)",
				reasoning: false,
				input: ["text", "image"],
				cost: usage.cost,
				contextWindow: 1_000_000,
				maxTokens: 8192,
			},
		],
		streamSimple(model, context, options) {
			const stream = createAssistantMessageEventStream();
			const answer = !options?.signal?.aborted && dispatch(context, options);
			const message: AssistantMessage = {
				role: "assistant",
				api: model.api,
				provider: model.provider,
				model: model.id,
				content:
					answer === "bridge"
						? [
								{
									type: "toolCall",
									id: `plan_${randomUUID()}`,
									name: handoffTool,
									arguments: {},
								},
							]
						: answer
							? [{ type: "text", text: answer.text }]
							: [],
				usage,
				timestamp: Date.now(),
				stopReason: answer === "bridge" ? "toolUse" : "stop",
			};
			stream.push({
				type: "done",
				reason: message.stopReason === "toolUse" ? "toolUse" : "stop",
				message,
			});
			stream.end();
			return stream;
		},
	});
}
