import assert from "node:assert/strict";
import { test } from "node:test";
import {
	initTheme,
	type ExtensionUIContext,
} from "@earendil-works/pi-coding-agent";
import { Markdown } from "@earendil-works/pi-tui";
import {
	cleanPlanMessage,
	finalPlanType,
	planMessage,
	renderPlan,
} from "../src/plan-mode/plan-display.ts";

const clean = "## Plan\n\n1. **Pilot the rollout.**\n   Verify the canary.";
const lines = [
	{ kind: "keep", line: "## Plan" },
	{ kind: "keep", line: "" },
	{ kind: "remove", line: "1. Roll out all at once." },
	{ kind: "add", line: "1. **Pilot the rollout.**" },
	{ kind: "add", line: "   Verify the canary." },
];

await test("a new plan message stores only final Markdown", () => {
	assert.deepEqual(planMessage(clean), {
		customType: finalPlanType,
		display: true,
		content: clean,
	});
});

await test("new and legacy plan messages render only their final Markdown", () => {
	initTheme("dark", false);
	for (const [content, details] of [
		[clean, undefined],
		["Plan:\n− Roll out all at once.", lines],
		["Plan:\n− Roll out all at once.", { changes: lines, clean }],
		[
			"Plan:\n1. ⟦−Roll out all at once.⟧⟦+Pilot the rollout.⟧",
			{ version: 2, clean },
		],
	] as const) {
		assert.equal(cleanPlanMessage(content, details), clean);
		const rendered = renderPlan(
			{ ...planMessage(content), details, role: "custom", timestamp: 1 },
			{ outputPad: 1, expanded: false, keyText: () => "", keyHint: () => "" },
			{} as ExtensionUIContext["theme"],
		);
		assert.ok(rendered instanceof Markdown);
		const text = rendered.render(80).join("\n");
		assert.match(text, /Pilot the rollout\./);
		assert.match(text, /Verify the canary\./);
		assert.doesNotMatch(text, /all at once|⟦|\*\*Pilot/);
	}
});
