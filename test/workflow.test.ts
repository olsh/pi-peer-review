import test from "node:test";
import assert from "node:assert/strict";
import { ReviewerOutputLimit, Workflow } from "../src/workflow.ts";
import {
	author,
	findings,
	message,
	replies,
	type Author,
	type Reviewer,
} from "../src/protocol.ts";
import type { Scope } from "../src/git.ts";
import { defaults } from "../src/config.ts";
import { Transcript } from "../src/transcript.ts";

const codex = (priority: number) => ({
	title: `[P${priority}] Fix the return value`,
	body: "A caller receives a wrong value",
	priority,
	confidence_score: 0.97,
	code_location: {
		absolute_file_path: "/repo/sample",
		line_range: { start: 1, end: 1 },
	},
});
const verdict = (...ps: number[]) => ({
	findings: ps.map(codex),
	overall_correctness: ps.length ? "patch is incorrect" : "patch is correct",
	overall_confidence_score: 0.95,
	overall_explanation: "Inspected the patch.",
});
const assessment = (id: string, decision: Author["decision"] = "accept") => ({
	id,
	decision,
	evidence: {
		checked: "Read the caller and its contract.",
		establishes: "The documented contract applies to this caller.",
		question:
			decision === "needs_evidence" ? "Which input reaches this caller?" : null,
	},
});
const answer = (id: string, decision: Reviewer["decision"] = "confirm") => ({
	id,
	decision,
	evidence: "Read the client's call in sample:1.",
});
const assess = (...items: Author[]) => message("AUTHOR_RESPONSE", 1, { items });
const respondent = (...items: ReturnType<typeof answer>[]) =>
	message("REVIEWER_RESPONSE", 1, { items });
const suggestion = {
	title: "Reuse the existing converter",
	body: "Avoid duplicating the equivalent conversion.",
	file: "/repo/sample",
	line: 1,
};
const first = "R1F1";
const second = "R1F2";
const third = "R1F3";

function rig(responses: unknown[], maxDebateTurns = 2) {
	const scope = {
		root: "/repo",
		source: "refs/heads/reviewed",
		base: "base",
		tip: "tip",
	} as Scope;
	const transcript = new Transcript();
	const signal = new AbortController();
	const requests: string[] = [];
	let creations = 0;
	let disposals = 0;
	const workflow = new Workflow(
		{
			...defaults,
			review: { maxDebateTurns },
			reviewer: { provider: "p", model: "m", thinkingLevel: "off" },
		},
		{
			signal: signal.signal,
			scope,
			create(frozen) {
				assert.equal(frozen, scope);
				creations++;
				return {
					async ask(request) {
						requests.push(request);
						assert.ok(responses.length, "unexpected extra reviewer call");
						const response = responses.shift();
						if (response instanceof Error) throw response;
						return typeof response === "string"
							? response
							: JSON.stringify(response);
					},
					dispose() {
						disposals++;
					},
				};
			},
			note: (event) => transcript.workflow(event),
		},
	);
	return {
		workflow,
		transcript,
		signal,
		requests,
		counts: () => ({ creations, disposals }),
	};
}

await test("a clean review completes without another reviewer pass", async () => {
	const r = rig([verdict()]);
	const result = JSON.parse(await r.workflow.step({}));
	assert.equal(result.type, "REVIEW_COMPLETED");
	assert.equal(result.payload.findings, 0);
	assert.equal(result.payload.source, "refs/heads/reviewed");
	assert.match(result.payload.task, /If there are no findings, say so/);
	assert.equal(r.requests.length, 1);
	assert.deepEqual(r.counts(), { creations: 1, disposals: 1 });
});

await test("simplifications alone are handed off without debate or another reviewer call", async () => {
	const r = rig([
		{
			verdict: verdict(),
			simplifications: [
				null,
				suggestion,
				{ ...suggestion, line: 0 },
				suggestion,
			],
		},
	]);
	const result = JSON.parse(await r.workflow.step({}));
	assert.equal(result.type, "REVIEW_COMPLETED");
	assert.equal(result.payload.findings, 0);
	assert.deepEqual(result.payload.simplifications, [
		{ id: "R1S2", ...suggestion },
	]);
	assert.match(r.requests[0], /Keep the Codex verdict intact inside/);
	assert.equal(r.requests.length, 1);
	assert.deepEqual(r.counts(), { creations: 1, disposals: 1 });
	await assert.rejects(r.workflow.step({}), /Workflow ended/);
});

await test("an initial output limit gets one verdict-only retry on the same reviewer", async () => {
	const r = rig([
		new ReviewerOutputLimit(),
		{ verdict: verdict(), simplifications: [suggestion] },
	]);
	const result = JSON.parse(await r.workflow.step({}));
	assert.equal(result.type, "REVIEW_COMPLETED");
	assert.deepEqual(result.payload.simplifications, []);
	assert.equal(r.requests.length, 2);
	assert.deepEqual(r.counts(), { creations: 1, disposals: 1 });
	assert.match(r.requests[0], /Optional simplifications/);
	assert.match(r.requests[1], /bare Codex verdict JSON/);
	assert.equal(JSON.parse(r.requests[1]).payload.tip, "tip");
	for (const failure of [new ReviewerOutputLimit(), "not JSON"]) {
		const broken = rig([new ReviewerOutputLimit(), failure]);
		await assert.rejects(
			broken.workflow.step({}),
			/output limit|after correction/,
		);
		assert.equal(broken.requests.length, 2);
	}
	const debate = rig([verdict(1), new ReviewerOutputLimit()]);
	await debate.workflow.step({});
	await assert.rejects(
		debate.workflow.step(assess(assessment(first))),
		/output limit/,
	);
	assert.equal(debate.requests.length, 2);
});

await test("confirmed, withdrawn, and disputed findings can coexist at completion", async () => {
	const r = rig(
		[
			{ verdict: verdict(0, 1, 3), simplifications: [suggestion] },
			respondent(answer(first), answer(second, "withdraw"), answer(third)),
		],
		1,
	);
	const request = JSON.parse(await r.workflow.step({}));
	assert.equal(request.type, "REVIEW_FINDINGS");
	assert.equal(request.payload.checkout, "/repo");
	assert.equal(request.payload.base, "base");
	assert.equal(request.payload.tip, "tip");
	assert.match(request.payload.task, /Inspect the frozen base and tip/);
	assert.equal(request.payload.simplifications, undefined);
	const result = JSON.parse(
		await r.workflow.step(
			assess(
				assessment(first),
				assessment(second),
				assessment(third, "challenge"),
			),
		),
	);
	assert.equal(result.type, "REVIEW_COMPLETED");
	assert.equal(r.workflow.phase, "complete");
	assert.equal(result.round, 1);
	assert.deepEqual(
		result.payload.items.map(({ state }: { state: string }) => state),
		["confirmed", "withdrawn", "disputed"],
	);
	assert.deepEqual(result.payload.byPriority, { P0: 1, P1: 1, P2: 0, P3: 1 });
	assert.deepEqual(result.payload.reviewerReplies, [
		answer(first),
		answer(second, "withdraw"),
		answer(third),
	]);
	assert.match(
		result.payload.task,
		/counts and priorities for confirmed, disputed, and withdrawn findings/,
	);
	assert.match(
		result.payload.task,
		/For every finding in items, include one concise bullet: \[priority\] title \(`file:line` in the reviewed code\)/,
	);
	assert.match(
		result.payload.task,
		/review outcome; what was wrong and why it mattered; your action/,
	);
	assert.match(
		result.payload.task,
		/Use the finding body to explain the pre-fix behavior and its impact/,
	);
	assert.match(
		result.payload.task,
		/Describe disputed and withdrawn claims as such, not as established defects/,
	);
	assert.match(
		result.payload.task,
		/Briefly report applied and discarded simplifications separately/,
	);
	assert.match(
		result.payload.task,
		/fix supported issues or explicitly discard them with a reason/,
	);
	assert.match(
		result.payload.task,
		/Decide each simplification directly in the main thread without debate/,
	);
	assert.match(
		result.payload.task,
		/Do not call the reviewer to check the fixes/,
	);
	assert.match(
		result.payload.task,
		/confirm the recorded checkout and source branch/,
	);
	assert.match(
		result.payload.task,
		/Preserve pre-existing staged, unstaged, and untracked changes/,
	);
	assert.deepEqual(result.payload.simplifications, [
		{ id: "R1S1", ...suggestion },
	]);
	assert.doesNotMatch(r.requests[1], /Reuse the existing converter|R1S1/);
	assert.match(
		r.transcript.snapshot(),
		/Unresolved disputes[\s\S]+Completed · Discussion ended with disputed findings/,
	);
	assert.equal(r.requests.length, 2);
	assert.deepEqual(r.counts(), { creations: 1, disposals: 1 });
	await assert.rejects(r.workflow.step({}), /Workflow ended/);
});

await test("a revision needs renewed author evaluation with the same reviewer", async () => {
	const revised = { ...codex(2), title: "[P2] Narrowed finding" };
	const r = rig([
		verdict(1),
		message("REVIEWER_RESPONSE", 1, {
			items: [{ ...answer(first, "revise"), revision: revised }],
		}),
		respondent(answer(first)),
	]);
	await r.workflow.step({});
	const next = JSON.parse(
		await r.workflow.step(assess(assessment(first, "needs_evidence"))),
	);
	assert.equal(next.type, "REVIEW_FINDINGS");
	assert.equal(next.payload.items[0].title, revised.title);
	assert.equal(r.workflow.phase, "debate");
	const result = JSON.parse(await r.workflow.step(assess(assessment(first))));
	assert.equal(result.type, "REVIEW_COMPLETED");
	assert.equal(result.payload.items[0].priority, "P2");
	assert.equal(result.payload.items[0].state, "confirmed");
	assert.deepEqual(r.counts(), { creations: 1, disposals: 1 });
});

await test("one correction is allowed for invalid reviewer and author responses", async () => {
	const r = rig(["Invalid", verdict(0), respondent(answer(first))]);
	await r.workflow.step({});
	assert.match(r.requests[1], /Repair the previous JSON/);
	assert.match(await r.workflow.step(assess()), /Missing IDs/);
	assert.equal(r.requests.length, 2);
	assert.equal(
		JSON.parse(await r.workflow.step(assess(assessment(first)))).type,
		"REVIEW_COMPLETED",
	);

	const broken = rig(["Invalid", "Still invalid"]);
	await assert.rejects(broken.workflow.step({}), /after correction/);
	const failure = JSON.parse(broken.workflow.fail("Malformed verdict"));
	assert.equal(failure.type, "REVIEW_FAILED");
	assert.deepEqual(broken.counts(), { creations: 1, disposals: 1 });
});

await test("cancellation during debate cannot complete the review", async () => {
	const r = rig([verdict(1)]);
	const create = r.workflow.host.create;
	r.workflow.host.create = async (scope) => {
		const agent = await create(scope);
		return {
			...agent,
			async ask(request) {
				if (request.includes('"type":"AUTHOR_RESPONSE"')) {
					r.signal.abort(new Error("Cancelled"));
					return JSON.stringify(respondent(answer(first)));
				}
				return agent.ask(request);
			},
		};
	};
	await r.workflow.step({});
	await assert.rejects(r.workflow.step(assess(assessment(first))), /Cancelled/);
	assert.notEqual(r.workflow.phase, "complete");
});

await test("exchange schemas require all expected IDs and decision-specific evidence", () => {
	const open = findings(verdict(1), 1);
	assert.throws(() => author(assess(), 1, open), /Missing IDs/);
	assert.throws(
		() => author(assess(assessment(first), assessment(first)), 1, open),
		/duplicate ID/,
	);
	const row = assessment(first);
	assert.throws(
		() =>
			author(
				assess({
					...row,
					evidence: { ...row.evidence, question: "Still open?" },
				}),
				1,
				open,
			),
		/accept cannot/,
	);
	assert.throws(
		() => author(assess({ ...row, decision: "needs_evidence" }), 1, open),
		/requires a specific question/,
	);
	assert.throws(
		() => replies(respondent(answer(first, "revise")), 1, open),
		/Expected JSON object/,
	);
	assert.throws(
		() => findings({ ...verdict(1), overall_confidence_score: 10 }, 1),
		/Invalid confidence/,
	);
});
