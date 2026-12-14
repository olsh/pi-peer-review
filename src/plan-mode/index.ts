/** Plan Mode Extension. Adapted from Pi 1.8.0 (see README.md and LICENSE). */
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { randomUUID } from "node:crypto";
import {
	getCurrentSystemPrompt,
	getCurrentTools,
	type AssistantMessage,
	type ToolCall,
	type Tool,
	type TranscriptContext,
	type SimpleStreamOptions,
	type UserMessage,
} from "@earendil-works/pi-ai";
import type {
	BuildSystemPromptOptions,
	ExtensionAPI,
	ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { Key, Text } from "@earendil-works/pi-tui";
import { realpath } from "node:fs/promises";
import { Type } from "typebox";
import { check } from "../protocol.ts";
import {
	advisorDecisions,
	reviseWithRecap,
	reviseWithoutRecap,
	type AdvisorConcern,
	type AdvisorDecision,
} from "./advisor-revision.ts";
import { advisorSettings, consultAdvisor, loadAdvisor } from "./advisor.ts";
import {
	dispatchModel,
	dispatchPrefix,
	registerDispatch,
	routerModel,
	type DispatchAnswer,
} from "./dispatch.ts";
import {
	cleanPlanMessage,
	finalPlanType,
	formatAdvisorRecap,
	planMessage,
	renderPlan,
} from "./plan-display.ts";
import {
	parsePlanSubmission,
	planSubmissionTool,
	submitPlan,
} from "./plan-submission.ts";
import {
	planningText,
	rejectedDraftPreview,
	showRejectedDraft,
	visibleText,
	within,
} from "./private-planner.ts";
import {
	batchTool,
	eligibleTool,
	gitParameters,
	gitTool,
	handoffAvailability,
	handoffTool,
	inspectGit,
	inspectionTools,
	projectGuidance,
	scopePath,
	supportedInspection,
} from "./project-tools.ts";
import {
	completedSteps,
	CompletionScanner,
	markCompletedSteps,
	type Plan,
	type TodoItem,
} from "./utils.ts";

const progressInstructions = `As soon as you finish a step, report what you completed in visible text. Before starting the next step, put an HTML comment on its own line, with a blank line before it. For step 1, write:

<!-- [DONE:1] -->

Use the exact step number and keep the comment delimiters. Do not put the marker in thinking or a code block, and do not save up markers for the final reply. End with a short summary of changes and verification, not a list of markers.`;
const submissionInstructions = `When the plan is complete, call ${submitPlan} once with all steps in order. Do not combine the submission with inspection calls. Write short action titles and add detail only where useful. Plan Mode renders and numbers the plan. Keep raw diagnostic output and private context out of the submission.`;
const discussionPrefix = "Discussion:";
const discussionLabel = "Planner discussion — suggestions, not user decisions";
const drafting = `You are in Plan Mode. Use the conversation and available tools to respond to the latest user request. Use Bash only to inspect the workspace. Do not make changes or execute the plan. If plan_batch is available, use {} to list inspection tools. If you cannot verify something, note your assumption. Keep private reasoning and raw inspection output out of the reply.`;
const draftOrDiscuss = `If the user wants to compare approaches or discuss the problem before drafting, return a user-facing Markdown reply starting with ${discussionPrefix} instead of calling ${submitPlan}. Lay out options and trade-offs and ask focused questions about decisions that would change the plan.
For a plan: ${submissionInstructions}
If you cannot proceed without an answer from the user, instead return just one short paragraph starting with Question: and ending in a question mark.`;
const startDiscussion = `The user wants to brainstorm first. Discuss the relevant options and trade-offs without treating suggestions as decisions. Ask focused questions about what is still undecided and would change the plan. Reply in normal Markdown without a special prefix. Do not draft or submit a plan on this turn.`;
const continueDiscussion = `Continue the planning discussion. Treat previous planner suggestions as options, not user decisions. If important choices are still open, discuss the trade-offs and ask focused questions in normal Markdown without a special prefix. When the user's answers give you enough to propose a plan, submit it for approval without waiting for another request. ${submissionInstructions}`;
// Recognize an explicit request, not a mention such as "implement the brainstorm command".
const requestsBrainstorm =
	/(?:^|\n|[.!?][ \t]+)[ \t]*(?:(?:let['’]s|please|can we|could we)[ \t]+)?brainstorm(?=[ \t.!?\n]|$)/iu;
const questionType = "plan-question";
const discussionType = "plan-discussion";
const failureType = "plan-failure";
const bridgeResult = "Planning run ended.";
const cancelled = "Planning cancelled. No plan was published.";
// A string key survives filters that make a deep copy of the transcript.
const refinementSource = "pi-peer-review-refinement-source";
const batchParameters = Type.Object({
	calls: Type.Optional(
		Type.Array(
			Type.Object({
				name: Type.String(),
				args: Type.Record(Type.String(), Type.Unknown()),
			}),
			{ minItems: 1 },
		),
	),
});

type Resources = Pick<BuildSystemPromptOptions, "contextFiles" | "skills">;
type Inspection = {
	batches: Set<string>;
	tools: ReadonlyMap<string, string>;
	requestTools?: ReadonlySet<string>;
	seen: Set<string>;
	verifyShare?: () => Promise<void>;
	signal: AbortSignal;
};
type Planning = {
	cancel: AbortController;
	host: ExtensionContext;
	turn: AbortSignal;
	root?: string;
	refinement?: { text: string; timestamp: number; token: string };
	print: boolean;
	discussion?: "start" | "continue";
	routed: boolean;
	authorScope?: Inspection;
	inspection?: Inspection;
	history: AgentMessage[];
	calls?: ToolCall[];
	draft?: Plan;
	concerns?: AdvisorConcern[];
	readiness?: "inspect" | "advisor";
	bridgeId?: string;
	callId?: string;
	rejectedText?: string;
	result?:
		| {
				plan: Plan;
				status: string;
				advisorDecisions?: (AdvisorDecision | undefined)[];
		  }
		| {
				reply: {
					customType: typeof questionType | typeof discussionType;
					text: string;
				};
		  }
		| { error: string };
};
interface PlanModeState {
	enabled: boolean;
	todos?: TodoItem[];
	executing?: boolean;
	discussing?: boolean;
	goal?: string;
}

const recapEnabled = (flow: Planning) => !flow.print && flow.host.hasUI;

const isAssistantMessage = (m: AgentMessage): m is AssistantMessage =>
	m.role === "assistant" && Array.isArray(m.content);

function userText({ content }: UserMessage) {
	return typeof content === "string"
		? content
		: content
				.flatMap((part) => (part.type === "text" ? [part.text] : []))
				.join("\n");
}

function publishedText(result: { reply: { text: string } } | { plan: Plan }) {
	return "reply" in result ? result.reply.text : result.plan.text;
}

function todoText(
	{ text, title }: TodoItem,
	bold: (text: string) => string,
	compact = false,
) {
	if (compact && title !== undefined) return bold(title);
	const heading = /^(\*\*|__)(\S.*?)\1/.exec(text);
	return heading
		? bold(heading[2]) + (compact ? "" : text.slice(heading[0].length))
		: text;
}

export function registerPlanFlag(pi: ExtensionAPI) {
	pi.registerFlag("plan", {
		description: "Start in Plan Mode (draft before implementing)",
		type: "boolean",
		default: false,
	});
}

export function installPlanMode(pi: ExtensionAPI) {
	let planModeEnabled = false;
	let executionMode = false;
	let discussing = false;
	let todoItems: TodoItem[] = [];
	let previewDone = new Set<number>();
	let progressStream: CompletionScanner | undefined;
	let planning: Planning | undefined;
	let goal: string | undefined;
	let pendingRefinement: string | undefined;
	let resources: Resources | undefined;
	let generation = 0;
	let debugDrafts = false;
	let lastRejectedDraft: string | undefined;
	const provider = `${dispatchPrefix}-${randomUUID()}`;
	type Selection = {
		model: NonNullable<ExtensionContext["model"]>;
		thinking: NonNullable<ExtensionContext["thinkingLevel"]>;
	};
	let selection: Selection | undefined;
	const savedSelectionType = "plan-primary-selection";
	const isLocal = (id: string) =>
		id.startsWith(`${dispatchPrefix}-`) || id === dispatchPrefix;
	const isPrimary = (model: ExtensionContext["model"]) =>
		!!selection &&
		model?.provider === selection.model.provider &&
		model.id === selection.model.id;
	const isRouter = (model: ExtensionContext["model"]) =>
		model?.provider === provider && model.id === routerModel;
	async function restoreSelection(ctx: ExtensionContext) {
		const saved = selection;
		if (saved && ctx.model?.provider === provider) {
			if (await pi.setModel(saved.model)) pi.setThinkingLevel(saved.thinking);
			else
				ctx.ui.notify(
					"Could not restore the primary model; reselect it in Pi.",
					"warning",
				);
		}
	}
	async function recoverSelection(ctx: ExtensionContext) {
		const branch = ctx.sessionManager.getBranch();
		const latest = branch.findLastIndex(
			(entry) => entry.type === "model_change",
		);
		const interrupted = branch[latest];
		if (interrupted?.type !== "model_change" || !isLocal(interrupted.provider))
			return;
		const previous = branch
			.slice(0, latest)
			.findLast(
				(entry) =>
					entry.type === "custom" && entry.customType === savedSelectionType,
			);
		if (previous?.type !== "custom") return;
		const data = previous.data as
			| {
					provider?: string;
					modelId?: string;
					thinking?: Selection["thinking"];
			  }
			| undefined;
		const model =
			data?.provider &&
			data.modelId &&
			ctx.modelRegistry.find(data.provider, data.modelId);
		if (model && (await pi.setModel(model)))
			pi.setThinkingLevel(data.thinking ?? "off");
		else
			ctx.ui.notify(
				"Could not recover the primary model; reselect it in Pi.",
				"warning",
			);
	}
	async function selectRouter(ctx: ExtensionContext) {
		const route = ctx.modelRegistry.find(provider, routerModel);
		return !!route && (await pi.setModel(route));
	}
	async function teardownDispatch(ctx: ExtensionContext) {
		if (!selection) return;
		try {
			await restoreSelection(ctx);
		} finally {
			selection = undefined;
			pi.unregisterVirtualModel(provider, routerModel);
			pi.unregisterProvider(provider);
		}
	}

	function clearPlanning() {
		generation++;
		planning?.cancel.abort();
		planning = undefined;
		discussing = false;
		goal = undefined;
		pendingRefinement = undefined;
		resources = undefined;
	}

	const inspectionCatalog = (allowBash = false) => {
		const active = new Set(pi.getActiveTools());
		return new Map(
			pi
				.getAllTools()
				.filter(
					(tool) => active.has(tool.name) && eligibleTool(tool, allowBash),
				)
				.map((tool) => [tool.name, JSON.stringify(tool)]),
		);
	};
	const verifyEvidence = (scope: Inspection) => {
		const current = inspectionCatalog(scope.tools.has("bash"));
		check(
			[...scope.seen].every(
				(name) => current.get(name) === scope.tools.get(name),
			),
			"An inspection tool was disabled or changed",
		);
	};
	const bridgeAvailable = () =>
		handoffAvailability(pi.getAllTools(), pi.getActiveTools()) === "available";
	const mayInspect = (scope: Inspection, name: string) =>
		planModeEnabled &&
		planning?.inspection === scope &&
		!scope.signal.aborted &&
		scope.tools.has(name) &&
		(scope.requestTools?.has(name) ?? true) &&
		inspectionCatalog(name === "bash").get(name) === scope.tools.get(name);
	const printType = "plan-printed-clean";
	const advisorInspectionStatus = "plan-advisor-inspection";
	const inspectionStatus = (
		ctx: ExtensionContext,
		names: Iterable<string>,
		{ advisor = false, expectBash = false } = {},
	) => {
		const available = new Set(names);
		const expected = expectBash
			? [...supportedInspection, "bash"]
			: supportedInspection;
		const unavailable = expected.filter(
			(name) =>
				!available.has(name) &&
				!(available.has("bash") && ["grep", "find", "ls"].includes(name)),
		);
		ctx.ui.setStatus(
			advisor ? advisorInspectionStatus : "plan-inspection",
			unavailable.length
				? `${advisor ? "Advisor inspection" : "Inspection"} limited: ${unavailable.join(", ")} inactive or unavailable`
				: undefined,
		);
	};
	function scope(
		signal: AbortSignal,
		options: { allowBash?: boolean; verifyShare?: () => Promise<void> },
	): Inspection {
		return {
			tools: inspectionCatalog(options.allowBash),
			batches: new Set(),
			seen: new Set(),
			signal,
			verifyShare: options.verifyShare,
		};
	}
	function record(kind: string, message: AssistantMessage) {
		pi.appendUsage({
			kind,
			provider: message.provider,
			model: message.model,
			usage: message.usage,
		});
	}
	function localResult(flow: Planning): DispatchAnswer {
		if (!flow.result)
			return flow.print
				? { error: "Private planning could not start." }
				: undefined;
		if (!flow.print) return;
		if ("error" in flow.result) return { error: flow.result.error };
		return { text: publishedText(flow.result) };
	}
	function abortedDraft(flow: Planning): DispatchAnswer {
		// Print mode needs an error stop reason; the UI notification isn't printed.
		if (flow.print) return { error: cancelled };
	}
	async function draftStep(
		context: TranscriptContext,
		bridgeId: string,
		options?: SimpleStreamOptions,
	): Promise<DispatchAnswer> {
		const flow = planning;
		const primary = selection;
		if (!planModeEnabled || !flow || !primary) return;
		if (flow.turn.aborted) return abortedDraft(flow);
		if (flow.result) return localResult(flow);
		if (!isPrimary(flow.host.model)) {
			flow.result = { error: "Primary model changed. No plan was published." };
			return localResult(flow);
		}
		const declared = getCurrentTools(context.messages);
		if (
			!declared.some(({ name }) => name === handoffTool) ||
			!bridgeAvailable()
		) {
			flow.result = {
				error:
					"Private planning could not start. No plan was published; check that the planning tool is active.",
			};
			return localResult(flow);
		}
		const signal = AbortSignal.any(
			options?.signal ? [flow.turn, options.signal] : [flow.turn],
		);
		const concerns = flow.concerns;
		const revising = !!concerns;
		const withDecisions = revising && recapEnabled(flow);
		const fail = (reason: string) => {
			flow.result = { error: `${reason} No plan was published.` };
			return localResult(flow);
		};
		const request = revising ? "Plan revision request" : "Plan draft request";
		try {
			const { model, thinking } = primary;
			flow.authorScope ??= scope(signal, { allowBash: true });
			const inspection = flow.authorScope;
			flow.inspection = inspection;
			inspection.requestTools = new Set(
				revising ? [] : declared.map(({ name }) => name),
			);
			verifyEvidence(inspection);
			const tools: Tool[] = revising
				? []
				: declared.filter(
						({ name }) => name !== handoffTool && mayInspect(inspection, name),
					);
			inspectionStatus(
				flow.host,
				tools
					.map(({ name }) => name)
					.concat(revising ? [...inspection.tools.keys()] : []),
				{ expectBash: inspection.tools.has("bash") },
			);
			const history = context.messages
				.filter((message) => message.role !== "system")
				.map((message) => {
					if (message.role !== "user" || !(refinementSource in message))
						return message;
					// The request-only marker must not reach the provider.
					const { [refinementSource]: _source, ...user } = message;
					return user;
				});
			const refinement = flow.refinement;
			if (refinement && !revising) {
				const sources = context.messages.filter(
					(message): message is UserMessage =>
						message.role === "user" &&
						refinementSource in message &&
						message[refinementSource] === refinement.token,
				);
				if (sources.length !== 1 || userText(sources[0]) !== refinement.text)
					flow.refinement = undefined;
			}
			const canSubmit = revising || flow.discussion !== "start";
			const input = [
				{
					role: "system" as const,
					content: getCurrentSystemPrompt(context.messages),
					// This schema is an output channel, not an inspection capability.
					toolsAdded: canSubmit
						? [...tools, planSubmissionTool(withDecisions)]
						: tools,
					timestamp: Date.now(),
				},
				...history,
			];
			const response = await within(
				() =>
					flow.host.modelRegistry
						.streamSimple(
							model,
							{ messages: input },
							{
								reasoning: thinking === "off" ? undefined : thinking,
								signal,
								cacheRetention: "none",
								onPayload: options?.onPayload,
							},
						)
						.result(),
				signal,
			);
			signal.throwIfAborted();
			record(revising ? "plan-revision" : "plan-draft", response);
			const invalid = (reason: string) => {
				// The failure entry and warning contain only local validation diagnostics.
				if (debugDrafts && !revising)
					flow.rejectedText = rejectedDraftPreview(response);
				const summary = revising
					? "No valid revision after advisor feedback."
					: "The planner returned an invalid plan draft.";
				return fail(`${summary} ${reason}`);
			};
			if (response.stopReason === "error") return fail(`${request} failed.`);
			if (response.stopReason === "aborted")
				return fail(`${request} was interrupted.`);
			if (response.stopReason === "length")
				return fail(`${request} reached the output limit.`);
			if (
				response.stopReason === "pending" ||
				response.stopReason === "deferred"
			)
				return fail(`${request} did not complete.`);
			const calls = response.content.filter((part) => part.type === "toolCall");
			if (calls.length) {
				if (response.stopReason !== "toolUse" && response.stopReason !== "stop")
					return invalid("The reply did not complete its tool calls.");
				const submission = calls.find(({ name }) => name === submitPlan);
				if (submission) {
					if (!canSubmit)
						return invalid(
							"Plan submission is unavailable on the opening brainstorm turn.",
						);
					if (calls.length !== 1)
						return invalid(
							"Submit the plan in a single call without other tool calls.",
						);
					if (submission.argumentsError !== undefined)
						return invalid(
							"The plan submission arguments were not valid JSON.",
						);
					const parsed = parsePlanSubmission(
						submission.arguments,
						withDecisions,
					);
					if ("error" in parsed) return invalid(parsed.error);
					if (revising) {
						flow.result = {
							plan: parsed.plan,
							status:
								"Plan mode — revised after advisor feedback (not re-reviewed)",
							advisorDecisions: withDecisions
								? advisorDecisions(concerns, parsed.decisions)
								: undefined,
						};
						return localResult(flow);
					}
					flow.draft = parsed.plan;
					flow.bridgeId = bridgeId;
					flow.readiness = "advisor";
					return "bridge";
				}
				if (revising)
					return invalid(
						`Expected a ${submitPlan} call, not an inspection call.`,
					);
				if (calls.some((call) => !tools.some(({ name }) => name === call.name)))
					return fail("The planner requested an unavailable inspection tool.");
				flow.calls = calls;
				flow.history.push(response);
				flow.bridgeId = bridgeId;
				flow.readiness = "inspect";
				return "bridge";
			}
			if (response.stopReason !== "stop")
				return invalid("The provider reported tool use without a tool call.");
			if (revising) return invalid(`Expected a ${submitPlan} call.`);
			let raw: string;
			try {
				raw = planningText(response);
			} catch {
				return invalid("The reply contained unsupported control characters.");
			}
			if (!raw) return invalid("The reply contained no visible text.");
			const taggedDiscussion = raw.startsWith(discussionPrefix);
			if (flow.discussion || taggedDiscussion) {
				const text = taggedDiscussion
					? raw.slice(discussionPrefix.length).trim()
					: raw;
				if (!text) return invalid("The discussion contained no text.");
				flow.result = { reply: { customType: discussionType, text } };
				return localResult(flow);
			}
			if (!raw.startsWith("Question:"))
				return invalid(
					`Expected a ${submitPlan} call, a discussion, or a clarifying question.`,
				);
			const prefix = /^Question:[ \t]+/u.exec(raw)?.[0];
			const question = prefix ? raw.slice(prefix.length) : "";
			if (
				question.length < 2 ||
				!question.endsWith("?") ||
				/[\r\n]/u.test(question)
			)
				return invalid("Expected one line in the form Question: …?");
			flow.result = { reply: { customType: questionType, text: question } };
		} catch {
			// The settled handler reports cancellation of the whole run.
			if (flow.turn.aborted) return abortedDraft(flow);
			return fail(
				`${request} ${signal.aborted ? "was interrupted" : "failed"}.`,
			);
		}
		return localResult(flow);
	}
	const textResult = (text: string) => ({
		content: [{ type: "text" as const, text }],
		details: undefined,
	});

	pi.registerTool({
		name: gitTool,
		label: "Inspect planning workspace Git state",
		description:
			"Read workspace Git status (including branch and untracked paths), staged diff, unstaged diff, or recent history. No network or writes.",
		parameters: gitParameters,
		annotations: {
			readOnlyHint: true,
			destructiveHint: false,
			openWorldHint: false,
		},
		async execute(_id, { operation }, signal) {
			const root = planning?.root;
			check(planModeEnabled && root, "Git inspection requires Plan Mode");
			return textResult(await inspectGit(root, operation, signal));
		},
	});
	pi.registerTool({
		name: batchTool,
		label: "Batch planning inspections",
		description:
			"List callable workspace inspection tools with {}, or run calls with {calls:[{name,args}]}. No recursive batches or custom runners.",
		parameters: batchParameters,
		executionMode: "sequential",
		reachesTools: (input) => {
			const scope = planning?.inspection;
			return scope && Array.isArray(input.calls)
				? (input.calls as { name?: unknown }[]).flatMap((call) =>
						typeof call?.name === "string" &&
						call.name !== batchTool &&
						mayInspect(scope, call.name)
							? [call.name]
							: [],
					)
				: [];
		},
		async execute(id, { calls }, signal, _update, ctx) {
			const scope = planning?.inspection;
			check(scope?.batches.has(id) === true, "No active planning batch");
			if (!calls)
				return textResult(
					JSON.stringify({
						tools: [...scope.tools.keys()].filter(
							(name) => name !== batchTool && mayInspect(scope, name),
						),
					}),
				);
			const results: string[] = [];
			for (const { name, args } of calls) {
				signal?.throwIfAborted();
				if (!mayInspect(scope, name) || name === batchTool) {
					results.push(`${name}: unavailable for planning`);
					continue;
				}
				const out = await ctx.executeTool(name, args, { signal });
				const text =
					out.isError || !mayInspect(scope, name)
						? "Inspection failed or was blocked by Pi permissions"
						: out.result.content
								.flatMap((part) => (part.type === "text" ? [part.text] : []))
								.join("\n");
				results.push(`${name}: ${text}`);
			}
			verifyEvidence(scope);
			return textResult(results.join("\n"));
		},
	});

	// Only this model-only tool receives Pi's nested dispatch capability.
	pi.registerTool({
		name: handoffTool,
		label: "Prepare plan privately",
		description: "Internal local planning bridge.",
		parameters: Type.Object({}, { additionalProperties: false }),
		exposure: "model-only",
		executionMode: "sequential",
		reachesTools: () =>
			planning?.calls?.map(({ name }) => name) ?? [
				...inspectionCatalog().keys(),
			],
		renderShell: "self",
		renderCall: () => new Text("", 0, 0),
		renderResult: () => new Text("", 0, 0),
		async execute(id, _args, signal, _update, ctx) {
			const flow = planning;
			check(
				planModeEnabled &&
					flow?.readiness &&
					flow.bridgeId === id &&
					!flow.callId &&
					!flow.turn.aborted,
				"No pending private planning run",
			);
			flow.callId = id;
			const work = flow.readiness;
			flow.readiness = undefined;
			const turn = AbortSignal.any(signal ? [flow.turn, signal] : [flow.turn]);
			const toolsFor = (inspection: Inspection, images = false) =>
				inspectionTools(
					ctx,
					new Set(inspection.tools.keys()),
					(name) => {
						check(
							mayInspect(inspection, name),
							"Inspection tool was disabled or changed",
						);
					},
					images,
				);
			const failure = {
				error: "Plan Advisor unavailable. No plan was published.",
			};
			try {
				flow.root ??= await within(() => realpath(ctx.cwd), turn);
				if (work === "inspect") {
					const inspection = flow.authorScope;
					check(inspection, "No author scope");
					flow.inspection = inspection;
					const tools = toolsFor(
						inspection,
						selection?.model.input.includes("image"),
					);
					const calls = flow.calls ?? [];
					flow.calls = undefined;
					for (const call of calls) {
						turn.throwIfAborted();
						const tool = tools.find(({ name }) => name === call.name);
						const result =
							tool &&
							(await within(
								() => tool.execute(call.id, call.arguments, turn),
								turn,
							).catch(() => undefined));
						turn.throwIfAborted();
						const content = result?.content;
						flow.history.push({
							role: "toolResult",
							toolCallId: call.id,
							toolName: call.name,
							content: content ?? [
								{
									type: "text",
									text: "Inspection failed or was blocked by Pi permissions",
								},
							],
							isError: !content,
							timestamp: Date.now(),
						});
					}
				} else {
					const draft = flow.draft;
					check(draft, "No plan to review");
					const config = await within(() => loadAdvisor(), turn);
					if (!config?.enabled || !config.model) {
						flow.result = { plan: draft, status: "Plan mode - what next?" };
						return { ...textResult(bridgeResult), terminate: true };
					}
					const advice = await consultAdvisor(
						ctx,
						config.model,
						{ goal, refinement: flow.refinement?.text, draft: draft.text },
						(signal, verifyShare) => {
							flow.inspection = scope(signal, { verifyShare });
							const tools = toolsFor(flow.inspection);
							inspectionStatus(
								ctx,
								tools.map(({ name }) => name),
								{ advisor: true },
							);
							return tools;
						},
						(signal, tools) =>
							projectGuidance(
								flow.root ?? ctx.cwd,
								ctx.cwd,
								resources,
								signal,
								tools.find(({ name }) => name === "read"),
							),
						turn,
						(message) => record("plan-advisor", message),
						() => {
							check(flow.inspection, "No advisor inspection scope");
							verifyEvidence(flow.inspection);
						},
					);
					turn.throwIfAborted();
					if (advice.kind !== "reviewed") flow.result = failure;
					else if (!advice.concerns.length) {
						flow.result = {
							plan: draft,
							status: "Plan mode - what next?",
							advisorDecisions: [],
						};
					} else
						flow.concerns = advice.concerns.map((text, index) => ({
							id: index + 1,
							text,
						}));
				}
			} catch {
				if (!turn.aborted)
					flow.result =
						work === "inspect"
							? { error: "Planning inspection failed. No plan was published." }
							: failure;
			} finally {
				flow.inspection = undefined;
				if (work === "advisor")
					ctx.ui.setStatus(advisorInspectionStatus, undefined);
			}
			return { ...textResult(bridgeResult), terminate: true };
		},
	});

	pi.registerMessageRenderer(finalPlanType, renderPlan);
	pi.registerEntryRenderer<TodoItem[]>(
		"plan-complete",
		(entry, _options, theme) => {
			const title = theme.fg("success", theme.bold("Plan Complete! ✓"));
			const lines = (entry.data ?? []).map(
				(item) =>
					`${theme.fg("success", "☑")} ${item.step}. ${todoText(item, (label) => theme.bold(label), true)}`,
			);
			return new Text([title, ...lines].join("\n"), 1, 0);
		},
	);

	const isChecked = (item: TodoItem) =>
		item.completed || previewDone.has(item.step);
	function updateStatus(ctx: ExtensionContext) {
		const { theme } = ctx.ui;
		const tracking = executionMode && todoItems.length > 0;
		if (!planModeEnabled) ctx.ui.setStatus("plan-inspection", undefined);
		ctx.ui.setStatus(
			"plan-mode",
			tracking
				? theme.fg(
						"accent",
						`📋 ${todoItems.filter(isChecked).length}/${todoItems.length}`,
					)
				: planModeEnabled
					? theme.fg("warning", "⏸ plan")
					: undefined,
		);
		ctx.ui.setWidget(
			"plan-todos",
			tracking
				? todoItems.map((item) => {
						const checked = isChecked(item);
						const label = todoText(item, (title) => theme.bold(title), true);
						const box = checked
							? theme.fg("success", "☑")
							: theme.fg("muted", "☐");
						return `${box} ${item.step}. ${checked ? theme.fg("muted", label) : label}`;
					})
				: undefined,
		);
	}
	function persistState() {
		const state: PlanModeState = {
			enabled: planModeEnabled,
			executing: executionMode,
			discussing: discussing || undefined,
			todos: todoItems.map((item) => ({ ...item })),
			goal,
		};
		pi.appendEntry("plan-mode", state);
	}
	function togglePlanMode(ctx: ExtensionContext, nextGoal?: string) {
		planModeEnabled = !planModeEnabled;
		clearPlanning();
		executionMode = false;
		todoItems = [];
		previewDone.clear();
		if (planModeEnabled && nextGoal) goal = nextGoal;
		ctx.ui.notify(
			planModeEnabled
				? "Plan mode enabled. Drafting a plan before implementation."
				: "Plan mode disabled. Using your current Pi tool selection.",
		);
		updateStatus(ctx);
		persistState();
	}
	pi.registerCommand("plan", {
		description: "Toggle Plan Mode (optionally specify an advisor goal)",
		handler: async (args, ctx) => togglePlanMode(ctx, args.trim()),
	});
	pi.registerCommand("plan-advisor-settings", {
		description: "Toggle automatic plan feedback and select an advisor model",
		handler: async (_args, ctx) => {
			try {
				await advisorSettings(ctx);
			} catch (error) {
				ctx.ui.notify(
					error instanceof Error
						? error.message
						: "Plan Advisor settings could not be saved",
					"warning",
				);
			}
		},
	});
	pi.registerCommand("plan-debug", {
		description: "Inspect the last rejected draft in memory (on | off)",
		handler: async (args, ctx) => {
			if (ctx.mode !== "tui") {
				ctx.ui.notify("Plan debug preview is local terminal only.", "warning");
				return;
			}
			const action = args.trim();
			switch (action) {
				case "on":
				case "off":
					debugDrafts = action === "on";
					if (!debugDrafts) lastRejectedDraft = undefined;
					ctx.ui.notify(
						debugDrafts
							? "Plan debug enabled. Rejected draft text may contain sensitive content; it stays in memory."
							: "Plan debug disabled; the preview was cleared.",
						"info",
					);
					return;
				case "":
					if (lastRejectedDraft)
						await showRejectedDraft(ctx, lastRejectedDraft);
					else
						ctx.ui.notify(
							debugDrafts
								? "No rejected draft text to preview."
								: "Run /plan-debug on before reproducing a failure.",
							"info",
						);
					return;
				default:
					ctx.ui.notify("Usage: /plan-debug [on|off]", "warning");
			}
		},
	});
	pi.registerCommand("todos", {
		description: "Show current plan todo list",
		handler: async (_args, ctx) => {
			if (!todoItems.length)
				return ctx.ui.notify(
					"No todos. Create a plan first with /plan",
					"info",
				);
			const list = todoItems
				.map(
					(item) =>
						`${item.step}. ${isChecked(item) ? "✓" : "○"} ${todoText(item, (label) => ctx.ui.theme.bold(label))}`,
				)
				.join("\n");
			ctx.ui.notify(`Plan Progress:\n${list}`, "info");
		},
	});
	pi.registerShortcut(Key.ctrlAlt("p"), {
		description: "Toggle plan mode",
		handler: async (ctx) => togglePlanMode(ctx),
	});

	const isPlanningTool = (name: string) =>
		[handoffTool, gitTool, batchTool].includes(name);
	pi.on("context", (event, ctx) => {
		const customType = (message: AgentMessage) =>
			"customType" in message ? message.customType : undefined;
		const selection = executionMode
			? event.messages.findLastIndex(
					(message) => customType(message) === "plan-mode-execute",
				)
			: -1;
		const executionContext = executionMode
			? event.messages.findLastIndex(
					(message) => customType(message) === "plan-execution-context",
				)
			: -1;
		const bridgeCalls = new Set(
			event.messages.flatMap((message) =>
				isAssistantMessage(message)
					? message.content.flatMap((part) =>
							part.type === "toolCall" && part.name === handoffTool
								? [part.id]
								: [],
						)
					: [],
			),
		);
		const printed = new Map(
			ctx.sessionManager.getBranch().flatMap((entry) => {
				if (entry.type !== "custom" || entry.customType !== printType)
					return [];
				const data = entry.data as { timestamp: number; text: string };
				return [[data.timestamp, data.text] as const];
			}),
		);
		const messages = event.messages
			.filter((msg, index) => {
				if (msg.role === "toolResult" && bridgeCalls.has(msg.toolCallId))
					return false;
				const type = customType(msg);
				if (
					type?.startsWith("plan-advisor-") ||
					type === "plan-mode-context" ||
					type === "plan-complete" ||
					type === "plan-todo-list"
				)
					return false;
				if (type === "plan-mode-execute") return index === selection;
				if (type === "plan-execution-context")
					return executionContext > selection && index === executionContext;
				return true;
			})
			.flatMap((msg): AgentMessage[] => {
				if (isAssistantMessage(msg)) {
					if (isLocal(msg.provider)) {
						const clean = printed.get(msg.timestamp);
						return clean
							? [{ ...msg, content: [{ type: "text", text: clean }] }]
							: [];
					}
					const content = msg.content.filter(
						(part) => part.type !== "toolCall" || !bridgeCalls.has(part.id),
					);
					return content.length ? [{ ...msg, content }] : [];
				}
				if (msg.role !== "custom" || msg.customType !== finalPlanType)
					return [msg];
				const clean = cleanPlanMessage(msg.content, msg.details);
				return clean ? [{ ...msg, content: clean, details: undefined }] : [];
			});
		if (planning?.routed && !planning.result) {
			const refinement = planning.refinement;
			if (refinement && !planning.concerns) {
				// Find the unique input before adding request-only messages.
				// Earlier filters can append unrelated user messages.
				const matches = (msg: AgentMessage) =>
					msg.role === "user" &&
					msg.timestamp === refinement.timestamp &&
					userText(msg) === refinement.text;
				const index = messages.findIndex(matches);
				if (index !== -1 && index === messages.findLastIndex(matches)) {
					const marked = {
						...messages[index],
						[refinementSource]: refinement.token,
					};
					messages[index] = marked;
				}
			}
			if (goal && !planning.concerns)
				messages.push({
					role: "user",
					content: `Additional operator goal: ${goal}`,
					timestamp: Date.now(),
				});
			messages.push(...planning.history);
			if (planning.concerns)
				messages.push({
					role: "user",
					content: JSON.stringify({
						goal,
						draft: planning.draft?.text,
						concerns: planning.concerns,
					}),
					timestamp: Date.now(),
				});
		}
		return { messages };
	});

	pi.on("context_with_system", (event) => {
		const flow = planning;
		const dispatching = !!(planModeEnabled && flow?.routed);
		if (planModeEnabled && flow && !dispatching) {
			const timestamp = Date.now();
			return {
				messages: [
					{
						role: "system",
						content: "Private planning could not start. Do not draft a plan.",
						timestamp,
					},
					{ role: "user", content: "Stop without drafting.", timestamp },
				],
			};
		}
		const catalog =
			dispatching && !flow?.concerns && !flow?.result
				? inspectionCatalog(true)
				: undefined;
		const hasBridge = dispatching && bridgeAvailable();
		const draftInstructions =
			flow?.discussion === "start"
				? startDiscussion
				: flow?.discussion === "continue"
					? continueDiscussion
					: draftOrDiscuss;
		const instructions = flow?.concerns
			? `${recapEnabled(flow) ? reviseWithRecap : reviseWithoutRecap}\n\n${submissionInstructions}`
			: `${drafting}\n\n${draftInstructions}`;
		const messages = event.messages.map((message, i) =>
			message.role === "system"
				? {
						...message,
						...(dispatching &&
							i === 0 &&
							!flow?.result && {
								content: `${typeof message.content === "string" ? message.content : message.content.map(({ text }) => text).join("\n")}\n\n${instructions}`,
							}),
						toolsAdded: message.toolsAdded?.filter(({ name }) =>
							dispatching
								? (name === handoffTool && hasBridge) || catalog?.has(name)
								: !planModeEnabled && !isPlanningTool(name),
						),
					}
				: message,
		);
		return { messages };
	});

	pi.on("tool_call", async (event, ctx) => {
		const { toolName: name, parentToolCallId: parent, toolCallId } = event;
		const flow = planning;
		const block = (reason: string) => ({
			block: true,
			terminate: true,
			reason,
		});
		if (!planModeEnabled)
			return isPlanningTool(name)
				? block("Tool requires Plan Mode")
				: undefined;
		if (
			name === handoffTool &&
			!parent &&
			flow?.readiness &&
			flow.bridgeId === toolCallId &&
			!flow.callId &&
			bridgeAvailable()
		)
			return;
		const scope = flow?.inspection;
		if (
			!flow?.root ||
			!parent ||
			!scope ||
			(parent !== flow.callId && !scope.batches.has(parent)) ||
			!mayInspect(scope, name) ||
			(name === batchTool && parent !== flow.callId)
		)
			return block(`Plan mode: ${name} is unavailable for inspection`);
		try {
			await scopePath(flow.root, name, event.input, ctx.cwd);
			await scope.verifyShare?.();
			if (
				planning !== flow ||
				flow.inspection !== scope ||
				!mayInspect(scope, name)
			)
				return block("Planning inspection ended");
		} catch (error) {
			return block(
				error instanceof Error
					? error.message
					: "Path is outside the workspace",
			);
		}
		scope.seen.add(name);
		if (name === batchTool) scope.batches.add(event.toolCallId);
	});
	pi.on("tool_execution_end", ({ toolCallId }) => {
		planning?.inspection?.batches.delete(toolCallId);
	});

	pi.on("before_agent_start", async (event, ctx) => {
		if (planModeEnabled) {
			const { contextFiles, skills } = event.systemPromptOptions;
			resources = { contextFiles, skills };
			if (
				event.messageType === "user" &&
				ctx.model &&
				!isRouter(ctx.model) &&
				!selection
			) {
				const primary = {
					model: ctx.model,
					thinking: ctx.thinkingLevel ?? "off",
				} satisfies Selection;
				selection = primary;
				const { contextWindow, maxTokens } = primary.model;
				registerDispatch(pi, provider, { contextWindow, maxTokens }, draftStep);
				pi.registerVirtualModel({
					provider,
					id: routerModel,
					name: "Plan Mode (local route)",
					contextWindow,
					maxTokens,
					async route(_request, routeCtx) {
						const local = routeCtx.modelRegistry.find(provider, dispatchModel);
						check(
							local && selection === primary,
							"Local planning route is unavailable",
						);
						await restoreSelection(routeCtx);
						const selected = routeCtx.model;
						check(
							selected?.provider === primary.model.provider &&
								selected.id === primary.model.id,
							"Cannot restore primary for request filtering",
						);
						if (planning) planning.routed = true;
						return { model: local, thinkingLevel: "off" };
					},
				});
				pi.appendEntry(savedSelectionType, {
					provider: primary.model.provider,
					modelId: primary.model.id,
					thinking: primary.thinking,
				});
				if (!(await selectRouter(ctx))) await teardownDispatch(ctx);
			}
			return;
		}
		if (event.messageType === "user" && executionMode && todoItems.length) {
			const todoList = todoItems
				.filter((t) => !t.completed)
				.map((t) => `${t.step}. ${t.text}`)
				.join("\n");
			return {
				message: {
					customType: "plan-execution-context",
					content: `[EXECUTING PLAN - Normal Pi tool selection]\n\nRemaining steps:\n${todoList}\n\nExecute each step in order.\n${progressInstructions}`,
					display: false,
				},
			};
		}
	});
	pi.on("message_start", ({ message }, ctx) => {
		if (executionMode && ctx.hasUI && isAssistantMessage(message))
			progressStream = new CompletionScanner();
		if (!planModeEnabled || message.role !== "user") return;
		lastRejectedDraft = undefined;
		const text = userText(message).trim();
		const refinement =
			pendingRefinement === text
				? { text, timestamp: message.timestamp, token: randomUUID() }
				: undefined;
		pendingRefinement = undefined;
		generation++;
		planning?.cancel.abort();
		const cancel = new AbortController();
		planning = {
			cancel,
			host: ctx,
			turn: ctx.signal
				? AbortSignal.any([cancel.signal, ctx.signal])
				: cancel.signal,
			refinement,
			discussion: requestsBrainstorm.test(text)
				? "start"
				: discussing
					? "continue"
					: undefined,
			routed: false,
			history: [],
			print: ctx.mode === "print",
		};
	});
	pi.on("message_update", ({ assistantMessageEvent: stream }, ctx) => {
		if (!executionMode || !progressStream) return;
		const delta =
			stream.type === "text_delta"
				? stream.delta
				: stream.type === "text_end"
					? "\n"
					: undefined;
		if (delta === undefined) return;
		let changed = false;
		for (const step of progressStream.push(delta)) {
			if (
				!previewDone.has(step) &&
				todoItems.some((item) => item.step === step && !item.completed)
			) {
				previewDone.add(step);
				changed = true;
			}
		}
		if (changed) updateStatus(ctx);
	});
	pi.on("message_end", ({ message }, ctx) => {
		if (!isAssistantMessage(message)) return;
		if (planning && isLocal(message.provider)) {
			const result = planning.result;
			if (
				planning.print &&
				result &&
				!("error" in result) &&
				message.content.some((part) => part.type === "text")
			)
				pi.appendEntry(printType, {
					timestamp: message.timestamp,
					text: publishedText(result),
				});
			return;
		}
		progressStream = undefined;
		if (!executionMode || !ctx.hasUI) return;
		const done = completedSteps(
			["stop", "toolUse"].includes(message.stopReason)
				? visibleText(message)
				: "",
		);
		const next = new Set(
			todoItems.flatMap(({ step, completed }) =>
				!completed && done.has(step) ? [step] : [],
			),
		);
		if (
			next.size === previewDone.size &&
			[...next].every((n) => previewDone.has(n))
		)
			return;
		previewDone = next;
		updateStatus(ctx);
	});
	pi.on("turn_end", async (event, ctx) => {
		const flow = planning;
		if (
			flow?.bridgeId &&
			isAssistantMessage(event.message) &&
			event.message.provider === provider
		) {
			const bridge = event.toolResults.find(
				({ toolCallId }) => toolCallId === flow.bridgeId,
			);
			const ran = flow.callId === flow.bridgeId && bridge && !bridge.isError;
			flow.routed = false;
			flow.callId = flow.bridgeId = undefined;
			if (!flow.turn.aborted) {
				if (!ran || !isPrimary(ctx.model)) {
					flow.result = {
						error: !ran
							? "Private planning was blocked by a tool permission. No plan was published."
							: "Primary model changed. No plan was published.",
					};
					ctx.abort();
				} else if (!flow.result || flow.print) {
					if (await selectRouter(ctx)) return { continue: true };
					flow.result = {
						error:
							"Private planning could not continue. No plan was published.",
					};
					ctx.abort();
				}
			}
		}
		if (
			!isAssistantMessage(event.message) ||
			!executionMode ||
			!todoItems.length
		)
			return;
		const hadPreview = previewDone.size > 0;
		previewDone.clear();
		const marked =
			["stop", "toolUse"].includes(event.message.stopReason) &&
			markCompletedSteps(visibleText(event.message), todoItems);
		if (marked || hadPreview) updateStatus(ctx);
		if (marked) persistState();
	});

	pi.on("agent_settled", async (event, ctx) => {
		await teardownDispatch(ctx);
		progressStream = undefined;
		if (previewDone.size) {
			previewDone.clear();
			updateStatus(ctx);
		}
		if (
			executionMode &&
			todoItems.length &&
			todoItems.every((t) => t.completed)
		) {
			const completed = todoItems;
			executionMode = false;
			todoItems = [];
			updateStatus(ctx);
			persistState();
			pi.appendEntry("plan-complete", completed);
		}
		const flow = planning;
		planning = undefined;
		if (!planModeEnabled || !flow) return;
		const result = flow.result;
		if (
			(flow.turn.aborted || event.aborted) &&
			!(result && "error" in result)
		) {
			ctx.ui.notify(cancelled, "info");
			return;
		}
		if (!result || "error" in result) {
			const reason =
				result?.error ??
				"Private planning could not start. No plan was published; check that the planning tool is active.";
			pi.appendEntry(failureType, { reason });
			if (debugDrafts && !event.aborted && !flow.turn.aborted)
				lastRejectedDraft = flow.rejectedText;
			ctx.ui.notify(reason, "warning");
			return;
		}
		if ("reply" in result) {
			const { customType, text } = result.reply;
			if (customType === discussionType && !discussing) {
				discussing = true;
				persistState();
			}
			if (flow.print) return;
			// Pi replays custom messages as user-role content, including in summaries.
			const content =
				customType === discussionType
					? `**${discussionLabel}**\n\n${text}`
					: text;
			pi.sendMessage(
				{ customType, content, display: true },
				{ triggerTurn: false },
			);
			return;
		}
		const { plan, status, advisorDecisions } = result;
		const published = generation;
		discussing = false;
		todoItems = plan.steps;
		persistState();
		if (!flow.print)
			pi.sendMessage(planMessage(plan.text), { triggerTurn: false });
		if (!ctx.hasUI) return;
		if (!flow.print && advisorDecisions)
			ctx.ui.notify(formatAdvisorRecap(advisorDecisions), "info");
		const choice = await ctx.ui.select(status, [
			"Execute the plan (track progress)",
			"Stay in plan mode",
			"Refine the plan",
		]);
		if (!planModeEnabled || generation !== published) return;
		if (choice === "Execute the plan (track progress)") {
			planModeEnabled = false;
			clearPlanning();
			executionMode = true;
			updateStatus(ctx);
			persistState();
			pi.sendMessage(
				{
					customType: "plan-mode-execute",
					content: `Execute the plan that the user selected.\n\nSelected plan:\n${plan.text}\n\n${progressInstructions}`,
					display: false,
				},
				{ triggerTurn: true, deliverAs: "followUp" },
			);
		} else if (choice === "Refine the plan") {
			const refinement = (await ctx.ui.editor("Refine the plan:", ""))?.trim();
			if (refinement && planModeEnabled && generation === published) {
				pendingRefinement = refinement;
				pi.sendUserMessage(refinement, { deliverAs: "followUp" });
			}
		}
	});

	function restoreState(ctx: ExtensionContext, forcePlan = false) {
		clearPlanning();
		debugDrafts = false;
		lastRejectedDraft = undefined;
		previewDone.clear();
		const entries = ctx.sessionManager.getBranch();
		const index = entries.findLastIndex(
			(entry) => entry.type === "custom" && entry.customType === "plan-mode",
		);
		const entry = entries[index];
		const state =
			entry?.type === "custom"
				? (entry.data as PlanModeState | undefined)
				: undefined;
		planModeEnabled = forcePlan || state?.enabled === true;
		discussing =
			planModeEnabled && state?.enabled === true && state.discussing === true;
		executionMode = !planModeEnabled && state?.executing === true;
		todoItems =
			forcePlan && !state?.enabled
				? []
				: (state?.todos?.map((item) => ({ ...item })) ?? []);
		if (planModeEnabled && state?.enabled) goal = state.goal;
		if (executionMode) {
			for (const item of entries.slice(index + 1)) {
				if (
					item.type === "message" &&
					isAssistantMessage(item.message) &&
					["stop", "toolUse"].includes(item.message.stopReason)
				)
					markCompletedSteps(visibleText(item.message), todoItems);
			}
			if (todoItems.every((item) => item.completed)) {
				executionMode = false;
				todoItems = [];
			}
		}
		updateStatus(ctx);
	}
	pi.on("session_tree", async (_event, ctx) => {
		restoreState(ctx);
		await recoverSelection(ctx);
	});
	pi.on("session_shutdown", async (_event, ctx) => {
		clearPlanning();
		debugDrafts = false;
		lastRejectedDraft = undefined;
		await teardownDispatch(ctx);
	});
	return async (ctx: ExtensionContext) => {
		const forcePlan = pi.getFlag("plan") === true;
		restoreState(ctx, forcePlan);
		await recoverSelection(ctx);
		if (forcePlan) persistState();
	};
}

export default function planModeExtension(pi: ExtensionAPI) {
	registerPlanFlag(pi);
	const start = installPlanMode(pi);
	pi.on("session_start", (_event, ctx) => start(ctx));
}
