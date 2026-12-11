import {
	getMarkdownTheme,
	type MessageRenderer,
} from "@earendil-works/pi-coding-agent";
import { Markdown } from "@earendil-works/pi-tui";
import type { AdvisorDecision } from "./advisor-revision.ts";

export const finalPlanType = "plan-final";

export function formatAdvisorRecap(
	decisions: readonly (AdvisorDecision | undefined)[],
) {
	if (!decisions.length) return "Plan Advisor: No material gaps found.";
	return [
		"Plan Advisor:",
		...decisions.map((decision, index) => {
			const label = `Suggestion ${index + 1}`;
			if (!decision) return `${label}: Not reported`;
			const outcome =
				decision.outcome === "accepted" ? "Accepted" : "Discarded";
			return `${label}: ${outcome} — ${decision.suggestion} — ${decision.reason}`;
		}),
	].join("\n");
}

export function planMessage(text: string) {
	return {
		customType: finalPlanType,
		display: true,
		content: text,
	};
}

type LegacyLine = { kind: "keep" | "add" | "remove"; line: string };

export function cleanPlanMessage(
	content: unknown,
	details: unknown,
): string | undefined {
	// Older sessions stored a diff as content and the clean plan in details.
	if (
		details &&
		typeof details === "object" &&
		"clean" in details &&
		typeof details.clean === "string"
	)
		return details.clean;
	if (details && typeof details === "object" && "version" in details) return;
	if (Array.isArray(details)) {
		const changes = details as LegacyLine[];
		return changes
			.filter(({ kind }) => kind !== "remove")
			.map(({ line }) => line)
			.join("\n");
	}
	return typeof content === "string" ? content : undefined;
}

export const renderPlan: MessageRenderer = (message, { outputPad }) =>
	new Markdown(
		cleanPlanMessage(message.content, message.details) ?? "",
		outputPad,
		0,
		getMarkdownTheme(),
		undefined,
		{ preserveOrderedListMarkers: true },
	);
