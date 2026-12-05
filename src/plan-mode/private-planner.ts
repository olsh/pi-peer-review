import { Agent, type AgentTool } from "@earendil-works/pi-agent-core";
import type {
	AssistantMessage,
	ImageContent,
	Message,
	SimpleStreamOptions,
	TextContent,
} from "@earendil-works/pi-ai";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { check } from "../protocol.ts";

export type RecordUsage = (message: AssistantMessage) => void;
export class PlanningInputLimit extends Error {}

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

export async function privateReply(
	ctx: ExtensionContext,
	model: NonNullable<ExtensionContext["model"]>,
	systemPrompt: string,
	history: Message[],
	prompt: string | (TextContent | ImageContent)[],
	tools: AgentTool[],
	signal: AbortSignal,
	record: RecordUsage,
	options: {
		advisor?: boolean;
		verify?: () => void | Promise<void>;
		thinkingLevel?: ExtensionContext["thinkingLevel"];
		onPayload?: SimpleStreamOptions["onPayload"];
	} = {},
) {
	const { advisor, verify } = options;
	let requests = 0;
	let tooLarge = false;
	const maxTokens = Math.min(advisor ? 2048 : 8192, model.maxTokens);
	const budget = model.contextWindow - maxTokens - 1024;
	const agent = new Agent({
		initialState: {
			model,
			tools,
			systemPrompt,
			thinkingLevel: advisor
				? undefined
				: (options.thinkingLevel ?? ctx.thinkingLevel),
		},
		toolExecution: "sequential",
		streamFn: async (m, c, o) => {
			if (verify) await within(async () => verify(), signal);
			signal.throwIfAborted();
			check(
				++requests <= (tools.length ? 8 : 1),
				"Planning request budget exceeded",
			);
			// Workspace review has a conservative byte budget. Primary history can
			// include images and is already subject to Pi's normal compaction.
			if (
				advisor &&
				Buffer.byteLength(JSON.stringify(c.messages)) >
					Math.min(100_000, budget)
			) {
				tooLarge = true;
				throw new PlanningInputLimit();
			}
			return ctx.modelRegistry.streamSimple(m, c, {
				...o,
				onPayload: options.onPayload,
				signal,
				cacheRetention: "none",
				maxTokens,
			});
		},
	});
	agent.state.messages = [...agent.state.messages, ...history];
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
		if (tooLarge) throw new PlanningInputLimit();
		const last = agent.state.messages.at(-1);
		check(
			last?.role === "assistant" &&
				last.stopReason === "stop" &&
				last.content.every((block) => block.type !== "toolCall"),
			"Planning reply was incomplete",
		);
		const text = visibleText(last).replace(/\r\n/g, "\n").trim();
		for (let i = 0; i < text.length; i++) {
			const code = text.charCodeAt(i);
			check(
				(code >= 32 || code === 9 || code === 10) && (code < 127 || code > 159),
				"Planning reply contains control characters",
			);
		}
		const privateMessages = agent.state.messages.slice(history.length + 1);
		const sources = new Map(
			privateMessages.flatMap((message) =>
				message.role === "assistant"
					? message.content.flatMap((part) =>
							part.type === "toolCall"
								? [
										[
											part.id,
											JSON.stringify(part.arguments).slice(0, 800),
										] as const,
									]
								: [],
						)
					: [],
			),
		);
		const evidence = advisor
			? []
			: privateMessages.flatMap((message) => {
					if (message.role !== "toolResult" || message.isError) return [];
					return [
						{
							type: "text" as const,
							text: `Private drafting evidence (${message.toolName} ${sources.get(message.toolCallId) ?? ""}):`,
						},
						...message.content,
					];
				});
		return { text, evidence };
	} finally {
		unsubscribe();
		agent.abort();
	}
}
