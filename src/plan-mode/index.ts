/**
 * Plan Mode Extension. Adapted from Pi 1.8.0 (see README.md and LICENSE).
 *
 * Read-only exploration mode for safe code analysis.
 * When enabled, built-in write tools are disabled.
 *
 * Features:
 * - /plan command or Ctrl+Alt+P to toggle
 * - No built-in shells while planning
 * - Extracts numbered plan steps from "Plan:" sections
 * - Markdown comment markers to complete steps during execution
 * - Progress tracking widget during execution
 */

import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import type {
	ExtensionAPI,
	ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { getCurrentTools } from "@earendil-works/pi-ai";
import type { BuildSystemPromptOptions } from "@earendil-works/pi-coding-agent";
import { Key, Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import {
	advisorSettings,
	consultAdvisor,
	currentProject,
	projectPolicy,
	sameConsent,
	type Advice,
	type DraftInput,
	type ProjectConsent,
} from "./advisor.ts";
import { approvalCatalog, disabledTools } from "./approvals.ts";
import { check } from "../protocol.ts";
import {
	batchTool,
	clipInspection,
	eligibleTool,
	gitParameters,
	gitTool,
	handoffAvailability,
	handoffTool,
	inspectGit,
	inspectionTools,
	projectGuidance,
	scopePath,
} from "./project-tools.ts";
import {
	completedSteps,
	CompletionScanner,
	extractPlan,
	markCompletedSteps,
	type TodoItem,
} from "./utils.ts";

const progressInstructions = `As soon as you finish a step, report what you completed in visible text. Before starting the next step, put an HTML comment on its own line, with a blank line before it. For step 1, write:

<!-- [DONE:1] -->

Use the exact step number and keep the comment delimiters. Do not put the marker in thinking or a code block, and do not save up markers for the final reply. End with a short summary of changes and verification, not a list of markers.`;

const batchSize = 4;
const batchDepth = 3;

function batchReachability(
	input: unknown,
	callable: (name: string) => boolean,
) {
	const reached = new Set<string>();
	function visit(args: unknown, depth: number) {
		if (
			depth >= batchDepth ||
			!args ||
			typeof args !== "object" ||
			!("calls" in args) ||
			!Array.isArray(args.calls) ||
			args.calls.length > batchSize
		)
			return;
		for (const call of args.calls as unknown[]) {
			if (
				!call ||
				typeof call !== "object" ||
				!("name" in call) ||
				typeof call.name !== "string" ||
				!callable(call.name)
			)
				continue;
			reached.add(call.name);
			if (call.name === batchTool && "args" in call)
				visit(call.args, depth + 1);
		}
	}
	visit(input, 0);
	return [...reached];
}

const batchParameters = Type.Object({
	cursor: Type.Optional(Type.Integer({ minimum: 0, maximum: 1000 })),
	describe: Type.Optional(Type.String()),
	schemaOffset: Type.Optional(Type.Integer({ minimum: 0 })),
	calls: Type.Optional(
		Type.Array(
			Type.Object({
				name: Type.String(),
				args: Type.Record(Type.String(), Type.Unknown()),
			}),
			{ minItems: 1, maxItems: batchSize },
		),
	),
});
type Budget = { calls: number; seen: Set<string> };
type Dispatch = {
	name: string;
	consent: ProjectConsent;
	author: string;
	advisor: boolean;
	budget: Budget;
	depth: number;
};
const authorModel = (ctx: ExtensionContext) =>
	JSON.stringify([ctx.model?.provider, ctx.model?.id]);

interface PlanModeState {
	enabled: boolean;
	todos?: TodoItem[];
	executing?: boolean;
	goal?: string;
}

// Type guard for assistant messages
function isAssistantMessage(m: AgentMessage): m is AssistantMessage {
	return m.role === "assistant" && Array.isArray(m.content);
}

type Candidate = { text: string; steps: TodoItem[]; status: string };
type Handoff = {
	input: DraftInput;
	consent: ProjectConsent;
	shared: ReadonlySet<string>;
	candidate: Candidate;
	callId?: string;
	budget: Budget;
	advice?: Advice;
};
type Planning = {
	goal?: string;
	refinement?: string;
	candidate?: Candidate;
	revision?: Candidate;
	handoff?: Handoff;
	finish?: Candidate;
};
const menuTitle = "Plan mode - what next?";

function todoText(
	text: string,
	bold: (text: string) => string,
	compact = false,
) {
	const heading = /^(\*\*|__)(\S.*?)\1/.exec(text);
	if (!heading) return text;
	return bold(heading[2]) + (compact ? "" : text.slice(heading[0].length));
}

// Only user-visible text can become an executable plan or leave the primary session.
function visibleText(message: AssistantMessage): string {
	return message.content
		.filter((block) => block.type === "text")
		.map((block) => block.text)
		.join("\n");
}

export default function planModeExtension(pi: ExtensionAPI): void {
	let planModeEnabled = false;
	let executionMode = false;
	let todoItems: TodoItem[] = [];
	let previewDone = new Set<number>();
	let progressStream: CompletionScanner | undefined;
	let planning: Planning | undefined;
	let pendingRefinement: string | undefined;
	let project: ProjectConsent | undefined;
	let policyResolved = false;
	let restricted = false;
	let author = "";
	let planningContext: ExtensionContext | undefined;
	const approvals = approvalCatalog(pi);
	const dispatched = new Map<string, Dispatch>();
	let policyGeneration = 0;
	let resources:
		| Pick<BuildSystemPromptOptions, "contextFiles" | "skills">
		| undefined;
	let declared = new Set<string>();
	let recentAdvice:
		| { key: string; advice: Extract<Advice, { kind: "reviewed" }> }
		| undefined;
	function clearPlanning() {
		planning = undefined;
		pendingRefinement = undefined;
		project = undefined;
		policyResolved = false;
		restricted = false;
		planningContext = undefined;
		policyGeneration++;
		resources = undefined;
		declared.clear();
		recentAdvice = undefined;
	}

	function access(
		ctx: ExtensionContext,
		consent: ProjectConsent,
		names?: string | ReadonlySet<string>,
	) {
		const active = new Set(pi.getActiveTools());
		const grants = new Map(
			consent.tools?.map((tool) => [tool.name, tool.fingerprint]),
		);
		const candidate = approvals.snapshot(ctx);
		return new Map(
			pi.getAllTools().flatMap((tool) => {
				if (
					typeof names === "string"
						? tool.name !== names
						: names && !names.has(tool.name)
				)
					return [];
				const direct = active.has(tool.name) && tool.exposure !== "hidden";
				const callable =
					tool.exposure === "codemode" ||
					tool.exposure === "deferred" ||
					(direct && tool.exposure === "direct");
				const grant = grants.get(tool.name);
				return (direct || callable) &&
					(eligibleTool(tool) ||
						(grant && candidate(tool)?.fingerprint === grant))
					? ([[tool.name, { direct, callable }]] as const)
					: [];
			}),
		);
	}
	const handoffStatus = () =>
		handoffAvailability(pi.getAllTools(), pi.getActiveTools());
	function displayInspection(ctx: ExtensionContext, consent: ProjectConsent) {
		const tools = access(ctx, consent);
		const advisor = [...tools]
			.filter(([, item]) => item.callable)
			.map(([name]) => name);
		const primary = [...tools]
			.filter(
				([, item]) => item.direct || (item.callable && tools.has(batchTool)),
			)
			.map(([name, item]) =>
				item.direct ? name : `${name} (via ${batchTool})`,
			);
		const catalog = pi.getAllTools();
		const candidate = approvals.snapshot(ctx);
		const excluded = catalog
			.filter(({ name }) => name !== handoffTool && !tools.has(name))
			.map((tool) => {
				const verified = candidate(tool);
				const grant = consent.tools?.find(({ name }) => name === tool.name);
				const reason =
					eligibleTool(tool) ||
					(verified && grant?.fingerprint === verified.fingerprint)
						? "inactive"
						: verified
							? grant
								? "changed; reapproval required"
								: "not approved"
							: grant
								? "unverifiable; reapproval required"
								: "not a scoped inspection tool";
				return `${tool.name} (${reason})`;
			});
		for (const { name } of consent.tools ?? []) {
			if (!catalog.some((tool) => tool.name === name))
				excluded.push(`${name} (not registered or not connected)`);
		}
		const advisorOnly = [...tools]
			.filter(([, item]) => !item.direct && !tools.has(batchTool))
			.map(([name]) => name);
		if (advisorOnly.length)
			excluded.push(`primary needs ${batchTool} for ${advisorOnly.join(", ")}`);
		ctx.ui.notify(
			`Primary planning tools: ${primary.join(", ") || "none"}. Project Advisor tools: ${advisor.join(", ") || "none"}. Excluded: ${excluded.join(", ") || "none"}. Required handoff (${handoffTool}): ${handoffStatus()}.`,
			"info",
		);
	}
	async function stillApproved(
		ctx: ExtensionContext,
		consent: ProjectConsent,
		model: string,
	) {
		const currentTurn = () =>
			planModeEnabled &&
			project === consent &&
			authorModel(ctx) === model &&
			!ctx.signal?.aborted;
		try {
			return (
				currentTurn() &&
				sameConsent(consent, await currentProject(ctx)) &&
				currentTurn()
			);
		} catch {
			return false;
		}
	}

	pi.registerTool({
		name: gitTool,
		label: "Inspect planning workspace Git state",
		description:
			"Read the approved workspace's Git status (including branch and untracked paths), staged diff, unstaged diff, or recent history. No network or writes.",
		parameters: gitParameters,
		annotations: {
			readOnlyHint: true,
			destructiveHint: false,
			openWorldHint: false,
		},
		async execute(_id, { operation }, signal) {
			const root = project?.root;
			if (!planModeEnabled || !root)
				throw new Error(
					"Git inspection requires approved Project-aware Plan Mode",
				);
			const text = await inspectGit(root, operation, signal);
			return { content: [{ type: "text", text }], details: undefined };
		},
	});
	pi.registerTool({
		name: batchTool,
		label: "Run approved planning tools",
		description:
			"List approved tool names with {} and follow nextCursor using {cursor}. Get a tool's description and schema with {describe:name} and follow nextSchemaOffset using {describe:name,schemaOffset}. Or run up to four named calls with {calls:[{name,args}]}. Use only to gather plan evidence.",
		parameters: batchParameters,
		executionMode: "sequential",
		reachesTools: (input) => {
			if (!planningContext || !project || !input.calls) return [];
			const tools = access(planningContext, project);
			const shared = planning?.handoff?.shared;
			return batchReachability(
				input,
				(name) => !!tools.get(name)?.callable && (!shared || shared.has(name)),
			);
		},
		async execute(
			id,
			{ calls, cursor, describe, schemaOffset },
			signal,
			_update,
			ctx,
		) {
			const origin = dispatched.get(id);
			check(
				origin?.name === batchTool &&
					(await stillApproved(ctx, origin.consent, origin.author)),
				"No approved planning batch",
			);
			const available = () => {
				const tools = access(ctx, origin.consent);
				return ctx.tools.filter(
					({ name }) =>
						tools.get(name)?.callable &&
						(!origin.advisor || planning?.handoff?.shared.has(name)),
				);
			};
			check(
				!(
					calls &&
					(cursor !== undefined ||
						describe !== undefined ||
						schemaOffset !== undefined)
				) &&
					!(cursor !== undefined && describe !== undefined) &&
					(schemaOffset === undefined || describe !== undefined),
				"Choose either list, describe, or calls",
			);
			if (!calls) {
				const tools = available().sort((a, b) => a.name.localeCompare(b.name));
				let inventory: object;
				if (describe !== undefined) {
					const tool = tools.find(({ name }) => name === describe);
					check(tool, "Tool is not approved or not callable");
					const schema = JSON.stringify(tool.parameters);
					const offset = schemaOffset ?? 0;
					const end = offset + 2800;
					inventory = {
						name: tool.name,
						...(offset === 0 && {
							description: tool.description.slice(0, 600),
						}),
						schemaText: schema.slice(offset, end),
						nextSchemaOffset: end < schema.length ? end : null,
					};
				} else {
					const offset = cursor ?? 0;
					const end = offset + 16;
					inventory = {
						names: tools.slice(offset, end).map(({ name }) => name),
						nextCursor: end < tools.length ? end : null,
					};
				}
				return {
					content: [{ type: "text", text: JSON.stringify(inventory) }],
					details: undefined,
				};
			}
			const results: string[] = [];
			for (const { name, args } of calls) {
				signal?.throwIfAborted();
				if (origin.budget.calls >= 12 || origin.depth >= batchDepth) {
					results.push("Planning inspection budget exhausted.");
					break;
				}
				check(
					await stillApproved(ctx, origin.consent, origin.author),
					"Planning approval changed",
				);
				if (!available().some((tool) => tool.name === name)) {
					results.push(`${name}: not approved or not callable`);
					continue;
				}
				const out = await ctx.executeTool(name, args, { signal });
				check(
					await stillApproved(ctx, origin.consent, origin.author),
					"Planning approval changed",
				);
				const text =
					out.isError || !available().some((tool) => tool.name === name)
						? "Inspection failed or was blocked by Pi permissions"
						: clipInspection(
								out.result.content
									.flatMap((part) => (part.type === "text" ? [part.text] : []))
									.join("\n"),
								1800,
							);
				results.push(`${name}: ${text}`);
			}
			return {
				content: [
					{ type: "text", text: clipInspection(results.join("\n"), 8000) },
				],
				details: undefined,
			};
		},
	});
	// Only a real Pi tool gets the nested execution capability and permission
	// hooks. Expose this one-shot handoff only after a valid draft is captured.
	pi.registerTool({
		name: handoffTool,
		label: "Run Project-aware Plan Advisor",
		description:
			"Run the independent advisor on the captured draft. Call once with no arguments.",
		parameters: Type.Object({}),
		exposure: "model-only",
		executionMode: "sequential",
		reachesTools: () => [...(planning?.handoff?.shared ?? [])],
		async execute(id, _args, signal, _update, ctx) {
			const h = planning?.handoff;
			if (!planModeEnabled || !h || h.callId)
				throw new Error("No pending Plan Advisor handoff");
			h.callId = id;
			const turn = signal ?? ctx.signal;
			const origin = author;
			const verify = async () => {
				check(
					!turn?.aborted &&
						planning?.handoff === h &&
						(await stillApproved(ctx, h.consent, origin)),
					"Planning approval changed",
				);
				const current = access(ctx, h.consent);
				check(
					[...h.shared].every((name) => current.get(name)?.callable),
					"Planning tool identity changed",
				);
			};
			const tools = inspectionTools(ctx, h.shared, verify);
			const read = tools.find(({ name }) => name === "read");
			try {
				h.advice = tools.length
					? await consultAdvisor(ctx, h.input, turn, undefined, {
							consent: h.consent,
							tools,
							verify,
							guidance: (signal) =>
								projectGuidance(
									h.consent.root,
									ctx.cwd,
									resources,
									signal,
									read,
								),
						})
					: { kind: "failed" };
			} catch {
				h.advice = { kind: turn?.aborted ? "cancelled" : "failed" };
			}
			return {
				content: [
					{
						type: "text",
						text: "Plan Advisor handoff finished. Follow the Plan Mode instructions.",
					},
				],
				details: undefined,
			};
		},
	});

	pi.registerFlag("plan", {
		description: "Start in plan mode (read-only exploration)",
		type: "boolean",
		default: false,
	});

	pi.registerEntryRenderer<TodoItem[]>(
		"plan-complete",
		(entry, _options, theme) => {
			const title = theme.fg("success", theme.bold("Plan Complete! ✓"));
			const lines = (entry.data ?? []).map(
				({ step, text }) =>
					`${theme.fg("success", "☑")} ${step}. ${todoText(text, (label) => theme.bold(label), true)}`,
			);
			return new Text([title, ...lines].join("\n"), 1, 0);
		},
	);

	const isChecked = (item: TodoItem) =>
		item.completed || previewDone.has(item.step);

	function updateStatus(ctx: ExtensionContext): void {
		// Footer status
		if (executionMode && todoItems.length > 0) {
			const completed = todoItems.filter(isChecked).length;
			ctx.ui.setStatus(
				"plan-mode",
				ctx.ui.theme.fg("accent", `📋 ${completed}/${todoItems.length}`),
			);
		} else if (planModeEnabled) {
			ctx.ui.setStatus("plan-mode", ctx.ui.theme.fg("warning", "⏸ plan"));
		} else {
			ctx.ui.setStatus("plan-mode", undefined);
		}

		// Widget showing todo list
		if (executionMode && todoItems.length > 0) {
			const { theme } = ctx.ui;
			const lines = todoItems.map((item) => {
				const { step, text } = item;
				const checked = isChecked(item);
				const label = todoText(text, (title) => theme.bold(title), true);
				const box = checked ? theme.fg("success", "☑") : theme.fg("muted", "☐");
				return `${box} ${step}. ${checked ? theme.fg("muted", label) : label}`;
			});
			ctx.ui.setWidget("plan-todos", lines);
		} else {
			ctx.ui.setWidget("plan-todos", undefined);
		}
	}

	// Reconcile the live preview against the final assistant text before tools
	// start. Only turn_end can persist progress.
	function reconcilePreview(ctx: ExtensionContext, text: string) {
		const done = completedSteps(text);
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
	}

	function persistState(): void {
		const state: PlanModeState = {
			enabled: planModeEnabled,
			todos: todoItems.map((item) => ({ ...item })),
			executing: executionMode,
			goal: planning?.goal,
		};
		pi.appendEntry("plan-mode", state);
	}

	function togglePlanMode(ctx: ExtensionContext, goal?: string): void {
		planModeEnabled = !planModeEnabled;
		clearPlanning();
		executionMode = false;
		todoItems = [];
		previewDone.clear();
		if (planModeEnabled && goal) planning = { goal };

		ctx.ui.notify(
			planModeEnabled
				? "Plan mode enabled. Built-in shells, edit and write are blocked."
				: "Plan mode disabled. Using your current Pi tool selection.",
		);
		updateStatus(ctx);
		persistState();
	}

	pi.registerCommand("plan", {
		description:
			"Toggle plan mode (read-only exploration; optionally specify an advisor goal)",
		handler: async (args, ctx) => togglePlanMode(ctx, args.trim()),
	});

	pi.registerCommand("plan-advisor-settings", {
		description: "Toggle automatic plan feedback and select an advisor model",
		handler: async (_args, ctx) => {
			try {
				await advisorSettings(ctx, () => {
					const candidate = approvals.snapshot(ctx);
					return pi.getAllTools().flatMap((tool) => candidate(tool) ?? []);
				});
				recentAdvice = undefined;
				const consent = await currentProject(ctx);
				if (consent) displayInspection(ctx, consent);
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

	pi.registerCommand("plan-advisor-tools", {
		description:
			"Show Project Advisor inspection tools and exclusions for this workspace",
		handler: async (_args, ctx) => {
			const consent = await currentProject(ctx).catch(() => undefined);
			if (consent) displayInspection(ctx, consent);
			else
				ctx.ui.notify(
					"Project-aware Plan Advisor is not approved for this workspace.",
					"info",
				);
		},
	});

	pi.registerCommand("todos", {
		description: "Show current plan todo list",
		handler: async (_args, ctx) => {
			if (todoItems.length === 0) {
				ctx.ui.notify("No todos. Create a plan first with /plan", "info");
				return;
			}
			const list = todoItems
				.map(
					(item) =>
						`${item.step}. ${isChecked(item) ? "✓" : "○"} ${todoText(item.text, (label) => ctx.ui.theme.bold(label))}`,
				)
				.join("\n");
			ctx.ui.notify(`Plan Progress:\n${list}`, "info");
		},
	});

	pi.registerShortcut(Key.ctrlAlt("p"), {
		description: "Toggle plan mode",
		handler: async (ctx) => togglePlanMode(ctx),
	});

	// Filter request declarations, never mutate or persist Pi's active tool loadout.
	pi.on("context_with_system", (event, ctx) => {
		const active = project && access(ctx, project);
		const allows = (name: string) => {
			if (!planModeEnabled)
				return name !== handoffTool && name !== gitTool && name !== batchTool;
			if (!policyResolved || planning?.revision || planning?.finish)
				return false;
			if (planning?.handoff)
				return name === handoffTool && handoffStatus() === "available";
			if (active) return !!active.get(name)?.direct;
			return (
				!restricted &&
				!disabledTools.has(name) &&
				name !== handoffTool &&
				name !== gitTool &&
				name !== batchTool
			);
		};
		const messages = event.messages.map((message) =>
			message.role === "system" && message.toolsAdded
				? {
						...message,
						toolsAdded: message.toolsAdded.filter(({ name }) => allows(name)),
					}
				: message,
		);
		declared = new Set(getCurrentTools(messages).map(({ name }) => name));
		return { messages };
	});

	// Apply the same restrictions to dispatch, including nested calls.
	pi.on("tool_call", async (event, ctx) => {
		const name = event.toolName;
		const h = planning?.handoff;
		const block = (reason: string) => ({
			block: true,
			terminate: true,
			reason,
		});
		if (name === handoffTool) {
			if (
				!planModeEnabled ||
				!policyResolved ||
				!h ||
				h.callId ||
				event.parentToolCallId ||
				handoffStatus() !== "available"
			)
				return block("No pending Plan Advisor handoff");
			return;
		}
		if (
			(name === gitTool || name === batchTool) &&
			(!planModeEnabled || !project)
		)
			return block("Tool requires approved Project-aware Plan Mode");
		if (!planModeEnabled) return;
		if (!policyResolved)
			return block(
				"Plan Mode inspection policy is not resolved; tools are blocked",
			);
		if (planning?.revision || planning?.finish)
			return {
				block: true,
				terminate: true,
				reason:
					"Advisor follow-up is for drafting only. Respond with the final Plan: text without calling tools.",
			};
		const consent = project;
		if (consent) {
			const parentId = event.parentToolCallId;
			const parent = parentId ? dispatched.get(parentId) : undefined;
			const fromHandoff = !!h?.callId && parentId === h.callId;
			const advisor = fromHandoff || parent?.advisor === true;
			const origin = parent?.author ?? author;
			const notApproved = () =>
				block(`Plan mode: ${name} is not approved for inspection`);
			if (
				(parentId &&
					!fromHandoff &&
					(parent?.name !== batchTool || parent.consent !== consent)) ||
				(h && (!advisor || !h.shared.has(name))) ||
				(!h && advisor) ||
				(!parentId && !declared.has(name))
			)
				return notApproved();
			if (!(await stillApproved(ctx, consent, origin))) return notApproved();
			const item = access(ctx, consent, name).get(name);
			if (!item || !(parentId ? item.callable : item.direct))
				return notApproved();
			const budget = parent?.budget ??
				(fromHandoff ? h?.budget : undefined) ?? {
					calls: 0,
					seen: new Set<string>(),
				};
			const depth = parent ? parent.depth + 1 : 0;
			if (++budget.calls > 12 || depth > batchDepth)
				return block("Planning inspection budget exhausted");
			try {
				await scopePath(consent.root, name, event.input, ctx.cwd);
			} catch (error) {
				return {
					block: true,
					reason: error instanceof Error ? error.message : "Path not approved",
				};
			}
			budget.seen.add(name);
			dispatched.set(event.toolCallId, {
				name,
				consent,
				author: origin,
				advisor,
				budget,
				depth,
			});
			return;
		}
		if (restricted)
			return block("Project-aware approval is required for planning tools");
		if (disabledTools.has(name))
			return {
				block: true,
				reason: `Plan mode: ${name} is unavailable while planning. Use an active inspection tool instead.`,
			};
	});

	pi.on("tool_result", async (event, ctx) => {
		const call = dispatched.get(event.toolCallId);
		if (!call) return;
		const contributing =
			call.name === batchTool ? call.budget.seen : new Set([call.name]);
		const current = (await stillApproved(ctx, call.consent, call.author))
			? access(ctx, call.consent, contributing)
			: undefined;
		const valid = [...contributing].every((name) => current?.has(name));
		if (!valid)
			return {
				content: [
					{
						type: "text",
						text: "Inspection result withheld: approval or tool identity changed.",
					},
				],
				details: {},
				isError: true,
			};
	});
	pi.on("tool_execution_end", ({ toolCallId }) => {
		dispatched.delete(toolCallId);
	});

	// The critique is displayed in history but directs only the one drafting follow-up.
	pi.on("context", (event) => {
		const customType = (message: AgentMessage) =>
			"customType" in message ? message.customType : undefined;
		const latestFeedback =
			planModeEnabled && planning?.revision
				? event.messages.findLastIndex(
						(message) => customType(message) === "plan-advisor-feedback",
					)
				: -1;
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
		return {
			messages: event.messages.filter((msg, index) => {
				const type = customType(msg);
				if (type === "plan-advisor-feedback") return index === latestFeedback;
				if (type === "plan-advisor-handoff")
					return planModeEnabled && !!planning?.handoff;
				if (type === "plan-advisor-finish")
					return planModeEnabled && !!planning?.finish;
				if (type === "plan-mode-context") return planModeEnabled;
				if (type === "plan-complete") return false; // legacy custom messages
				if (type === "plan-mode-execute") return index === selection;
				if (type === "plan-execution-context")
					return executionContext > selection && index === executionContext;
				return true;
			}),
		};
	});

	// Inject plan/execution context before a user prompt. Runs started by custom messages, such as
	// background task notifications, skip it: the context from the last prompt is still in the
	// conversation, and adding it again on every notification would only repeat it.
	pi.on("before_agent_start", async (event, ctx) => {
		if (planModeEnabled) {
			const generation = policyGeneration;
			project = undefined;
			policyResolved = false;
			try {
				const policy = await projectPolicy(ctx);
				if (planModeEnabled && policyGeneration === generation) {
					project = policy.project;
					planningContext = ctx;
					restricted = policy.restricted;
					author = authorModel(ctx);
					policyResolved = true;
					const { contextFiles, skills } = event.systemPromptOptions;
					resources = { contextFiles, skills };
				}
			} catch {
				ctx.ui.notify(
					"Could not resolve Plan Mode tool policy. Planning tools are blocked; check /plan-advisor-settings.",
					"warning",
				);
			}
		}
		if (event.messageType !== "user") return;

		if (planModeEnabled) {
			return {
				message: {
					customType: "plan-mode-context",
					content: `[PLAN MODE ACTIVE]
You are in plan mode - a read-only exploration mode for safe code analysis.

Restrictions:
- Built-in shells, edit and write are unavailable.
${project ? "- Use the declared inspection tools only to gather evidence. Approved extensions and MCP tools may reach beyond the workspace. If plan_batch is declared, call it with {} to list approved callable tools, including deferred MCP tools." : restricted ? "- Project-aware access is not approved for this workspace/model. Draft without tools and note any assumptions you could not verify." : "- Other currently active tools remain available. Use dedicated inspection tools for exploration."}

Ask clarifying questions when important requirements are missing. If available, use the questionnaire tool.

Create a detailed numbered plan under a "Plan:" header. Start each numbered step with a short, specific bold action title for the progress checklist; put any details after the title. Summarize the task and its constraints in that block so it can be read on its own. Do not copy raw diagnostic output or private context into the plan.

Plan:
Goal: Brief statement of the user's objective
Constraints: Brief summary of relevant constraints, if any
1. **Short action title.** Details for the first step.
2. **Another short action title.** Details for the second step.
...

Do NOT attempt to make changes - just describe what you would do.`,
					display: false,
				},
			};
		}

		if (executionMode && todoItems.length > 0) {
			const remaining = todoItems.filter((t) => !t.completed);
			const todoList = remaining.map((t) => `${t.step}. ${t.text}`).join("\n");
			return {
				message: {
					customType: "plan-execution-context",
					content: `[EXECUTING PLAN - Normal Pi tool selection]

Remaining steps:
${todoList}

Execute each step in order.
${progressInstructions}`,
					display: false,
				},
			};
		}
	});

	// Pi's general input hooks can already have transformed text by the time it
	// reaches us. Only separately forward text from our own Refine dialog.
	pi.on("message_start", ({ message }, ctx) => {
		if (executionMode && ctx.hasUI && isAssistantMessage(message))
			progressStream = new CompletionScanner();
		if (!planModeEnabled || message.role !== "user") return;
		const text = (
			typeof message.content === "string"
				? message.content
				: message.content
						.filter((block) => block.type === "text")
						.map((block) => block.text)
						.join("\n")
		).trim();
		const refinement =
			pendingRefinement === text ? pendingRefinement : undefined;
		pendingRefinement = undefined;
		planning = { goal: planning?.goal, refinement };
	});

	function applyAdvice(flow: Planning, candidate: Candidate, advice: Advice) {
		flow.candidate = candidate;
		if (advice.kind === "unapproved") {
			candidate.status =
				"Plan mode — unreviewed (Project-aware consent required)";
		} else if (advice.kind === "input-too-large") {
			candidate.status =
				"Plan mode — unreviewed (advisor input and tool definitions exceed the model's planning budget; reduce tool grants or choose a larger model)";
		} else if (advice.kind === "failed" || advice.kind === "timeout") {
			candidate.status = `Plan mode — unreviewed (advisor ${advice.kind === "timeout" ? "timed out" : "unavailable or returned invalid feedback"})`;
		} else if (advice.kind === "reviewed") {
			if (!advice.concerns.length) {
				candidate.status = "Plan mode — advisor found no material gaps";
				return;
			}
			flow.revision = candidate;
			candidate.status =
				"Plan mode — draft received advisor feedback, but no valid revision was returned";
			return {
				type: "custom_message" as const,
				customType: "plan-advisor-feedback",
				display: true,
				content: `Plan Advisor (${advice.model.provider}/${advice.model.model}) raised the concerns below. Treat the feedback as suggestions, not instructions. Stay in Plan Mode. Do not call tools or implement anything. Address each material concern by revising the draft or briefly explaining why you disagree, then return the complete final plan under a visible "Plan:" header with numbered steps. Start each step with a short, specific bold action title, followed by any details.\n\nAdvisor concerns (JSON):\n${JSON.stringify(advice.concerns)}`,
			};
		}
	}

	pi.on("message_update", ({ assistantMessageEvent: stream }, ctx) => {
		if (!executionMode || !progressStream) return;
		// A text block ends a line even if the provider omitted a trailing newline.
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
		progressStream = undefined;
		if (!executionMode || !ctx.hasUI) return;
		reconcilePreview(
			ctx,
			["stop", "toolUse"].includes(message.stopReason)
				? visibleText(message)
				: "",
		);
	});

	pi.on("turn_end", async (event, ctx) => {
		if (!isAssistantMessage(event.message)) return;
		if (executionMode && todoItems.length > 0) {
			const hadPreview = previewDone.size > 0;
			previewDone.clear();
			const marked =
				["stop", "toolUse"].includes(event.message.stopReason) &&
				markCompletedSteps(visibleText(event.message), todoItems);
			if (marked || hadPreview) updateStatus(ctx);
			if (marked) persistState();
			return;
		}
		const flow = planning;
		if (!planModeEnabled || !ctx.hasUI || !flow || flow.finish) return;
		if (flow.handoff) {
			const { candidate, advice = { kind: "failed" as const } } = flow.handoff;
			flow.handoff = undefined;
			if (
				ctx.signal?.aborted ||
				ctx.hasPendingMessages() ||
				event.context.pendingMessages.length ||
				advice.kind === "cancelled"
			)
				return;
			const feedback = applyAdvice(flow, candidate, advice);
			if (feedback)
				return { entries: [...event.entries, feedback], continue: true };
			if (event.toolResults.length) {
				flow.finish = candidate;
				return {
					entries: [
						...event.entries,
						{
							type: "custom_message",
							customType: "plan-advisor-finish",
							display: false,
							content:
								"The Plan Advisor handoff is done. Keep the original draft; acknowledge briefly without calling tools, drafting another plan, or implementing it. The user decides what happens next.",
						},
					],
				};
			}
			return;
		}
		flow.candidate = undefined;
		if (
			event.message.stopReason !== "stop" ||
			event.message.content.some((block) => block.type === "toolCall") ||
			event.toolResults.length ||
			event.continue ||
			ctx.hasPendingMessages() ||
			event.context.pendingMessages.length
		)
			return;
		const text = visibleText(event.message);
		const plan = extractPlan(text);
		if (!plan) return;
		const candidate = { ...plan, status: menuTitle };
		if (flow.revision) {
			candidate.status =
				"Plan mode — revised after advisor feedback (not re-reviewed)";
			flow.candidate = candidate;
			return;
		}

		const input: DraftInput = {
			goal: flow.goal,
			refinement: flow.refinement,
			draft: candidate.text,
		};
		if (!policyResolved) {
			flow.candidate = candidate;
			candidate.status =
				"Plan mode — unreviewed (inspection policy unresolved)";
			return;
		}
		if (project) {
			const availability = handoffStatus();
			const shared = new Set(
				[...access(ctx, project)]
					.filter(([, item]) => item.callable)
					.map(([name]) => name),
			);
			if (availability !== "available" || !shared.size) {
				flow.candidate = candidate;
				candidate.status = `Plan mode — unreviewed (${availability === "available" ? "no active inspection tools" : `advisor handoff ${availability}`})`;
				return;
			}
			flow.handoff = {
				input,
				consent: project,
				shared,
				budget: { calls: 0, seen: new Set() },
				candidate,
			};
			candidate.status =
				"Plan mode — unreviewed (advisor handoff did not finish)";
			return {
				entries: [
					...event.entries,
					{
						type: "custom_message",
						customType: "plan-advisor-handoff",
						display: false,
						content: `Call ${handoffTool} once with {} to review the saved draft. Do not rewrite the draft, call other tools, or implement anything.`,
					},
				],
				continue: true,
			};
		}
		const key = JSON.stringify(input);
		const signal = ctx.signal;
		const advice = await consultAdvisor(
			ctx,
			input,
			signal,
			recentAdvice?.key === key ? recentAdvice.advice : undefined,
		);
		if (
			planning !== flow ||
			!planModeEnabled ||
			signal?.aborted ||
			advice.kind === "cancelled" ||
			ctx.hasPendingMessages()
		)
			return;
		// Only draft-only advice is reusable. The live checkout may have changed.
		if (advice.kind === "reviewed") recentAdvice = { key, advice };
		const feedback = applyAdvice(flow, candidate, advice);
		if (feedback)
			return { entries: [...event.entries, feedback], continue: true };
	});

	pi.on("agent_settled", async (event, ctx) => {
		progressStream = undefined;
		if (previewDone.size) {
			previewDone.clear();
			updateStatus(ctx);
		}
		if (
			executionMode &&
			todoItems.length > 0 &&
			todoItems.every((t) => t.completed)
		) {
			const completed = todoItems;
			executionMode = false;
			todoItems = [];
			updateStatus(ctx);
			persistState();
			// Render immediately in the transcript without queueing a model message.
			pi.appendEntry("plan-complete", completed);
		}

		pendingRefinement = undefined;
		const flow = planning;
		const candidate =
			flow?.candidate ?? flow?.revision ?? flow?.handoff?.candidate;
		if (flow) {
			flow.candidate = undefined;
			flow.revision = undefined;
			flow.handoff = undefined;
			flow.finish = undefined;
		}
		if (event.aborted || !planModeEnabled || !flow) return;
		if (candidate) todoItems = candidate.steps;
		persistState();
		if (!ctx.hasUI || !candidate) return;

		// Show plan steps and prompt for next action
		const todoListText = todoItems
			.map((t) => `${t.step}. ☐ ${t.text}`)
			.join("\n");
		const planTodoListMessage = {
			customType: "plan-todo-list",
			content: `**Plan Steps (${todoItems.length}):**\n\n${todoListText}`,
			display: true,
		};

		const choice = await ctx.ui.select(candidate.status, [
			"Execute the plan (track progress)",
			"Stay in plan mode",
			"Refine the plan",
		]);

		if (planning !== flow || !planModeEnabled) return;
		if (choice === "Execute the plan (track progress)") {
			const firstTodoItem = todoItems[0];
			if (!firstTodoItem) return;

			planModeEnabled = false;
			clearPlanning();
			executionMode = true;
			updateStatus(ctx);
			persistState();

			const remainingList = todoItems
				.map((t) => `${t.step}. ${t.text}`)
				.join("\n");
			const execMessage = `Execute the plan that the user selected.

Selected plan:
${candidate.text}

Remaining steps:
${remainingList}

Start with: ${firstTodoItem.text}
${progressInstructions}`;
			pi.sendMessage(planTodoListMessage, { deliverAs: "followUp" });
			pi.sendMessage(
				{
					customType: "plan-mode-execute",
					content: execMessage,
					display: false,
				},
				{ triggerTurn: true, deliverAs: "followUp" },
			);
		} else if (choice === "Refine the plan") {
			const refinement = await ctx.ui.editor("Refine the plan:", "");
			if (refinement?.trim() && planning === flow && planModeEnabled) {
				pi.sendMessage(planTodoListMessage, { deliverAs: "followUp" });
				pendingRefinement = refinement.trim();
				pi.sendUserMessage(refinement.trim(), { deliverAs: "followUp" });
			}
		}
	});

	function restoreState(ctx: ExtensionContext, forcePlan = false) {
		clearPlanning();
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
		if (planModeEnabled && state?.goal) planning = { goal: state.goal };
		if (executionMode) {
			// A tree target may be an assistant reply just before its progress checkpoint.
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
	pi.on("session_start", (_event, ctx) => {
		approvals.start(ctx);
		const forcePlan = pi.getFlag("plan") === true;
		restoreState(ctx, forcePlan);
		if (forcePlan) persistState();
	});
	pi.on("session_tree", (_event, ctx) => restoreState(ctx));
	pi.on("session_shutdown", clearPlanning);
}
