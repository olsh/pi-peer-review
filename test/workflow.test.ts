import test from "node:test";
import assert from "node:assert/strict";
import { Workflow } from "../src/workflow.ts";
import {
	message,
	author,
	replies,
	findings,
	resolve,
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
const rows = (ps: number[], key: string, d: string) =>
	ps.map((_, i) => ({
		id: `R1F${i + 1}`,
		[key]: d,
		evidence: "sample:1 and its caller",
	}));
function rig(responses: unknown[], maxRounds = 3, maxDebateTurns = 2) {
	const snapshots: string[][] = [];
	const transcript = new Transcript();
	let tip = "a",
		pushes = 0,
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
			create() {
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
			patch: async (s) => `all changes base..${s.tip}`,
			finish: async () => {
				pushes++;
				return "pushed";
			},
			note: (event) => transcript.workflow(event),
		},
	);
	return {
		w,
		ctl,
		snapshots,
		transcript,
		counts: () => [pushes, disposals],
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
			verdict([]),
		]);
		await r.w.step({});
		assert.equal(r.w.history.length, ps.length);
		await r.w.step(
			message("AUTHOR_RESPONSE", 1, { items: rows(ps, "decision", "accept") }),
		);
		assert.equal(r.w.phase, "remediate");
		assert.equal(r.counts()[0], 0);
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
		assert.deepEqual(r.counts(), [1, r.snapshots.length]);
	});
await test("withdrawn high severity does not continue", async () => {
	const r = rig([
		verdict([0]),
		message("REVIEWER_RESPONSE", 1, {
			items: rows([0], "decision", "withdraw"),
		}),
	]);
	await r.w.step({});
	await r.w.step(
		message("AUTHOR_RESPONSE", 1, {
			items: rows([0], "decision", "challenge"),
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
	]);
	await r.w.step({});
	await r.w.step(
		message("AUTHOR_RESPONSE", 1, {
			items: rows([1], "decision", "needs_evidence"),
		}),
	);
	assert.equal(r.w.current[0].priority, "P2");
	await r.w.step(
		message("AUTHOR_RESPONSE", 1, { items: rows([1], "decision", "accept") }),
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
await test("dispute remains visible; still fix undisputed findings and never push", async () => {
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
			items: rows([0, 3], "decision", "accept").map((x, i) => ({
				...x,
				decision: i ? "accept" : "challenge",
				// Extra author fields survive parsing but are not validated reviewer revisions.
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
	assert.equal(r.w.phase, "failed");
	assert.equal(r.counts()[0], 0);
	assert.match(
		r.transcript.snapshot(),
		/Unresolved disputes: R1F1[\s\S]+Failed · Debate limit[\s\S]+Push: not authorized/,
	);
	assert.doesNotMatch(r.transcript.snapshot(), /Revised finding/);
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
		message("AUTHOR_RESPONSE", 1, { items: rows([1], "decision", "accept") }),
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
		/Author · Round 1 fix report\nR1F1 · failed[\s\S]+Validation\nReported failed on b\nContract test still fails/,
	);
	assert.equal(r.counts()[0], 0);
});
await test("final round still remediates and missing validation blocks completion", async () => {
	for (const valid of [false, true]) {
		const r = rig(
			[
				verdict([0]),
				message("REVIEWER_RESPONSE", 1, {
					items: rows([0], "decision", "confirm"),
				}),
			],
			1,
		);
		await r.w.step({});
		await r.w.step(
			message("AUTHOR_RESPONSE", 1, { items: rows([0], "decision", "accept") }),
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
		assert.equal(r.counts()[0], Number(valid));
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
	const ok = rig([{}, verdict([])]);
	await ok.w.step({});
	assert.equal(ok.w.phase, "complete");
	assert.match(ok.transcript.snapshot(), /No findings[\s\S]+Completed/);
	assert.doesNotMatch(ok.transcript.snapshot(), /requesting one correction/);
	const stopped = rig([]);
	stopped.ctl.abort();
	await assert.rejects(stopped.w.step({}));
	assert.equal(stopped.counts()[0], 0);
});
await test("IDs, revision schema and all required fields enforced", () => {
	const fs = findings(verdict([1, 2]), 1);
	for (const items of [
		[],
		rows([1], "decision", "accept"),
		Array(2).fill(rows([1], "decision", "accept")[0]),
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
