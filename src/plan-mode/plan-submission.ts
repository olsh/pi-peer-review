import type { Tool } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { decisionParameters } from "./advisor-revision.ts";
import { normalizePlanningText } from "./private-planner.ts";
import type { Plan } from "./utils.ts";

export const submitPlan = "plan_submit";

const line = (description: string) =>
	Type.String({ minLength: 1, description });
const fields = {
	goal: Type.Optional(line("A short, single-line goal, if useful.")),
	constraints: Type.Optional(
		line("Short, single-line constraints, if useful."),
	),
	steps: Type.Array(
		Type.Object(
			{
				title: line(
					"A short, single-line action title without numbering or bold delimiters.",
				),
				detail: Type.Optional(
					line("Single-line explanation or verification detail."),
				),
			},
			{ additionalProperties: false },
		),
		{ minItems: 1, description: "The complete plan in execution order." },
	),
};

// Offered only to the private planner. There is no registered Pi tool to execute.
export function planSubmissionTool(withDecisions: boolean): Tool {
	return {
		name: submitPlan,
		description:
			"Submit the complete plan for display. This does not execute it.",
		parameters: Type.Object(
			withDecisions
				? { ...fields, decisions: Type.Optional(decisionParameters) }
				: fields,
			{ additionalProperties: false },
		),
	};
}

function object(
	value: unknown,
	keys: readonly string[],
): value is Record<string, unknown> {
	return (
		value !== null &&
		typeof value === "object" &&
		!Array.isArray(value) &&
		Object.keys(value).every((key) => keys.includes(key))
	);
}

function singleLine(value: unknown): string | undefined {
	if (typeof value !== "string" || /[\r\n\u2028\u2029]/u.test(value)) return;
	try {
		return normalizePlanningText(value) || undefined;
	} catch {
		return;
	}
}

/** Validate the plan independently of provider schema enforcement or recap validity. */
export function parsePlanSubmission(
	args: unknown,
	withDecisions: boolean,
): { plan: Plan; decisions: unknown } | { error: string } {
	if (
		!object(
			args,
			withDecisions
				? [...Object.keys(fields), "decisions"]
				: Object.keys(fields),
		)
	)
		return { error: "Unexpected fields in the plan submission." };
	if (!Array.isArray(args.steps) || !args.steps.length)
		return { error: "The plan submission must include at least one step." };
	const goal = singleLine(args.goal);
	const constraints = singleLine(args.constraints);
	if (
		(args.goal !== undefined && !goal) ||
		(args.constraints !== undefined && !constraints)
	)
		return {
			error:
				"Goal and constraints must be nonempty single lines when supplied.",
		};
	const lines = ["Plan:"];
	if (goal) lines.push(`Goal: ${goal}`);
	if (constraints) lines.push(`Constraints: ${constraints}`);
	const steps: Plan["steps"] = [];
	for (const item of args.steps as unknown[]) {
		if (!object(item, ["title", "detail"]))
			return { error: "A plan step has unexpected fields." };
		const title = singleLine(item.title);
		const detail = singleLine(item.detail);
		if (!title || (item.detail !== undefined && !detail))
			return {
				error:
					"Each step needs a nonempty single-line title and, if supplied, detail.",
			};
		const step = steps.length + 1;
		// Escape embedded bold delimiters so only the renderer owns the title boundary.
		const label = title.replaceAll("**", "\\*\\*");
		const text = `**${label}**${detail ? ` ${detail}` : ""}`;
		steps.push({ step, text, completed: false });
		lines.push(`${step}. ${text}`);
	}
	return {
		plan: { text: lines.join("\n"), steps },
		decisions: withDecisions ? args.decisions : undefined,
	};
}
