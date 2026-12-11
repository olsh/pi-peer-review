import assert from "node:assert/strict";
import { test } from "node:test";
import { stripVTControlCharacters } from "node:util";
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

const clean =
	"## Plan\n\n1. **Pilot the rollout.**\n   Check the logs.\n3. Verify the canary.";
const lines = [
	{ kind: "keep", line: "## Plan" },
	{ kind: "keep", line: "" },
	{ kind: "remove", line: "1. Roll out all at once." },
	{ kind: "add", line: "1. **Pilot the rollout.**" },
	{ kind: "add", line: "   Check the logs." },
	{ kind: "keep", line: "3. Verify the canary." },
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
		const text = stripVTControlCharacters(rendered.render(80).join("\n"));
		assert.match(text, /^ +1\. Pilot the rollout\./m);
		assert.match(text, /Check the logs\./);
		assert.match(text, /^ +3\. Verify the canary\./m);
		assert.doesNotMatch(text, /all at once|⟦|\*\*Pilot/);
	}
});
