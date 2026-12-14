import { Type } from "typebox";
import { Check, Clean } from "typebox/value";
import { normalizePlanningText } from "./private-planner.ts";

// Only the installed pi-ask tool's documented public form fields can enter the session.
const text = Type.String();
const optionalText = Type.Optional(text);
const option = Type.Object(
	{
		value: text,
		label: text,
		description: optionalText,
		preview: optionalText,
		recommended: Type.Optional(Type.Boolean()),
	},
	{ additionalProperties: false },
);
const question = Type.Object(
	{
		id: text,
		label: optionalText,
		prompt: text,
		type: Type.Optional(
			Type.Union([
				Type.Literal("single"),
				Type.Literal("multi"),
				Type.Literal("preview"),
			]),
		),
		required: Type.Optional(Type.Boolean()),
		options: Type.Array(option, { minItems: 1 }),
	},
	{ additionalProperties: false },
);
const form = Type.Object(
	{
		title: optionalText,
		questions: Type.Array(question, { minItems: 1 }),
	},
	{ additionalProperties: false },
);

export function publicClarification(
	args: Record<string, unknown>,
	limit: number,
) {
	if (!Array.isArray(args.questions) || args.questions.length > limit) return;
	const data = Clean(form, structuredClone(args));
	if (!Check(form, data)) return;
	try {
		if (data.title !== undefined) normalizePlanningText(data.title);
		const ids = new Set<string>();
		for (const q of data.questions) {
			const id = normalizePlanningText(q.id);
			if (!id || ids.has(id) || !normalizePlanningText(q.prompt)) return;
			ids.add(id);
			if (q.label !== undefined) normalizePlanningText(q.label);
			const values = new Set<string>();
			for (const choice of q.options) {
				const value = normalizePlanningText(choice.value);
				if (!value || values.has(value) || !normalizePlanningText(choice.label))
					return;
				values.add(value);
				if (choice.description !== undefined)
					normalizePlanningText(choice.description);
				const preview =
					choice.preview === undefined
						? ""
						: normalizePlanningText(choice.preview);
				if (q.type === "preview" && !preview) return;
			}
		}
		return data;
	} catch {
		return undefined;
	}
}

export function clarificationResult(details: unknown) {
	if (
		!details ||
		typeof details !== "object" ||
		!("cancelled" in details) ||
		typeof details.cancelled !== "boolean" ||
		("error" in details && details.error)
	)
		return "invalid";
	return details.cancelled ? "cancelled" : "answered";
}
