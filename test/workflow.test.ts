import test from "node:test";
import assert from "node:assert/strict";
import { Workflow, type ReviewPurpose } from "../src/workflow.ts";
import { isTipHunkLine, parseSuggestions } from "../src/simplification.ts";
import {
	message,
	author,
	replies,
	findings,
	resolve,
	type Author,
} from "../src/protocol.ts";
import type { Scope } from "../src/git.ts";
import { defaults } from "../src/config.ts";
import { Transcript } from "../src/transcript.ts";
export const codex = (p: number) => ({
	title: `[P${p}] Fix the return value`,
	body: "A caller receives a wrong value",
	priority: p,
	confidence_score: 0.97,
	code_location: {
		absolute_file_path: "/repo/sample",
		line_range: { start: 1, end: 1 },
	},
});
const verdict = (ps: number[]) => ({
	findings: ps.map(codex),
	overall_correctness: ps.length ? "patch is incorrect" : "patch is correct",
	overall_confidence_score: 0.95,
	overall_explanation: "Inspected the patch.",
});
const emptyAdvisory = { suggestions: [] };
const sampleSuggestion = {
	category: "duplicate-test",
	title: "Keep only the parameterized case",
	file: "test/sample.test.ts",
	line: 5,
	evidence:
		"The case at line 18 uses the same input and checks the same failure.",
	change: "Delete the standalone test at line 5.",
};
const samplePatch = [
	"diff --git test/sample.test.ts test/sample.test.ts",
	"--- test/sample.test.ts",
	"+++ test/sample.test.ts",
	"@@ -5 +5 @@",
	"-old test",
	"+new test",
].join("\n");
const rows = (ps: number[], key: string, d: string) =>
	ps.map((_, i) => ({
		id: `R1F${i + 1}`,
		[key]: d,
		evidence: "sample:1 and its caller",
	}));
const authorRows = (ps: number[], decision: Author["decision"]): Author[] =>
	ps.map((_, i) => ({
		id: `R1F${i + 1}`,
		decision,
		evidence: {
			checked: "sample:1 and its caller",
			establishes:
				decision === "accept"
					? "The caller receives a wrong value."
					: "The caller shown does not pass this input.",
			question:
				decision === "needs_evidence" ? "Which caller passes it?" : null,
		},
	}));
function rig(responses: unknown[], maxRounds = 3, maxDebateTurns = 2) {
	const snapshots: string[][] = [];
	const purposes: ReviewPurpose[] = [];
	const transcript = new Transcript();
	let tip = "a",
		disposals = 0;
	const ctl = new AbortController();
	const w = new Workflow(
		{
			...defaults,
			review: { ...defaults.review, maxRounds, maxDebateTurns },
			reviewer: { provider: "p", model: "m", thinkingLevel: "off" },
		},
		{
			signal: ctl.signal,
			snapshot: async () => ({ tip, base: "base" }) as Scope,
			create(_scope, purpose) {
				purposes.push(purpose);
				const log: string[] = [];
				snapshots.push(log);
				return {
					ask: async (p: string) => {
						log.push(p);
						const v = responses.shift();
						assert.notEqual(v, undefined);
						return JSON.stringify(v);
					},
					patchForFile: async (path) =>
						path === sampleSuggestion.file ? samplePatch : "",
					dispose: () => {
						disposals++;
					},
				};
			},
			hasChanges: async () => true,
			changedCommitPaths: async () => [sampleSuggestion.file],
			gitOperationInProgress: async () => false,
			note: (event) => transcript.workflow(event),
		},
	);
	return {
		w,
		ctl,
		snapshots,
		purposes,
		transcript,
		disposals: () => disposals,
		commit() {
			tip = "b";
		},
	};
}
for (const ps of [[0], [1], [2], [3], [3, 0, 2]])
	await test(`all severities fixed; continuation based on confirmed ${ps}`, async () => {
		const r = rig([
			verdict(ps),
			message("REVIEWER_RESPONSE", 1, {
				items: rows(ps, "decision", "confirm"),
			}),
			...(ps.some((n) => n <= 1) ? [verdict([])] : []),
			{ suggestions: [sampleSuggestion] },
		]);
		await r.w.step({});
		assert.equal(r.w.history.length, ps.length);
		const request = await r.w.step(
			message("AUTHOR_RESPONSE", 1, { items: authorRows(ps, "accept") }),
		);
		assert.match(request, /smallest in-scope fix supported by the evidence/);
		assert.match(request, /Fix bugs and edge cases without asking/);
		assert.match(request, /restores intended behavior/);
		assert.match(request, /not by patch size or finding severity/);
		assert.match(request, /separate apply-or-decline step/);
		assert.match(request, /committed diff from headBeforeFix to HEAD/);
		assert.match(request, /"headBeforeFix":"a"/);
		assert.equal(r.w.phase, "remediate");
		r.commit();
		const fixRows = ps.map((_, i) => ({
			id: `R1F${i + 1}`,
			status: "fixed",
			evidence: `Restored the required value for caller ${i + 1}.`,
		}));
		let out = await r.w.step(
			message("FIX_RESULT", 1, { head: "b", items: fixRows }),
		);
		if (ps.some((n) => n <= 1)) {
			assert.equal(r.w.phase, "investigate");
			out = await r.w.step({});
			assert.match(r.snapshots[1][0], /"base":"base","tip":"b"/);
			assert.doesNotMatch(r.snapshots[1][0], /caller/);
		}
		assert.equal(r.w.phase, "simplify");
		out = await r.w.step(
			message("SIMPLIFICATION_RESULT", r.w.round, {
				head: "b",
				items: [
					{
						id: "S1",
						status: "declined",
						evidence: "The existing test covers another failure path.",
					},
				],
			}),
		);
		assert.equal(r.w.phase, "complete");
		assert.equal(r.w.summary().fixed, ps.length);
		const completion = JSON.parse(out);
		assert.equal(completion.type, "REVIEW_COMPLETED");
		assert.deepEqual(
			completion.payload.fixedChanges,
			fixRows.map(({ id, evidence }, i) => ({
				id,
				title: codex(ps[i]).title,
				head: "b",
				evidence,
			})),
		);
		assert.match(completion.payload.task, /final reply to the user/);
		assert.match(completion.payload.task, /across all rounds/);
		assert.match(completion.payload.task, /actual committed changes/);
		assert.deepEqual(
			r.purposes,
			ps.some((n) => n <= 1)
				? ["correctness", "correctness", "simplification"]
				: ["correctness", "simplification"],
		);
		const advisory = JSON.parse(r.snapshots.at(-1)?.[0] ?? "");
		assert.equal(advisory.base, "base");
		assert.equal(advisory.tip, "b");
		assert.match(advisory.task, /Start with review_diff/);
		assert.ok(!Object.hasOwn(advisory, "patch"));
		assert.deepEqual(r.w.summary().simplification, {
			status: "complete",
			suggestions: [sampleSuggestion],
		});
		assert.equal(r.disposals(), r.snapshots.length);
	});
await test("withdrawn high severity does not continue", async () => {
	const r = rig([
		verdict([0]),
		message("REVIEWER_RESPONSE", 1, {
			items: rows([0], "decision", "withdraw"),
		}),
		emptyAdvisory,
	]);
	await r.w.step({});
	await r.w.step(
		message("AUTHOR_RESPONSE", 1, {
			items: authorRows([0], "challenge"),
		}),
	);
	assert.equal(r.w.summary().withdrawn, 1);
	assert.equal(r.w.phase, "complete");
});
await test("revision requires renewed evaluation; final severity controls continuation", async () => {
	const r = rig([
		verdict([1]),
		message("REVIEWER_RESPONSE", 1, {
			items: [{ ...rows([1], "decision", "revise")[0], revision: codex(2) }],
		}),
		message("REVIEWER_RESPONSE", 1, {
			items: rows([1], "decision", "confirm"),
		}),
		emptyAdvisory,
	]);
	await r.w.step({});
	await r.w.step(
		message("AUTHOR_RESPONSE", 1, {
			items: authorRows([1], "needs_evidence"),
		}),
	);
	assert.equal(r.w.current[0].priority, "P2");
	await r.w.step(
		message("AUTHOR_RESPONSE", 1, { items: authorRows([1], "accept") }),
	);
	r.commit();
	await r.w.step(
		message("FIX_RESULT", 1, {
			head: "b",
			items: rows([1], "status", "fixed"),
		}),
	);
	assert.equal(r.w.phase, "complete");
	assert.equal(r.w.completed, 1);
	assert.equal(r.snapshots[0].length, 3);
});
await test("a hypothetical city alias is not confirmed by repeating it", async () => {
	const alias = {
		...codex(2),
		title: "[P2] Add a city-qualified alias",
		body: "Falcons Bay City takes two passes to become the canonical name and could miss its fixture.",
	};
	const reviewerItems = [
		{ id: "R1F1", decision: "confirm", evidence: alias.body },
	];
	const repeatClaim = message("REVIEWER_RESPONSE", 1, { items: reviewerItems });
	const r = rig([
		{ ...verdict([2]), findings: [alias] },
		repeatClaim,
		repeatClaim,
	]);
	const request = await r.w.step({});
	assert.match(request, /try to disprove it before agreeing/);
	assert.match(
		request,
		/Judge the defect separately from the suggested remedy/,
	);
	const question =
		"Which supported source supplies Falcons Bay City, or which requirement covers it?";
	const response = message("AUTHOR_RESPONSE", 1, {
		items: [
			{
				id: "R1F1",
				decision: "needs_evidence",
				evidence: {
					checked:
						"Traced the alias lookup and city stripping; searched source fixtures and parsing guidance.",
					establishes:
						"The synthetic input changes on the second pass, but I found no supported source for it.",
					question,
				},
			},
		],
	});
	const followup = await r.w.step(response);
	assert.ok(r.snapshots[0][1].includes(question));
	assert.match(r.snapshots[0][1], /Do not just repeat the original claim/);
	assert.deepEqual(
		JSON.parse(followup).payload.counterarguments,
		reviewerItems,
	);
	assert.equal(r.w.phase, "debate");
	assert.equal(r.w.summary().confirmed, 0);
	await r.w.step(response);
	assert.equal(r.w.phase, "failed");
	assert.equal(r.w.summary().disputed, 1);
	assert.equal(r.w.summary().confirmed, 0);
});
await test("dispute remains visible; still fix undisputed findings", async () => {
	const r = rig(
		[
			verdict([0, 3]),
			message("REVIEWER_RESPONSE", 1, {
				items: rows([0, 3], "decision", "confirm"),
			}),
		],
		1,
		1,
	);
	await r.w.step({});
	await r.w.step(
		message("AUTHOR_RESPONSE", 1, {
			items: authorRows([0, 3], "accept").map((x, i) => ({
				...x,
				decision: i ? "accept" : "challenge",
				// An unexpected author revision is not part of the parsed evidence.
				revision: { file: { toString: null, valueOf: null } },
			})),
		}),
	);
	assert.equal(r.w.phase, "remediate");
	r.commit();
	await r.w.step(
		message("FIX_RESULT", 1, {
			head: "b",
			items: rows([0, 3], "status", "fixed").slice(1),
		}),
	);
	assert.equal(r.w.summary().disputed, 1);
	assert.equal(r.w.summary().fixed, 1);
	assert.deepEqual(r.purposes, ["correctness"]);
	assert.equal(r.w.phase, "failed");
	assert.match(
		r.transcript.snapshot(),
		/Unresolved disputes\nFix the return value — Round 1 · Finding 1 · P0[\s\S]+Failed · Debate limit/,
	);
	assert.doesNotMatch(r.transcript.snapshot(), /Revised finding/);
	assert.doesNotMatch(r.snapshots[0][1], /"revision"/);
});
async function remediation(ps: number[]) {
	const r = rig([
		verdict(ps),
		message("REVIEWER_RESPONSE", 1, {
			items: rows(ps, "decision", "confirm"),
		}),
	]);
	await r.w.step({});
	const request = await r.w.step(
		message("AUTHOR_RESPONSE", 1, { items: authorRows(ps, "accept") }),
	);
	return { ...r, request };
}
await test("scope-changing remedies require approval before editing", async () => {
	const { request } = await remediation([1]);
	assert.match(
		request,
		/adds functionality or substantially changes intended behavior, use ask_user/,
	);
	assert.match(request, /Explain the specific proposed behavior change/);
	assert.match(request, /Wait for explicit approval before editing/);
	assert.match(
		request,
		/a declined, missing, canceled, or ambiguous answer is not approval/,
	);
	assert.match(request, /Without approval, use an in-scope fix if possible/);
	assert.match(request, /report the finding as unresolved \(status failed\)/);
	assert.match(
		request,
		/submit FIX_RESULT and wait for the review to end before asking in chat/,
	);
	assert.match(
		request,
		/apply only the approved change, commit it, and start a fresh review of the original checkout and scope/,
	);
	assert.match(
		request,
		/use the original standalone push to trigger that review for the same checkout and destination\. Wait for the new handoff before publishing/,
	);
	assert.match(
		request,
		/use manual review only if it can cover the original scope/,
	);
});
await test("an all-failed report accepts unchanged HEAD and stays visible", async () => {
	const r = await remediation([1]);
	const out = JSON.parse(
		await r.w.step(
			message("FIX_RESULT", 1, {
				head: "a",
				items: [{ id: "R1F1", status: "failed", evidence: "No in-scope fix" }],
			}),
		),
	);
	assert.equal(out.type, "REVIEW_FAILED");
	assert.equal(out.payload.summary.fixed, 0);
	assert.deepEqual(out.payload.fixedChanges, []);
	assert.match(
		r.transcript.snapshot(),
		/Author · Round 1 fix report · a\nFix the return value · Fix failed\nRound 1 · Finding 1 · P1\nNo in-scope fix/,
	);
	assert.equal(r.w.phase, "failed");
});
await test("a mixed report counts validated fixes without continuing the review", async () => {
	const r = await remediation([1, 2]);
	r.commit();
	const out = JSON.parse(
		await r.w.step(
			message("FIX_RESULT", 1, {
				head: "b",
				items: [
					{
						id: "R1F1",
						status: "fixed",
						evidence: "Restored the required value",
					},
					{ id: "R1F2", status: "failed", evidence: "No in-scope fix" },
				],
			}),
		),
	);
	assert.equal(out.type, "REVIEW_FAILED");
	assert.equal(out.payload.summary.fixed, 1);
	assert.deepEqual(out.payload.fixedChanges, [
		{
			id: "R1F1",
			title: codex(1).title,
			head: "b",
			evidence: "Restored the required value",
		},
	]);
	assert.match(out.payload.task, /without implying that the review passed/);
	assert.deepEqual(
		r.w.current.map((f) => f.fix),
		["fixed", "failed"],
	);
	assert.equal(r.w.phase, "failed");
	assert.equal(r.w.round, 1);
	assert.deepEqual(r.purposes, ["correctness"]);
	assert.match(r.transcript.snapshot(), /Failed remediation[\s\S]+1 fixed/);
});
await test("HEAD validation applies even if some or all findings are unresolved", async () => {
	for (const { status, head, error } of [
		{ status: "failed", head: "b", error: /HEAD does not match/ },
		{ status: "fixed", head: "b", error: /HEAD does not match/ },
		{ status: "fixed", head: "a", error: /must identify a new commit/ },
	]) {
		const r = await remediation([1, 2]);
		await assert.rejects(
			r.w.step(
				message("FIX_RESULT", 1, {
					head,
					items: [
						{
							id: "R1F1",
							status,
							evidence: "Reported status for first finding",
						},
						{ id: "R1F2", status: "failed", evidence: "No in-scope fix" },
					],
				}),
			),
			error,
		);
		assert.equal(r.w.summary().fixed, 0);
		assert.deepEqual(
			JSON.parse(r.w.fail("Invalid HEAD")).payload.fixedChanges,
			[],
		);
		assert.doesNotMatch(r.transcript.snapshot(), /fix report/);
	}
});
await test("final round needs a new committed fix, not a test result", async () => {
	for (const state of ["missing", "mismatched", "committed"]) {
		const r = rig(
			[
				verdict([0]),
				message("REVIEWER_RESPONSE", 1, {
					items: rows([0], "decision", "confirm"),
				}),
				emptyAdvisory,
			],
			1,
		);
		await r.w.step({});
		await r.w.step(
			message("AUTHOR_RESPONSE", 1, { items: authorRows([0], "accept") }),
		);
		if (state !== "missing") r.commit();
		const p = r.w.step(
			message("FIX_RESULT", 1, {
				head: state === "committed" ? "b" : "a",
				items: rows([0], "status", "fixed"),
			}),
		);
		if (state === "committed") {
			await p;
			assert.match(r.w.stopReason, /not had another/);
		} else {
			await assert.rejects(
				p,
				state === "missing"
					? /must identify a new commit/
					: /HEAD does not match/,
			);
		}
		assert.equal(r.w.phase === "complete", state === "committed");
	}
});
await test("malformed output has one recovery; aborted workflow cannot finish", async () => {
	const r = rig([{}, {}]);
	r.transcript.configure("debug", "p/m");
	await assert.rejects(r.w.step({}), /correction/);
	assert.equal(r.snapshots[0].length, 2);
	assert.equal(
		r.transcript.snapshot().match(/requesting one correction/g)?.length,
		1,
	);
	const ok = rig([{}, verdict([]), emptyAdvisory]);
	await ok.w.step({});
	assert.equal(ok.w.phase, "complete");
	assert.match(ok.transcript.snapshot(), /No findings[\s\S]+Completed/);
	assert.doesNotMatch(ok.transcript.snapshot(), /requesting one correction/);
	const stopped = rig([]);
	stopped.ctl.abort();
	await assert.rejects(stopped.w.step({}));
	assert.notEqual(stopped.w.phase, "complete");
});
await test("advisory schema limits the pass to three evidenced suggestions", () => {
	assert.deepEqual(parseSuggestions(emptyAdvisory), []);
	assert.deepEqual(parseSuggestions({ suggestions: [sampleSuggestion] }), [
		sampleSuggestion,
	]);
	assert.throws(
		() => parseSuggestions({ suggestions: Array(4).fill(sampleSuggestion) }),
		/at most 3/,
	);
	for (const invalid of [
		{ category: "bug" },
		{ evidence: " " },
		{ line: 0 },
		{ change: "" },
	])
		assert.throws(() =>
			parseSuggestions({ suggestions: [{ ...sampleSuggestion, ...invalid }] }),
		);
});
await test("suggestions must point to an actual tip-side hunk; a bad location gets a correction", async () => {
	const bad = { suggestions: [{ ...sampleSuggestion, line: 500 }] };
	const r = rig([verdict([]), bad, { suggestions: [sampleSuggestion] }]);
	await r.w.step({});
	assert.match(r.snapshots[1][1], /tip-side line in a diff hunk/);
	assert.deepEqual(r.w.summary().simplification, {
		status: "complete",
		suggestions: [sampleSuggestion],
	});
	assert.equal(isTipHunkLine(samplePatch, "unchanged.ts", 5), false);

	const patch = [
		'diff --git "old name" "new \\303\\251.ts"',
		"--- old name\t",
		'+++ "new \\303\\251.ts"',
		"@@ -7,2 +7,3 @@",
		" context",
		"+addition",
		" context",
		"@@ -30 +31,0 @@",
		"-deletion",
		"diff --git deleted deleted",
		"--- deleted",
		"+++ /dev/null",
		"@@ -1 +0,0 @@",
		"-deleted file",
	].join("\n");
	assert.equal(isTipHunkLine(patch, "new é.ts", 9), true);
	for (const [file, line] of [
		["new é.ts", 10],
		["new é.ts", 31],
		["old name", 7],
		["deleted", 1],
	] as const)
		assert.equal(isTipHunkLine(patch, file, line), false);
});
await test("invalid advisory output is reported separately and does not fail the review", async () => {
	const r = rig([verdict([]), {}, verdict([])]);
	r.transcript.configure("debug", "p/m");
	const result = JSON.parse(await r.w.step({}));
	assert.equal(result.type, "REVIEW_COMPLETED");
	assert.equal(result.payload.findings, 0);
	assert.deepEqual(result.payload.simplification, { status: "unavailable" });
	assert.equal(r.snapshots[1].length, 2);
	assert.equal(r.disposals(), 2);
	assert.match(
		r.transcript.snapshot(),
		/Simplification review · Reviewer reply was invalid/,
	);
	assert.match(
		r.transcript.snapshot(),
		/Simplification review unavailable[\s\S]+Completed/,
	);
});
const decline = {
	id: "S1",
	status: "declined",
	evidence: "The retained case would not cover the boundary input.",
};
const apply = {
	id: "S1",
	status: "applied",
	evidence:
		"Removed the duplicate; the retained case still exercises the same failure.",
};
const suggest = { suggestions: [sampleSuggestion] };

await test("a decision is required for every suggestion, but declining leaves correctness and the tip unchanged", async () => {
	const r = rig([verdict([]), suggest], 1);
	const request = JSON.parse(await r.w.step({}));
	assert.equal(request.type, "SIMPLIFICATION_REQUEST");
	assert.equal(request.payload.headBeforeCleanup, "a");
	assert.deepEqual(request.payload.items, [{ ...sampleSuggestion, id: "S1" }]);
	assert.equal(r.w.phase, "simplify");
	assert.match(
		request.payload.task,
		/Apply each verified, in-scope simplification/,
	);
	assert.match(request.payload.task, /concrete reason for each decline/);
	assert.match(
		await r.w.step(
			message("SIMPLIFICATION_RESULT", 1, { head: "a", items: [] }),
		),
		/Missing IDs/,
	);
	const report = { head: "a", items: [decline] };
	const result = JSON.parse(
		await r.w.step(message("SIMPLIFICATION_RESULT", 1, report)),
	);
	assert.equal(result.type, "REVIEW_COMPLETED");
	assert.equal(result.payload.findings, 0);
	assert.deepEqual(result.payload.simplificationReport, report);
	assert.equal(r.w.phase, "complete");
	assert.equal(r.w.scope?.tip, "a");
	assert.match(
		r.transcript.snapshot(),
		/Simplification \(advisory\)[\s\S]+S1 · Declined[\s\S]+Completed/,
	);
	assert.deepEqual(r.purposes, ["correctness", "simplification"]);
	assert.equal(r.disposals(), 2);
});

await test("applied cleanups complete review at the new tip even when rounds remain", async () => {
	const r = rig([verdict([]), suggest]);
	await r.w.step({});
	r.commit();
	const report = { head: "b", items: [apply] };
	const result = JSON.parse(
		await r.w.step(message("SIMPLIFICATION_RESULT", 1, report)),
	);
	assert.equal(result.type, "REVIEW_COMPLETED");
	assert.equal(r.w.phase, "complete");
	assert.equal(r.w.scope?.tip, "b");
	assert.deepEqual(result.payload.simplificationReport, report);
	assert.equal(result.payload.rounds, 1);
	assert.match(
		result.payload.stopReason,
		/simplifications were not independently re-reviewed/,
	);
	assert.deepEqual(r.purposes, ["correctness", "simplification"]);
});

await test("simplification reports cannot claim an uncommitted cleanup or give an incorrect HEAD", async () => {
	for (const [item, head, commit, error] of [
		[apply, "a", false, /requires a new commit/],
		[apply, "wrong", true, /does not match the current review tip/],
		[decline, "b", true, /HEAD changed without any applied/],
	] as const) {
		const r = rig([verdict([]), suggest]);
		await r.w.step({});
		if (commit) r.commit();
		await assert.rejects(
			r.w.step(message("SIMPLIFICATION_RESULT", 1, { head, items: [item] })),
			error,
		);
		assert.notEqual(r.w.phase, "complete");
	}
});
await test("a new commit with no net tree change cannot be reported as a simplification", async () => {
	const r = rig([verdict([]), suggest]);
	await r.w.step({});
	r.commit();
	r.w.host.hasChanges = async (scope) => {
		assert.equal(scope.base, "a");
		assert.equal(scope.tip, "b");
		return false;
	};
	await assert.rejects(
		r.w.step(
			message("SIMPLIFICATION_RESULT", 1, { head: "b", items: [apply] }),
		),
		/requires a committed tree change/,
	);
	assert.equal(r.w.summary().simplificationReport, undefined);
	assert.equal(r.w.phase, "simplify");
});

await test("cleanup commits cannot include paths outside applied suggestions", async () => {
	const r = rig([verdict([]), suggest]);
	await r.w.step({});
	r.commit();
	r.w.host.changedCommitPaths = async ({ base, tip }) => {
		assert.equal(base, "a");
		assert.equal(tip, "b");
		return [sampleSuggestion.file, "unrelated.txt"];
	};
	await assert.rejects(
		r.w.step(
			message("SIMPLIFICATION_RESULT", 1, { head: "b", items: [apply] }),
		),
		/outside the applied simplification suggestions/,
	);
	assert.equal(r.w.phase, "simplify");
});

await test("a cleanup tip that changes during validation cannot complete review", async () => {
	const r = rig([verdict([]), suggest]);
	await r.w.step({});
	r.commit();
	let liveTip = "b";
	const snapshot = r.w.host.snapshot;
	r.w.host.snapshot = async (mode) => {
		if (!mode) assert.equal(r.w.scope?.tip, liveTip, "Git state changed");
		return { ...(await snapshot(mode)), tip: liveTip };
	};
	r.w.host.changedCommitPaths = async () => {
		liveTip = "c";
		return [sampleSuggestion.file];
	};
	await assert.rejects(
		r.w.step(
			message("SIMPLIFICATION_RESULT", 1, { head: "b", items: [apply] }),
		),
		/Git state changed/,
	);
	assert.equal(r.w.phase, "simplify");
});

await test("an empty final net diff skips the simplification model call", async () => {
	const r = rig([verdict([])]);
	r.w.host.hasChanges = async () => false;
	await r.w.step({});
	assert.deepEqual(r.purposes, ["correctness"]);
	assert.deepEqual(r.w.summary().simplification, { status: "no-changes" });
	assert.equal(r.disposals(), 1);
});
await test("a cancellation or changed Git scope during the advisory pass prevents completion", async () => {
	for (const cancel of [true, false]) {
		const r = rig([verdict([]), emptyAdvisory]);
		const create = r.w.host.create;
		const snapshot = r.w.host.snapshot;
		let changed = false;
		r.w.host.create = async (scope, purpose, round) => {
			const reviewer = await create(scope, purpose, round);
			if (purpose === "correctness") return reviewer;
			return {
				...reviewer,
				async ask(prompt) {
					if (cancel) r.ctl.abort(new Error("Cancelled"));
					else changed = true;
					return reviewer.ask(prompt);
				},
			};
		};
		r.w.host.snapshot = (mode) => {
			assert.ok(!changed, "Review scope or Git state changed");
			return snapshot(mode);
		};
		await assert.rejects(
			r.w.step({}),
			cancel ? /Cancelled/ : /Git state changed/,
		);
		assert.notEqual(r.w.phase, "complete");
		assert.equal(r.disposals(), 2);
	}
});
await test("an author response needs structured evidence and a decision consistent with its question", async () => {
	const r = rig([
		verdict([2]),
		message("REVIEWER_RESPONSE", 1, {
			items: rows([2], "decision", "confirm"),
		}),
	]);
	await r.w.step({});
	const [valid] = authorRows([2], "accept");
	const parse = (item: unknown) =>
		author(message("AUTHOR_RESPONSE", 1, { items: [item] }), 1, r.w.current);
	for (const evidence of [
		"I agree",
		{ ...valid.evidence, checked: " " },
		{ ...valid.evidence, establishes: "" },
		{ ...valid.evidence, question: undefined },
		{ ...valid.evidence, question: "Is this input supported?" },
	])
		assert.throws(() => parse({ ...valid, evidence }));
	for (const question of [null, " "])
		assert.throws(() =>
			parse({
				...valid,
				decision: "needs_evidence",
				evidence: { ...valid.evidence, question },
			}),
		);
	const repair = await r.w.step(
		message("AUTHOR_RESPONSE", 1, {
			items: [{ ...valid, evidence: "I agree" }],
		}),
	);
	assert.match(repair, /Invalid reply:[\s\S]+Retry once/);
	assert.equal(r.w.turn, 0);
	assert.equal(r.snapshots[0].length, 1);
	await r.w.step(message("AUTHOR_RESPONSE", 1, { items: [valid] }));
	assert.equal(r.w.phase, "remediate");
});
await test("IDs, revision schema and all required fields enforced", () => {
	const fs = findings(verdict([1, 2]), 1);
	for (const items of [
		[],
		authorRows([1], "accept"),
		Array(2).fill(authorRows([1], "accept")[0]),
	])
		assert.throws(() =>
			author(message("AUTHOR_RESPONSE", 1, { items }), 1, fs),
		);
	assert.throws(() =>
		replies(
			message("REVIEWER_RESPONSE", 1, {
				items: rows([1, 2], "decision", "revise"),
			}),
			1,
			fs,
		),
	);
	assert.throws(() => resolve(fs, [], [], false));
	assert.throws(() =>
		findings({ ...verdict([]), overall_correctness: "patch is incorrect" }, 1),
	);
});
