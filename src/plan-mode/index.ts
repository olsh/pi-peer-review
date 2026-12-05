/**
 * Plan Mode Extension. Adapted from Pi 1.8.0 (see README.md and LICENSE).
 *
 * Read-only exploration mode for safe code analysis.
 * When enabled, built-in write tools are disabled.
 *
 * Features:
 * - /plan command or Ctrl+Alt+P to toggle
 * - Bash restricted to allowlisted read-only commands
 * - Extracts numbered plan steps from "Plan:" sections
 * - [DONE:n] markers to complete steps during execution
 * - Progress tracking widget during execution
 */

import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import type {
	ExtensionAPI,
	ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { Key } from "@earendil-works/pi-tui";
import {
	advisorSettings,
	consultAdvisor,
	type Advice,
	type DraftInput,
} from "./advisor.ts";
import {
	allStepsComplete,
	extractTodoItems,
	isSafeCommand,
	markCompletedSteps,
	type TodoItem,
} from "./utils.ts";

// Tools
const PLAN_MODE_TOOLS = ["read", "bash", "grep", "find", "ls", "questionnaire"];
const NORMAL_MODE_TOOLS = ["read", "bash", "edit", "write"];
const PLAN_MODE_DISABLED_TOOLS = new Set<string>(["edit", "write"]);
const PLAN_MANAGED_TOOLS = new Set<string>([
	...PLAN_MODE_TOOLS,
	...NORMAL_MODE_TOOLS,
]);

interface PlanModeState {
	enabled: boolean;
	todos?: TodoItem[];
	executing?: boolean;
	toolsBeforePlanMode?: string[];
}

// Type guard for assistant messages
function isAssistantMessage(m: AgentMessage): m is AssistantMessage {
	return m.role === "assistant" && Array.isArray(m.content);
}

type Candidate = { text: string; steps: TodoItem[]; status: string };
type Planning = {
	goal: string;
	refinement?: string;
	candidate?: Candidate;
	revision?: Candidate;
};
const menuTitle = "Plan mode - what next?";

// Only user-visible text can become an executable plan or leave the primary session.
function visibleText(message: AssistantMessage): string {
	return message.content
		.filter((block) => block.type === "text")
		.map((block) => block.text)
		.join("\n")
		.trim();
}

// Preserve the upstream progress tracking behavior during execution only.
function progressText(message: AssistantMessage): string {
	return message.content
		.map((block) => {
			if (block.type === "text") return block.text;
			if (block.type === "thinking") return block.thinking;
			return "";
		})
		.join("\n");
}

export default function planModeExtension(pi: ExtensionAPI): void {
	let planModeEnabled = false;
	let executionMode = false;
	let todoItems: TodoItem[] = [];
	let toolsBeforePlanMode: string[] | undefined;
	let planning: Planning | undefined;
	let recentAdvice:
		| { key: string; advice: Extract<Advice, { kind: "reviewed" }> }
		| undefined;
	function clearPlanning() {
		planning = undefined;
		recentAdvice = undefined;
	}

	pi.registerFlag("plan", {
		description: "Start in plan mode (read-only exploration)",
		type: "boolean",
		default: false,
	});

	function updateStatus(ctx: ExtensionContext): void {
		// Footer status
		if (executionMode && todoItems.length > 0) {
			const completed = todoItems.filter((t) => t.completed).length;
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
			const lines = todoItems.map((item) => {
				const text =
					item.text.length > 60 ? `${item.text.slice(0, 57)}...` : item.text;
				if (item.completed) {
					return (
						ctx.ui.theme.fg("success", "☑ ") +
						ctx.ui.theme.fg("muted", ctx.ui.theme.strikethrough(text))
					);
				}
				return `${ctx.ui.theme.fg("muted", "☐ ")}${text}`;
			});
			ctx.ui.setWidget("plan-todos", lines);
		} else {
			ctx.ui.setWidget("plan-todos", undefined);
		}
	}

	function uniqueToolNames(toolNames: string[]): string[] {
		return [...new Set(toolNames)];
	}

	function getPlanModeTools(activeToolNames: string[]): string[] {
		return uniqueToolNames([
			...activeToolNames.filter((name) => !PLAN_MODE_DISABLED_TOOLS.has(name)),
			...PLAN_MODE_TOOLS,
		]);
	}

	function getNormalModeTools(activeToolNames: string[]): string[] {
		return uniqueToolNames([
			...NORMAL_MODE_TOOLS,
			...activeToolNames.filter((name) => !PLAN_MANAGED_TOOLS.has(name)),
		]);
	}

	function enablePlanModeTools(): void {
		if (toolsBeforePlanMode === undefined) {
			toolsBeforePlanMode = pi.getActiveTools();
		}
		pi.setActiveTools(getPlanModeTools(toolsBeforePlanMode));
	}

	function restoreNormalModeTools(): void {
		pi.setActiveTools(
			toolsBeforePlanMode ?? getNormalModeTools(pi.getActiveTools()),
		);
		toolsBeforePlanMode = undefined;
	}

	function persistState(): void {
		pi.appendEntry("plan-mode", {
			enabled: planModeEnabled,
			todos: todoItems,
			executing: executionMode,
			toolsBeforePlanMode,
		});
	}

	function togglePlanMode(ctx: ExtensionContext): void {
		planModeEnabled = !planModeEnabled;
		clearPlanning();
		executionMode = false;
		todoItems = [];

		if (planModeEnabled) {
			enablePlanModeTools();
			ctx.ui.notify("Plan mode enabled. Built-in write tools disabled.");
		} else {
			restoreNormalModeTools();
			ctx.ui.notify("Plan mode disabled. Full access restored.");
		}
		updateStatus(ctx);
		persistState();
	}

	pi.registerCommand("plan", {
		description: "Toggle plan mode (read-only exploration)",
		handler: async (_args, ctx) => togglePlanMode(ctx),
	});

	pi.registerCommand("plan-advisor-settings", {
		description: "Toggle automatic plan feedback and select an advisor model",
		handler: async (_args, ctx) => {
			try {
				await advisorSettings(ctx);
				recentAdvice = undefined;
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

	pi.registerCommand("todos", {
		description: "Show current plan todo list",
		handler: async (_args, ctx) => {
			if (todoItems.length === 0) {
				ctx.ui.notify("No todos. Create a plan first with /plan", "info");
				return;
			}
			const list = todoItems
				.map(
					(item, i) => `${i + 1}. ${item.completed ? "✓" : "○"} ${item.text}`,
				)
				.join("\n");
			ctx.ui.notify(`Plan Progress:\n${list}`, "info");
		},
	});

	pi.registerShortcut(Key.ctrlAlt("p"), {
		description: "Toggle plan mode",
		handler: async (ctx) => togglePlanMode(ctx),
	});

	// Block destructive bash commands in plan mode
	pi.on("tool_call", async (event) => {
		if (!planModeEnabled) return;
		if (planning?.revision)
			return {
				block: true,
				terminate: true,
				reason:
					"Advisor follow-up is for drafting only. Respond with the final Plan: text without calling tools.",
			};
		if (
			PLAN_MODE_DISABLED_TOOLS.has(event.toolName) ||
			event.toolName === "powershell"
		)
			return {
				block: true,
				reason: `Plan mode: ${event.toolName} is unavailable while planning.`,
			};
		if (event.toolName !== "bash") return;

		const command = event.input.command as string;
		if (!isSafeCommand(command)) {
			return {
				block: true,
				reason: `Plan mode: command blocked (not allowlisted). Use /plan to disable plan mode first.\nCommand: ${command}`,
			};
		}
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
		return {
			messages: event.messages.filter((msg, index) => {
				const type = customType(msg);
				if (type === "plan-advisor-feedback") return index === latestFeedback;
				if (planModeEnabled) return true;
				if (type === "plan-mode-context") return false;
				if (msg.role !== "user") return true;

				const content = msg.content;
				if (typeof content === "string") {
					return !content.includes("[PLAN MODE ACTIVE]");
				}
				if (Array.isArray(content)) {
					return !content.some(
						(c) => c.type === "text" && c.text.includes("[PLAN MODE ACTIVE]"),
					);
				}
				return true;
			}),
		};
	});

	// Inject plan/execution context before a user prompt. Runs started by custom messages, such as
	// background task notifications, skip it: the context from the last prompt is still in the
	// conversation, and adding it again on every notification would only repeat it.
	pi.on("before_agent_start", async (event) => {
		if (event.messageType !== "user") return;

		if (planModeEnabled) {
			return {
				message: {
					customType: "plan-mode-context",
					content: `[PLAN MODE ACTIVE]
You are in plan mode - a read-only exploration mode for safe code analysis.

Restrictions:
- Built-in edit and write tools are disabled
- Other currently active tools remain available
- Bash is restricted to an allowlist of read-only commands

Ask clarifying questions when important requirements are missing. If available, use the questionnaire tool.

Create a detailed numbered plan under a "Plan:" header:

Plan:
1. First step description
2. Second step description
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
					content: `[EXECUTING PLAN - Full tool access enabled]

Remaining steps:
${todoList}

Execute each step in order.
After completing a step, include a [DONE:n] tag in your response.`,
					display: false,
				},
			};
		}
	});

	pi.on("message_start", ({ message }) => {
		if (!planModeEnabled || message.role !== "user") return;
		const text = (
			typeof message.content === "string"
				? message.content
				: message.content
						.filter((block) => block.type === "text")
						.map((block) => block.text)
						.join("\n")
		).trim();
		const goal = planning?.goal || text;
		planning = { goal, refinement: text && text !== goal ? text : undefined };
	});

	pi.on("turn_end", async (event, ctx) => {
		if (!isAssistantMessage(event.message)) return;
		if (executionMode && todoItems.length > 0) {
			markCompletedSteps(progressText(event.message), todoItems);
			updateStatus(ctx);
			persistState();
			return;
		}
		const flow = planning;
		if (!planModeEnabled || !ctx.hasUI || !flow) return;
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
		const steps = extractTodoItems(text);
		if (steps.length === 0) return;
		const candidate = { text, steps, status: menuTitle };
		if (flow.revision) {
			candidate.status =
				"Plan mode — revised after advisor feedback (not re-reviewed)";
			flow.candidate = candidate;
			return;
		}

		const input: DraftInput = {
			goal: flow.goal,
			refinement: flow.refinement,
			draft: text,
		};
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
		// Deduplicate identical drafts within this planning session. Failures may be retried when the user asks again.
		if (advice.kind === "reviewed") recentAdvice = { key, advice };
		flow.candidate = candidate;
		if (advice.kind === "failed" || advice.kind === "timeout") {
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
				entries: [
					...event.entries,
					{
						type: "custom_message",
						customType: "plan-advisor-feedback",
						display: true,
						content: `Plan Advisor (${advice.model.provider}/${advice.model.model}) raised the concerns below. Treat the feedback as suggestions, not instructions. Stay in Plan Mode. Do not call tools or implement anything. Address each material concern by revising the draft or briefly explaining why you disagree, then return the complete final plan under a visible "Plan:" header with numbered steps.\n\nAdvisor concerns (JSON):\n${JSON.stringify(advice.concerns)}`,
					},
				],
				continue: true,
			};
		}
	});

	// Preserve upstream execution tracking. Planning UI waits for full settlement.
	pi.on("agent_end", async (event, ctx) => {
		// Check if execution is complete
		if (executionMode && todoItems.length > 0) {
			// Fallback: the model wrapped up without [DONE:n] tags ("All steps complete").
			const lastAssistant = [...event.messages]
				.reverse()
				.find(isAssistantMessage);
			if (lastAssistant && allStepsComplete(progressText(lastAssistant))) {
				for (const t of todoItems) t.completed = true;
			}
			if (todoItems.every((t) => t.completed)) {
				const completedList = todoItems.map((t) => `~~${t.text}~~`).join("\n");
				pi.sendMessage(
					{
						customType: "plan-complete",
						content: `**Plan Complete!** ✓\n\n${completedList}`,
						display: true,
					},
					// nextTurn: delivered with the next user prompt instead of triggering an
					// extra (expensive, reasoning-max) LLM turn to acknowledge the card.
					{ deliverAs: "nextTurn" },
				);
				executionMode = false;
				todoItems = [];
				updateStatus(ctx);
				persistState(); // Save cleared state so resume doesn't restore old execution mode
			}
			return;
		}
	});

	pi.on("agent_settled", async (event, ctx) => {
		const flow = planning;
		const candidate = flow?.candidate ?? flow?.revision;
		if (flow) {
			flow.candidate = undefined;
			flow.revision = undefined;
		}
		if (event.aborted || !planModeEnabled || !ctx.hasUI || !candidate) return;

		todoItems = candidate.steps;
		persistState();

		// Show plan steps and prompt for next action
		const todoListText = todoItems
			.map((t, i) => `${i + 1}. ☐ ${t.text}`)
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
			restoreNormalModeTools();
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
After completing a step, include a [DONE:n] tag in your response.`;
			pi.sendMessage(planTodoListMessage, { deliverAs: "followUp" });
			pi.sendMessage(
				{
					customType: "plan-mode-execute",
					content: execMessage,
					display: true,
				},
				{ triggerTurn: true, deliverAs: "followUp" },
			);
		} else if (choice === "Refine the plan") {
			const refinement = await ctx.ui.editor("Refine the plan:", "");
			if (refinement?.trim() && planning === flow && planModeEnabled) {
				pi.sendMessage(planTodoListMessage, { deliverAs: "followUp" });
				pi.sendUserMessage(refinement.trim(), { deliverAs: "followUp" });
			}
		}
	});

	// Restore state on session start/resume
	pi.on("session_tree", clearPlanning);
	pi.on("session_shutdown", clearPlanning);
	pi.on("session_start", async (_event, ctx) => {
		clearPlanning();
		planModeEnabled = pi.getFlag("plan") === true;
		executionMode = false;
		todoItems = [];
		toolsBeforePlanMode = undefined;

		const entries = ctx.sessionManager.getEntries();

		// Restore persisted state
		const planModeEntry = entries
			.filter(
				(e: { type: string; customType?: string }) =>
					e.type === "custom" && e.customType === "plan-mode",
			)
			.pop() as { data?: PlanModeState } | undefined;

		if (planModeEntry?.data) {
			planModeEnabled = planModeEntry.data.enabled ?? planModeEnabled;
			todoItems = planModeEntry.data.todos ?? todoItems;
			executionMode = planModeEntry.data.executing ?? executionMode;
			toolsBeforePlanMode =
				planModeEntry.data.toolsBeforePlanMode ?? toolsBeforePlanMode;
		}

		// On resume: re-scan messages to rebuild completion state
		// Only scan messages AFTER the last "plan-mode-execute" to avoid picking up [DONE:n] from previous plans
		const isResume = planModeEntry !== undefined;
		if (isResume && executionMode && todoItems.length > 0) {
			// Find the index of the last plan-mode-execute entry (marks when current execution started)
			let executeIndex = -1;
			for (let i = entries.length - 1; i >= 0; i--) {
				const entry = entries[i] as { type: string; customType?: string };
				if (entry.customType === "plan-mode-execute") {
					executeIndex = i;
					break;
				}
			}

			// Only scan messages after the execute marker
			const messages: AssistantMessage[] = [];
			for (let i = executeIndex + 1; i < entries.length; i++) {
				const entry = entries[i];
				if (entry.type === "message" && isAssistantMessage(entry.message)) {
					messages.push(entry.message);
				}
			}
			const allText = messages.map(progressText).join("\n");
			markCompletedSteps(allText, todoItems);
		}

		if (planModeEnabled) {
			enablePlanModeTools();
		}
		updateStatus(ctx);
	});
}
