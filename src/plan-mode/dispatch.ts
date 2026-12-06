import {
	createAssistantMessageEventStream,
	type AssistantMessage,
	type SimpleStreamOptions,
	type TranscriptContext,
} from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { randomUUID } from "node:crypto";
import { handoffTool } from "./project-tools.ts";

export const dispatchPrefix = "pi-private-plan";
export const dispatchModel = "local-dispatch";
export const routerModel = "route";
const usage = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};
export type DispatchAnswer =
	| "bridge"
	| { text: string }
	| { error: string }
	| undefined;

// Runs after all of Pi's context filters and emits only dispatch control flow.
export function registerDispatch(
	pi: ExtensionAPI,
	provider: string,
	limits: { contextWindow: number; maxTokens: number },
	dispatch: (
		context: TranscriptContext,
		bridgeId: string,
		options?: SimpleStreamOptions,
	) => Promise<DispatchAnswer>,
) {
	pi.registerProvider(provider, {
		name: "Plan Mode local dispatcher",
		baseUrl: "http://localhost",
		api: provider,
		apiKey: "local-dispatch-no-auth",
		models: [
			{
				id: dispatchModel,
				name: "Plan Mode (local)",
				reasoning: false,
				input: ["text", "image"],
				cost: usage.cost,
				...limits,
			},
		],
		streamSimple(model, context, options) {
			const stream = createAssistantMessageEventStream();
			const bridgeId = `plan_${randomUUID()}`;
			const finish = (answer: DispatchAnswer) => {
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
										id: bridgeId,
										name: handoffTool,
										arguments: {},
									},
								]
							: answer && "text" in answer
								? [{ type: "text", text: answer.text }]
								: [],
					usage,
					timestamp: Date.now(),
					stopReason: answer === "bridge" ? "toolUse" : "stop",
				};
				if (answer && answer !== "bridge" && "error" in answer) {
					message.stopReason = "error";
					message.errorMessage = answer.error;
					stream.push({ type: "error", reason: "error", error: message });
				} else
					stream.push({
						type: "done",
						reason: answer === "bridge" ? "toolUse" : "stop",
						message,
					});
				stream.end();
			};
			void dispatch(context, bridgeId, options).then(finish, () =>
				finish({ error: "Private planning failed." }),
			);
			return stream;
		},
	});
}
