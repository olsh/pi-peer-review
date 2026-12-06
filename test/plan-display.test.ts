import assert from "node:assert/strict";
import { test } from "node:test";
import type { ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import {
	cleanPlanMessage,
	finalPlanType,
	isDisplayablePlan,
	planMessage,
	renderPlan,
} from "../src/plan-mode/plan-display.ts";
import { extractPlan } from "../src/plan-mode/utils.ts";

function assertDiff(before: string, after: string) {
	assert.equal(extractPlan(before)?.text, before);
	assert.equal(extractPlan(after)?.text, after);
	const message = planMessage(after, before);
	const { blocks } = message.details;
	assert.ok(blocks);
	assert.equal(message.details.version, 2);
	assert.equal(cleanPlanMessage(message.content, message.details), after);
	// Verify both projections so the display cannot silently drop Markdown.
	const project = (omit: "add" | "remove") =>
		blocks
			.flatMap((block) => {
				if (block.kind !== "inline")
					return block.kind === omit ? [] : [block.text];
				return [
					block.spans
						.filter(({ kind }) => kind !== omit)
						.map(({ text }) => text)
						.join(""),
				];
			})
			.join("\n");
	assert.equal(project("add"), before);
	assert.equal(project("remove"), after);
	return { blocks, content: message.content };
}

const crestBefore = `Plan:

1. **Make the digest lead with the blocker.** Update the crest failure path in
   \`src/Skull.Maintainer/Application/TeamIconHandler.cs\` so the operator sees “HTTP 403 Forbidden from img.fhr.ru. No crest
   staged; no PR opened.” Keep the full URL and model recommendation in diagnostics, not ahead of the failure reason. Verify
   the blocker survives both the 300-character storage limit and digest shortening.
2. **Find out why FHR returned 403.** Reproduce the exact WebP GET with \`stage_crest.py --dry-run\` from the Maintainer
   environment. Compare it with the image request made by the public FHR team page on the same machine. Check whether the
   page still references that URL and compare redirects, request headers, and response metadata. The 403 is confirmed; its
   cause is not yet verified.
3. **Use a verified public source.** If the team page now serves a different public image URL, use that. If the
   comparison reveals a reproducible request mismatch, make the narrowest fix while preserving HTTPS, public-address pinning,
   redirect checks, and size limits. If FHR still denies access, look for another official crest source and check it against
   the league poster’s raven-and-puck crest rather than retrying a persistent 403.
4. **Test and submit the fix.** Add a regression test with the long «Вышка» recommendation and a simulated 403; assert
   that the digest retains the blocker and no PR is attempted. Test any download change offline, run the repository’s offline
   suite, and submit the fix through a PR. Leave the live emoji pack untouched.`;

const crestAfter = `Plan:

1. **Put the staging failure first.** Update \`src/Skull.Maintainer/Application/TeamIconHandler.cs\` so the digest shows
   the actual blocker before any recommendation: “HTTP 403 Forbidden from img.fhr.ru. This crest was not staged.” Use the
   status and host from the failure, not hard-coded FHR text. Keep the full diagnostic in logs, give non-HTTP refusals a
   useful reason, and preserve the separate retry path for temporary failures.
2. **Isolate the 403.** Reproduce the exact WebP GET with \`stage_crest.py --dry-run\` from the Maintainer environment.
   Check whether the public FHR team page still references that URL and compare its image request, redirects, and response
   metadata from the same machine. The 403 is confirmed; its cause is not.
3. **Verify a usable crest source.** Fix the downloader only if the comparison identifies a reproducible mismatch in how
   it fetches a public asset. Preserve HTTPS, public-address pinning, redirect validation, and size limits. If FHR still
   refuses access, look for another official source. For either URL, require a successful staging dry run from the Maintainer
   environment and visually compare the source with the league poster’s raven-and-puck crest before calling it resolved.
4. **Test and submit the fix.** Verify that a simulated 403 paired with the long «Вышка» recommendation survives both
   the 300-character storage limit and digest shortening. Cover a non-HTTP refusal, a temporary retry, an all-refused batch
   that opens no PR, and a mixed batch whose PR contains only successful crests. Test any downloader change offline, run the
   repository’s offline suite, and submit the code and documentation through a PR. Leave the live emoji pack untouched.`;

await test("the crest-plan revision keeps shared phrases and Cyrillic instead of replacing every step", () => {
	const { blocks, content } = assertDiff(crestBefore, crestAfter);
	assert.deepEqual(
		blocks.map(({ kind }) => kind),
		["keep", "inline", "inline", "inline", "inline"],
	);
	for (const shared of [
		"HTTP 403 Forbidden from img.fhr.ru.",
		"stage_crest.py --dry-run",
		"«Вышка»",
		"Leave the live emoji pack untouched.",
	]) {
		assert.equal(content.split(shared).length, 2, shared);
	}
	assert.match(content, /⟦−/);
	assert.match(content, /⟦\+/);
});

await test("edits confined to plan metadata or heading stay inline", () => {
	const before =
		"Plan:\nGoal: Refresh the crest\nConstraints: Work offline\n\n1. **Verify.** Run the suite.";
	assert.equal(
		assertDiff(before, before.replace("offline", "locally")).content,
		before.replace("offline", "⟦−offline⟧⟦+locally⟧"),
	);
	assert.equal(assertDiff(before, `## ${before}`).content, `⟦+## ⟧${before}`);
});

await test("continuation and nested fenced-command edits are visible even when the checklist is unchanged", () => {
	const before = [
		"Plan:",
		"1. **Verify.** Test the crest",
		"   with staging only.",
		"",
		"   - Keep the replay offline.",
		"     ```sh",
		"     python stage_crest.py --dry-run old.webp",
		"     2. Not a step",
		"     ```",
		"2. **Review.** Check pixels.",
	].join("\n");
	const after = before.replace("old.webp", "новый.webp");
	assert.deepEqual(extractPlan(before)?.steps, extractPlan(after)?.steps);
	assert.equal(
		assertDiff(before, after).content,
		before.replace("old.webp", "⟦−old⟧⟦+новый⟧.webp"),
	);
	assert.equal(
		assertDiff(before, before.replace("staging", "fixtures")).content,
		before.replace("staging", "⟦−staging⟧⟦+fixtures⟧"),
	);
});

await test("insertions and deletions do not cause renumbered steps to pair with unrelated neighbors", () => {
	const before =
		"Plan:\n1. **Seed fixtures.**\n2. **Discard snapshots.**\n   - Obsolete image\n3. **Compare crests.**";
	const after =
		"Plan:\n1. **Record metadata.**\n2. **Seed fixtures.**\n3. **Compare crests.**";
	assert.equal(
		assertDiff(before, after).content,
		"Plan:\n+ 1. **Record metadata.**\n⟦−1⟧⟦+2⟧. **Seed fixtures.**\n− 2. **Discard snapshots.**\n−    - Obsolete image\n3. **Compare crests.**",
	);
});

await test("punctuation-only edits to short steps stay inline", () => {
	assert.equal(
		assertDiff("Plan:\n1. **Run CI.**", "Plan:\n1. **Run CI!**").content,
		"Plan:\n1. **Run CI⟦−.⟧⟦+!⟧**",
	);
});

await test("a heavily rewritten item and an over-budget near-limit item fall back to blocks", () => {
	const compare = (before: string, after: string) => {
		assert.ok(isDisplayablePlan(before) && isDisplayablePlan(after));
		assert.deepEqual(
			assertDiff(before, after).blocks.map(({ kind }) => kind),
			["keep", "remove", "add", "keep"],
		);
	};
	const plan = (body: string) =>
		`Plan:\n1. **Decide.** ${body}\n2. **Verify output.**`;
	compare(
		plan(
			"Audit historic authentication records before refreshing entitlements.",
		),
		plan(
			"Choose several official club icons then download public crest assets.",
		),
	);
	const long = "payload ".repeat(3_700);
	compare(plan(`${long}old`), plan(`${long}new`));
	// Below the character cap, but the token table alone exceeds the per-block budget.
	const manyTokens = "payload ".repeat(200);
	compare(plan(`${manyTokens}old`), plan(`${manyTokens}new`));
});

const fakeTheme = {
	style: (
		text: string,
		options: { fg: string; strikethrough?: boolean; bold?: boolean },
	) =>
		`<${options.fg}:${options.strikethrough ? "strike" : options.bold ? "bold" : "none"}>${text}</>`,
} as ExtensionUIContext["theme"];
const render = (
	content: string,
	details: Parameters<typeof renderPlan>[0]["details"],
) =>
	renderPlan(
		{
			customType: finalPlanType,
			display: true,
			content,
			details,
			role: "custom",
			timestamp: 1,
		},
		{ outputPad: 1, expanded: false, keyText: () => "", keyHint: () => "" },
		fakeTheme,
	)
		?.render(120)
		.map((line) => line.trimEnd())
		.join("\n");

await test("the terminal styles only changed spans and renders both saved legacy line formats", () => {
	const before = "Plan:\n1. **Compare crests.** Use the old logo.";
	const after = before.replace("old", "new");
	const message = planMessage(after, before);
	assert.equal(
		render(message.content, message.details),
		" Plan:\n 1. **Compare crests.** Use the <error:strike>old</><success:bold>new</> logo.",
	);
	const legacy = [
		{ kind: "keep", line: "Plan:" },
		{ kind: "remove", line: "1. Old step" },
		{ kind: "add", line: "1. New step" },
	] as const;
	const lines = [...legacy];
	const content = "Plan:\n− 1. Old step\n+ 1. New step";
	const authoritative = "## Plan:\n1. New step";
	for (const [details, clean] of [
		[lines, "Plan:\n1. New step"],
		[{ changes: lines, clean: authoritative }, authoritative],
	] as const) {
		assert.equal(
			render(content, details),
			" Plan:\n <error:strike>− 1. Old step</>\n <success:bold>+ 1. New step</>",
		);
		assert.equal(cleanPlanMessage(content, details), clean);
	}
});
