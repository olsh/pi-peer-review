import type { Tool } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { decisionParameters } from "./advisor-revision.ts";
import { normalizePlanningText } from "./private-planner.ts";
import type { Plan } from "./utils.ts";

export const submitPlan = "plan_submit";

const line = (description: string) =>
	Type.String({ minLength: 1, description });
const stepFields = {
	title: line(
		"A short, single-line action title without numbering or bold delimiters.",
	),
	detail: Type.Optional(
		line("Single-line explanation or verification detail."),
	),
};
const fields = {
	goal: Type.Optional(line("A short, single-line goal, if useful.")),
	constraints: Type.Optional(
		line("Short, single-line constraints, if useful."),
	),
	steps: Type.Array(Type.Object(stepFields, { additionalProperties: false }), {
		minItems: 1,
		description: "The complete plan in execution order.",
	}),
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

function markdownTitle(title: string) {
	// Choose a wrapper that won't collide with the title. Never escape its
	// contents: escapes inside inline code would change literal paths/globs.
	if (!title.endsWith("\\")) {
		for (const marker of ["*", "_"]) {
			const bold = marker.repeat(2);
			if (
				!title.startsWith(marker) &&
				!title.endsWith(marker) &&
				!title.includes(bold)
			)
				return `${bold}${title}${bold}`;
		}
	}
	// Keep arbitrary title Markdown inline when no wrapper is safe.
	return `**Step:** ${title}`;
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
		if (!object(item, Object.keys(stepFields)))
			return { error: "A plan step has unexpected fields." };
		const title = singleLine(item.title);
		const detail = singleLine(item.detail);
		if (!title || (item.detail !== undefined && !detail))
			return {
				error:
					"Each step needs a nonempty single-line title and, if supplied, detail.",
			};
		const step = steps.length + 1;
		const text = `${markdownTitle(title)}${detail ? ` ${detail}` : ""}`;
		steps.push({ step, title, text, completed: false });
		lines.push(`${step}. ${text}`);
	}
	return {
		plan: { text: lines.join("\n"), steps },
		decisions: withDecisions ? args.decisions : undefined,
	};
}
