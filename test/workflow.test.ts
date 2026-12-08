import test from "node:test";
import assert from "node:assert/strict";
import { Workflow, type ReviewPurpose } from "../src/workflow.ts";
import { parseSuggestions } from "../src/simplification.ts";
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
					dispose: () => {
						disposals++;
					},
				};
			},
			patch: async (s, _round, purpose) =>
				purpose === "simplification"
					? samplePatch
					: `all changes base..${s.tip}`,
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
		validate() {
			tip = "b";
			w.validated = { tip, command: "test sample" };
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
		assert.match(request, /smallest fix supported by the evidence/);
		assert.equal(r.w.phase, "remediate");
		r.validate();
		await r.w.step(
			message("FIX_RESULT", 1, {
				passed: true,
				head: "b",
				validation: "ok",
				items: rows(ps, "status", "fixed"),
			}),
		);
		if (ps.some((n) => n <= 1)) {
			assert.equal(r.w.phase, "investigate");
			await r.w.step({});
			assert.match(r.snapshots[1][0], /base\.\.b/);
			assert.doesNotMatch(r.snapshots[1][0], /caller/);
		}
		assert.equal(r.w.phase, "complete");
		assert.equal(r.w.summary().fixed, ps.length);
		assert.deepEqual(
			r.purposes,
			ps.some((n) => n <= 1)
				? ["correctness", "correctness", "simplification"]
				: ["correctness", "simplification"],
		);
		assert.deepEqual(JSON.parse(r.snapshots.at(-1)?.[0] ?? ""), {
			base: "base",
			tip: "b",
			patch: samplePatch,
		});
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
	r.validate();
	await r.w.step(
		message("FIX_RESULT", 1, {
			passed: true,
			head: "b",
			validation: "ok",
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
	r.validate();
	await r.w.step(
		message("FIX_RESULT", 1, {
			passed: true,
			head: "b",
			validation: "passed",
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
await test("a failed fix stays visible in the transcript", async () => {
	const r = rig([
		verdict([1]),
		message("REVIEWER_RESPONSE", 1, {
			items: rows([1], "decision", "confirm"),
		}),
	]);
	await r.w.step({});
	await r.w.step(
		message("AUTHOR_RESPONSE", 1, { items: authorRows([1], "accept") }),
	);
	await assert.rejects(
		r.w.step(
			message("FIX_RESULT", 1, {
				passed: false,
				head: "b",
				validation: "Contract test still fails",
				items: rows([1], "status", "failed"),
			}),
		),
		/failed remediation/,
	);
	assert.match(
		r.transcript.snapshot(),
		/Author · Round 1 fix report\nFix the return value · Fix failed\nRound 1 · Finding 1 · P1[\s\S]+Validation\nReported failed on b\nContract test still fails/,
	);
	assert.notEqual(r.w.phase, "complete");
});
await test("final round still remediates and missing validation blocks completion", async () => {
	for (const valid of [false, true]) {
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
		if (valid) r.validate();
		const p = r.w.step(
			message("FIX_RESULT", 1, {
				passed: true,
				head: "b",
				validation: "passed",
				items: rows([0], "status", "fixed"),
			}),
		);
		if (valid) {
			await p;
			assert.match(r.w.stopReason, /not had another/);
		} else await assert.rejects(p, /tested fix/);
		assert.equal(r.w.phase === "complete", valid);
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
	assert.deepEqual(parseSuggestions(emptyAdvisory, samplePatch), []);
	assert.deepEqual(
		parseSuggestions({ suggestions: [sampleSuggestion] }, samplePatch),
		[sampleSuggestion],
	);
	assert.throws(
		() =>
			parseSuggestions(
				{ suggestions: Array(4).fill(sampleSuggestion) },
				samplePatch,
			),
		/at most 3/,
	);
	for (const invalid of [
		{ category: "bug" },
		{ evidence: " " },
		{ line: 0 },
		{ change: "" },
	])
		assert.throws(() =>
			parseSuggestions(
				{ suggestions: [{ ...sampleSuggestion, ...invalid }] },
				samplePatch,
			),
		);
});
await test("suggestions must point to an actual tip-side hunk; a bad location gets a correction", async () => {
	const bad = { suggestions: [{ ...sampleSuggestion, line: 500 }] };
	const r = rig([verdict([]), bad, { suggestions: [sampleSuggestion] }]);
	await r.w.step({});
	assert.match(r.snapshots[1][1], /tip-side line in a displayed hunk/);
	assert.deepEqual(r.w.summary().simplification, {
		status: "complete",
		suggestions: [sampleSuggestion],
	});
	assert.throws(
		() =>
			parseSuggestions(
				{ suggestions: [{ ...sampleSuggestion, file: "unchanged.ts" }] },
				samplePatch,
			),
		/tip-side/,
	);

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
	const parseAt = (file: string, line: number) =>
		parseSuggestions(
			{ suggestions: [{ ...sampleSuggestion, file, line }] },
			patch,
		);
	assert.equal(parseAt("new é.ts", 9)[0].line, 9);
	assert.throws(() => parseAt("new é.ts", 10), /tip-side/);
	assert.throws(() => parseAt("new é.ts", 31), /tip-side/);
	assert.throws(() => parseAt("old name", 7), /tip-side/);
	assert.throws(() => parseAt("deleted", 1), /tip-side/);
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
await test("tested cleanup completes the review on the exact cleanup tip without another round", async () => {
	const r = rig([verdict([]), { suggestions: [sampleSuggestion] }], 1);
	r.w.host.cleanupBlocker = async () => undefined;
	const request = JSON.parse(await r.w.step({}));
	assert.equal(request.type, "CLEANUP_REQUEST");
	assert.deepEqual(request.payload.suggestions, [sampleSuggestion]);
	assert.equal(r.w.phase, "cleanup");
	assert.doesNotMatch(r.transcript.snapshot(), /Completed/);
	r.validate();
	const result = JSON.parse(
		await r.w.step(
			message("CLEANUP_RESULT", 1, {
				status: "applied",
				head: "b",
				summary: "Kept only the parameterized test.",
				validation: "Passed",
			}),
		),
	);
	assert.equal(r.w.phase, "complete");
	assert.equal(r.w.scope?.tip, "b");
	assert.match(
		r.transcript.snapshot(),
		/Validation\nReported passed on b\nPassed/,
	);
	assert.equal(result.type, "REVIEW_COMPLETED");
	assert.equal(result.payload.rounds, 1);
	assert.match(
		result.payload.stopReason,
		/validated without another independent review/,
	);
	assert.deepEqual(result.payload.cleanup, {
		status: "applied",
		summary: "Kept only the parameterized test.",
	});
	assert.deepEqual(result.payload.validation, ["test sample: Passed"]);
	assert.deepEqual(r.purposes, ["correctness", "simplification"]);
	assert.equal(r.disposals(), 2);
});
await test("a pending Git operation or unsupported suggestions keep the original reviewed commit", async () => {
	for (const ready of [false, true]) {
		const r = rig([verdict([]), { suggestions: [sampleSuggestion] }]);
		r.w.host.cleanupBlocker = async () =>
			ready ? undefined : "A Git operation is in progress.";
		let output = await r.w.step({});
		if (ready) {
			assert.equal(r.w.phase, "cleanup");
			output = await r.w.step(
				message("CLEANUP_RESULT", 1, {
					status: "skipped",
					summary: "The other test does not cover an error path.",
				}),
			);
		}
		const result = JSON.parse(output);
		assert.equal(result.type, "REVIEW_COMPLETED");
		assert.equal(result.payload.cleanup.status, "skipped");
		assert.equal(r.w.scope?.tip, "a");
		assert.deepEqual(r.purposes, ["correctness", "simplification"]);
	}
});
await test("failed eligibility checks skip cleanup but do not bypass the snapshot or cancellation", async () => {
	for (const result of ["same scope", "changed scope", "cancelled"]) {
		const r = rig([verdict([]), { suggestions: [sampleSuggestion] }]);
		const snapshot = r.w.host.snapshot;
		let checked = false;
		r.w.host.cleanupBlocker = async () => {
			checked = true;
			if (result === "cancelled") r.ctl.abort(new Error("Cancelled"));
			throw new Error("PRIVATE_STATUS_DIAGNOSTIC");
		};
		r.w.host.snapshot = async (mode) => {
			if (checked && result === "changed scope")
				throw new Error("Scope changed");
			return snapshot(mode);
		};
		const completion = r.w.step({});
		if (result === "same scope") {
			const output = await completion;
			assert.equal(JSON.parse(output).type, "REVIEW_COMPLETED");
			assert.match(output, /Could not verify checkout state/);
			assert.doesNotMatch(output, /PRIVATE_STATUS_DIAGNOSTIC/);
		} else {
			await assert.rejects(
				completion,
				result === "cancelled" ? /Cancelled/ : /Scope changed/,
			);
			assert.notEqual(r.w.phase, "complete");
		}
	}
});
await test("cleanup cannot complete with missing or stale validation or a changed tip on skip", async () => {
	for (const mode of ["untested", "stale", "skipped"] as const) {
		const r = rig([verdict([]), { suggestions: [sampleSuggestion] }]);
		r.w.host.cleanupBlocker = async () => undefined;
		await r.w.step({});
		r.validate();
		if (mode === "untested") r.w.validated = undefined;
		const snapshot = r.w.host.snapshot;
		r.w.host.snapshot = async (kind) => {
			const now = await snapshot(kind);
			if (kind !== "fix" && now.tip !== r.w.scope?.tip)
				throw new Error("Scope changed");
			return mode === "stale" ? { ...now, tip: "c" } : now;
		};
		await assert.rejects(
			r.w.step(
				message("CLEANUP_RESULT", 1, {
					status: mode === "skipped" ? "skipped" : "applied",
					head: mode === "stale" ? "c" : "b",
					summary: "Claimed result",
					validation: "Claimed tests",
				}),
			),
			mode === "skipped" ? /Scope changed/ : /Missing tested cleanup commit/,
		);
		assert.notEqual(r.w.phase, "complete");
	}
});
await test("skipping cleanup does not bypass protected index verification", async () => {
	const r = rig([verdict([]), { suggestions: [sampleSuggestion] }]);
	r.w.host.cleanupBlocker = async () => undefined;
	await r.w.step({});
	const snapshot = r.w.host.snapshot;
	r.w.host.snapshot = async (mode) => {
		assert.equal(mode, "skip-cleanup");
		await snapshot(mode);
		throw new Error("Protected index changed");
	};
	await assert.rejects(
		r.w.step(
			message("CLEANUP_RESULT", 1, { status: "skipped", summary: "No commit" }),
		),
		/Protected index changed/,
	);
	assert.notEqual(r.w.phase, "complete");
});
await test("an empty final net diff skips the simplification model call", async () => {
	const r = rig([verdict([])]);
	r.w.host.patch = async () => "";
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
		r.w.host.create = async (scope, purpose) => {
			const reviewer = await create(scope, purpose);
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
