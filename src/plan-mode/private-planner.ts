import { Agent, type AgentTool } from "@earendil-works/pi-agent-core";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { check } from "../protocol.ts";

export type RecordUsage = (message: AssistantMessage) => void;

// Bound the wait even if the provider or a tool doesn't honor cancellation promptly.
export async function within<T>(work: () => Promise<T>, signal: AbortSignal) {
	signal.throwIfAborted();
	let abort = () => {};
	try {
		const interrupted = new Promise<never>((_, reject) => {
			abort = () => reject(signal.reason);
			signal.addEventListener("abort", abort, { once: true });
		});
		return await Promise.race([Promise.resolve().then(work), interrupted]);
	} finally {
		signal.removeEventListener("abort", abort);
	}
}

export function visibleText(message: AssistantMessage) {
	return message.content
		.flatMap((block) => (block.type === "text" ? [block.text] : []))
		.join("\n");
}

export function normalizePlanningText(raw: string) {
	const text = raw.replace(/\r\n/g, "\n").trim();
	for (let i = 0; i < text.length; i++) {
		const code = text.charCodeAt(i);
		check(
			(code >= 32 || code === 9 || code === 10) && (code < 127 || code > 159),
			"Planning reply contains control characters",
		);
	}
	return text;
}

export function planningText(message: AssistantMessage) {
	return normalizePlanningText(visibleText(message));
}

export async function advisorReply(
	ctx: ExtensionContext,
	model: NonNullable<ExtensionContext["model"]>,
	systemPrompt: string,
	prompt: string,
	tools: AgentTool[],
	signal: AbortSignal,
	record: RecordUsage,
	verify: () => Promise<void>,
) {
	const agent = new Agent({
		initialState: {
			model,
			tools,
			systemPrompt,
		},
		toolExecution: "sequential",
		streamFn: async (m, c, o) => {
			await within(verify, signal);
			signal.throwIfAborted();
			return ctx.modelRegistry.streamSimple(m, c, {
				...o,
				signal,
				cacheRetention: "none",
			});
		},
	});
	const unsubscribe = agent.subscribe((event) => {
		if (
			event.type === "message_end" &&
			event.message.role === "assistant" &&
			!signal.aborted
		)
			record(event.message);
	});
	try {
		await within(
			() =>
				agent.prompt({ role: "user", content: prompt, timestamp: Date.now() }),
			signal,
		);
		signal.throwIfAborted();
		const last = agent.state.messages.at(-1);
		check(
			last?.role === "assistant" &&
				last.stopReason === "stop" &&
				last.content.every((block) => block.type !== "toolCall"),
			"Planning reply was incomplete",
		);
		return planningText(last);
	} finally {
		unsubscribe();
		agent.abort();
	}
}
