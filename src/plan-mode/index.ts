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
import { clarificationResult, publicClarification } from "./clarification.ts";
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
	showPlanDebug,
	visibleText,
	within,
	type PlanDebugPreview,
} from "./private-planner.ts";
import {
	askTool,
	batchTool,
	eligibleTool,
	gitParameters,
	gitTool,
	handoffAvailability,
	handoffTool,
	inspectGit,
	inspectionTools,
	isPlanClarifier,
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
const drafting = `You are in Plan Mode. Produce a plan for the latest user request, not the work itself. Inspect only the workspace files or Git state you need to understand the request and locate the relevant code. Do not implement, run experiments or tests, generate artifacts, collect or label data, or access live services. Put any such work in the proposed plan instead. User assent during clarification does not authorize execution; only the Execute action does.
If an unresolved decision about scope, constraints, or preferences materially changes the plan, use ${askTool} when available, not questions in prose. Use one short form (at most three questions), and only ask one focused follow-up if otherwise blocked. Do not re-ask answered questions or ask for confirmation when you can draft. When no clarification tool is available, state material assumptions and put unresolved decisions before implementation steps. Keep private reasoning, secrets, and raw inspection output out of the forms and plan.
${submissionInstructions}`;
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
	routed: boolean;
	// Each native form is persisted by Pi; its offset keeps private inspections in order.
	forms: Map<string, number>;
	pendingAsk?: string;
	retriedProse?: boolean;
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
	advisorDiagnostics?: string;
	result?:
		| {
				plan: Plan;
				status: string;
				advisorDecisions?: (AdvisorDecision | undefined)[];
		  }
		| { error: string };
};
interface PlanModeState {
	enabled: boolean;
	todos?: TodoItem[];
	executing?: boolean;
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

function visibleReplyProblem(message: AssistantMessage) {
	try {
		if (!planningText(message)) return "The reply contained no visible text.";
	} catch {
		return "The reply contained unsupported control characters.";
	}
}

function isProseOnly(message: AssistantMessage) {
	return (
		message.stopReason === "stop" &&
		!message.content.some((part) => part.type === "toolCall") &&
		!visibleReplyProblem(message)
	);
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
	let todoItems: TodoItem[] = [];
	let previewDone = new Set<number>();
	let progressStream: CompletionScanner | undefined;
	let planning: Planning | undefined;
	let goal: string | undefined;
	let pendingRefinement: string | undefined;
	let resources: Resources | undefined;
	let generation = 0;
	let debugEnabled = false;
	let lastDebugPreview: PlanDebugPreview | undefined;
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
		// A native form can continue the host run even when the private flow is gone.
		if (planning?.pendingAsk) planning.host.abort();
		planning?.cancel.abort();
		planning = undefined;
		goal = undefined;
		pendingRefinement = undefined;
		resources = undefined;
	}

	const inspectionCatalog = () => {
		const active = new Set(pi.getActiveTools());
		return new Map(
			pi
				.getAllTools()
				.filter((tool) => active.has(tool.name) && eligibleTool(tool))
				.map((tool) => [tool.name, JSON.stringify(tool)]),
		);
	};
	const verifyEvidence = (scope: Inspection) => {
		const current = inspectionCatalog();
		check(
			[...scope.seen].every(
				(name) => current.get(name) === scope.tools.get(name),
			),
			"An inspection tool was disabled or changed",
		);
	};
	const clarificationStatus = "plan-clarification";
	const clarificationLimited =
		"Planning clarification limited: ask_user inactive or filtered";
	const canOfferClarification = (flow: Planning) =>
		flow.host.mode === "tui" && !flow.concerns && flow.forms.size < 2;
	const installedClarifier = () => pi.getAllTools().find(isPlanClarifier);
	const activeClarifier = () =>
		pi.getActiveTools().includes(askTool) ? installedClarifier() : undefined;
	const offeredClarifier = (flow: Planning) =>
		canOfferClarification(flow) ? activeClarifier() : undefined;
	const bridgeAvailable = () =>
		handoffAvailability(pi.getAllTools(), pi.getActiveTools()) === "available";
	const mayInspect = (scope: Inspection, name: string) =>
		planModeEnabled &&
		planning?.inspection === scope &&
		!scope.signal.aborted &&
		scope.tools.has(name) &&
		(scope.requestTools?.has(name) ?? true) &&
		inspectionCatalog().get(name) === scope.tools.get(name);
	const printType = "plan-printed-clean";
	const advisorInspectionStatus = "plan-advisor-inspection";
	const inspectionStatus = (
		ctx: ExtensionContext,
		names: Iterable<string>,
		{ advisor = false } = {},
	) => {
		const available = new Set(names);
		const unavailable = supportedInspection.filter(
			(name) => !available.has(name),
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
		verifyShare?: () => Promise<void>,
	): Inspection {
		return {
			tools: inspectionCatalog(),
			batches: new Set(),
			seen: new Set(),
			signal,
			verifyShare,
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
		return { text: flow.result.plan.text };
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
			flow.authorScope ??= scope(signal);
			const inspection = flow.authorScope;
			flow.inspection = inspection;
			inspection.requestTools = new Set(
				revising ? [] : declared.map(({ name }) => name),
			);
			verifyEvidence(inspection);
			let tools: Tool[] = revising
				? []
				: declared.filter(
						({ name }) => name !== handoffTool && mayInspect(inspection, name),
					);
			inspectionStatus(
				flow.host,
				tools
					.map(({ name }) => name)
					.concat(revising ? [...inspection.tools.keys()] : []),
			);
			const ask = offeredClarifier(flow);
			let askSchema = ask && declared.find(({ name }) => name === askTool);
			if (!revising)
				flow.host.ui.setStatus(
					clarificationStatus,
					canOfferClarification(flow) && !askSchema && installedClarifier()
						? clarificationLimited
						: undefined,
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
			const submissionTool = planSubmissionTool(withDecisions);
			const systemPrompt = getCurrentSystemPrompt(context.messages);
			const usageKind = revising ? "plan-revision" : "plan-draft";
			const requestDraft = async (correction = "") => {
				const clarification = revising
					? ""
					: !askSchema
						? "\n\nNo clarification form is available on this request. Submit the plan if feasible, identifying any assumptions or decisions to resolve before implementation."
						: flow.forms.size === 1
							? "\n\nOne focused follow-up is available, only if a missing answer prevents a useful plan."
							: "";
				const input = [
					{
						role: "system" as const,
						content: systemPrompt + clarification + correction,
						toolsAdded: [
							...tools,
							...(askSchema ? [askSchema] : []),
							submissionTool,
						],
						timestamp: Date.now(),
					},
					...history,
				];
				const reply = await within(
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
				record(correction ? `${usageKind}-format-retry` : usageKind, reply);
				return reply;
			};
			let response = await requestDraft();
			if (!flow.retriedProse && isProseOnly(response)) {
				// Keep only the already filtered context. Never replay the rejected prose.
				check(
					planning === flow && isPrimary(flow.host.model) && bridgeAvailable(),
					"Planning route changed",
				);
				verifyEvidence(inspection);
				flow.retriedProse = true;
				if (debugEnabled && !revising)
					flow.rejectedText = rejectedDraftPreview(response);
				tools = [];
				if (
					askSchema &&
					JSON.stringify(offeredClarifier(flow)) !== JSON.stringify(ask)
				) {
					askSchema = undefined;
					flow.host.ui.setStatus(clarificationStatus, clarificationLimited);
				}
				response = await requestDraft(
					`\n\nYour last reply was plain text and was not shown. Use the conversation, prior inspections, and any operator answers already provided. Do not inspect again or re-ask answered questions. Call ${submitPlan} once with the structured plan; do not write it as prose.${askSchema ? ` Only if a missing decision prevents a useful plan, call ${askTool} instead.` : ""}`,
				);
				if (!isPrimary(flow.host.model)) return fail("Primary model changed.");
				verifyEvidence(inspection);
			}
			const invalid = (reason: string) => {
				// The failure entry and warning contain only local validation diagnostics.
				if (debugEnabled && !revising)
					flow.rejectedText =
						rejectedDraftPreview(response) || flow.rejectedText;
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
				const clarification = calls.find(({ name }) => name === askTool);
				if (clarification) {
					if (!askSchema)
						return invalid(
							"Clarification is unavailable; submit a plan with explicit assumptions if feasible.",
						);
					const limit = flow.forms.size === 0 ? 3 : 1;
					if (calls.length !== 1 || clarification.argumentsError !== undefined)
						return invalid(
							"Expected one clarification call with valid arguments and no other calls.",
						);
					const form = publicClarification(clarification.arguments, limit);
					if (!form)
						return invalid(
							`Expected a valid clarification form with up to ${limit} ${limit === 1 ? "question" : "questions"}.`,
						);
					flow.forms.set(bridgeId, flow.history.length);
					flow.bridgeId = bridgeId;
					flow.pendingAsk = JSON.stringify(ask);
					return {
						call: {
							type: "toolCall",
							id: bridgeId,
							name: askTool,
							arguments: form,
						},
					};
				}
				const submission = calls.find(({ name }) => name === submitPlan);
				if (submission) {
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
						const report = withDecisions
							? advisorDecisions(concerns, parsed.decisions, debugEnabled)
							: undefined;
						flow.advisorDiagnostics = report?.diagnostics;
						flow.result = {
							plan: parsed.plan,
							status:
								"Plan mode — revised after advisor feedback (not re-reviewed)",
							advisorDecisions: report?.decisions,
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
			const problem = visibleReplyProblem(response);
			if (problem) return invalid(problem);
			return invalid(
				`Expected a ${submitPlan} call${askSchema ? ` or a clarification via ${askTool}` : ""}.`,
			);
		} catch {
			// The settled handler reports cancellation of the whole run.
			if (flow.turn.aborted) return abortedDraft(flow);
			return fail(
				`${request} ${signal.aborted ? "was interrupted" : "failed"}.`,
			);
		}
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
							flow.inspection = scope(signal, verifyShare);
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
		if (!planModeEnabled) {
			ctx.ui.setStatus("plan-inspection", undefined);
			ctx.ui.setStatus(clarificationStatus, undefined);
		}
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
		description:
			"Inspect a rejected draft or advisor diagnostics in memory (on | off)",
		handler: async (args, ctx) => {
			if (ctx.mode !== "tui") {
				ctx.ui.notify("Plan debug preview is local terminal only.", "warning");
				return;
			}
			const action = args.trim();
			switch (action) {
				case "on":
				case "off":
					debugEnabled = action === "on";
					if (!debugEnabled) {
						lastDebugPreview = undefined;
						if (planning) {
							planning.rejectedText = undefined;
							planning.advisorDiagnostics = undefined;
						}
					}
					ctx.ui.notify(
						debugEnabled
							? "Plan debug enabled. Advisor diagnostics show only counts and validation outcomes. Rejected draft text may be sensitive and stays in memory."
							: "Plan debug disabled; the preview was cleared.",
						"info",
					);
					return;
				case "":
					if (lastDebugPreview) await showPlanDebug(ctx, lastDebugPreview);
					else
						ctx.ui.notify(
							debugEnabled
								? "No rejected draft or advisor diagnostics to preview."
								: "Run /plan-debug on before reproducing the issue.",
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
						const call = msg.content[0];
						if (
							msg.content.length === 1 &&
							call?.type === "toolCall" &&
							call.name === askTool
						)
							return [msg];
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
			let originalGoal: UserMessage | undefined =
				goal && !planning.concerns
					? {
							role: "user",
							content: `Additional operator goal: ${goal}`,
							timestamp: Date.now(),
						}
					: undefined;
			const { forms, history } = planning;
			// Native forms are already in the session; interleave private reads made before each form.
			let previous = 0;
			for (let i = 0; forms.size && i < messages.length; i++) {
				const msg = messages[i];
				const call = isAssistantMessage(msg) ? msg.content[0] : undefined;
				const offset =
					call?.type === "toolCall" ? forms.get(call.id) : undefined;
				if (offset === undefined) continue;
				const reads = history.slice(previous, offset);
				if (originalGoal) reads.unshift(originalGoal);
				messages.splice(i, 0, ...reads);
				i += reads.length;
				previous = offset;
				originalGoal = undefined;
			}
			if (originalGoal) messages.push(originalGoal);
			messages.push(...history.slice(previous));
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
				? inspectionCatalog()
				: undefined;
		const hasBridge = dispatching && bridgeAvailable();
		const canAsk =
			dispatching && flow && !flow.result && offeredClarifier(flow);
		const instructions = flow?.concerns
			? `${recapEnabled(flow) ? reviseWithRecap : reviseWithoutRecap}\n\n${submissionInstructions}`
			: drafting;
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
								? (name === handoffTool && hasBridge) ||
									(name === askTool && canAsk) ||
									catalog?.has(name)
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
			name === askTool &&
			!parent &&
			flow?.pendingAsk &&
			!flow.turn.aborted &&
			flow.bridgeId === toolCallId &&
			!flow.callId &&
			JSON.stringify(activeClarifier()) === flow.pendingAsk
		) {
			flow.callId = toolCallId;
			return;
		}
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
		lastDebugPreview = undefined;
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
			routed: false,
			forms: new Map(),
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
					text: result.plan.text,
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
			const result = event.toolResults.find(
				({ toolCallId }) => toolCallId === flow.bridgeId,
			);
			const ran = flow.callId === flow.bridgeId && result && !result.isError;
			const asking = flow.pendingAsk !== undefined;
			const form = asking ? clarificationResult(result?.details) : undefined;
			flow.routed = false;
			flow.callId = flow.bridgeId = flow.pendingAsk = undefined;
			if (!flow.turn.aborted) {
				if (ran && form === "cancelled") {
					ctx.abort();
				} else if (!ran || !isPrimary(ctx.model) || form === "invalid") {
					flow.result = {
						error: !isPrimary(ctx.model)
							? "Primary model changed. No plan was published."
							: asking
								? "Planning clarification failed or was blocked. No plan was published."
								: "Private planning was blocked by a tool permission. No plan was published.",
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
			if (
				debugEnabled &&
				flow.rejectedText &&
				!event.aborted &&
				!flow.turn.aborted
			)
				lastDebugPreview = { title: "Rejected draft", text: flow.rejectedText };
			ctx.ui.notify(reason, "warning");
			return;
		}
		if (debugEnabled && flow.advisorDiagnostics)
			lastDebugPreview = {
				title: "Plan Advisor diagnostics",
				text: flow.advisorDiagnostics,
			};
		const { plan, status, advisorDecisions } = result;
		const published = generation;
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
		ctx.ui.setStatus(clarificationStatus, undefined);
		debugEnabled = false;
		lastDebugPreview = undefined;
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
		debugEnabled = false;
		lastDebugPreview = undefined;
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
