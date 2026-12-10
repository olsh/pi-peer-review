import test from "node:test";
import assert from "node:assert/strict";
import {
	access,
	mkdtemp,
	mkdir,
	readFile,
	rename,
	rm,
	writeFile,
} from "node:fs/promises";
import { join, relative } from "node:path";
import { tmpdir } from "node:os";
import {
	createAgentSession,
	DefaultResourceLoader,
	ModelRuntime,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import {
	fauxProvider,
	fauxAssistantMessage as reply,
	fauxToolCall as tool,
	type FauxResponseFactory,
} from "@earendil-works/pi-ai/providers/faux";
import extension from "../src/extension.ts";
import { git } from "../src/git.ts";
import { defaults, save } from "../src/config.ts";
import { message } from "../src/protocol.ts";

await test("one native Pi session reviews and pushes independent checkouts", async (t) => {
	const dir = await mkdtemp(join(tmpdir(), "pi multi checkout "));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const home = join(dir, "agent");
	process.env.PI_CODING_AGENT_DIR = home;
	process.env.GIT_CONFIG_GLOBAL = join(dir, "empty");
	process.env.GIT_CONFIG_NOSYSTEM = "1";
	await mkdir(join(home, "skills", "contract"), { recursive: true });
	await writeFile(join(home, "AGENTS.md"), "GLOBAL_REVIEW_GUIDANCE\n");
	await writeFile(
		join(home, "skills", "contract", "SKILL.md"),
		"---\nname: contract\ndescription: GLOBAL_CONTRACT_SKILL\n---\nGlobal skill\n",
	);
	const createRepo = async (
		name: string,
		instructions: string,
		value: string,
	) => {
		const work = join(name === "repo A" ? home : dir, name),
			remote = join(dir, `${name}.git`);
		const g = (...args: string[]) => git(work, args);
		const r = (...args: string[]) => git(remote, args);
		const tip = () => g("rev-parse", "HEAD");
		await git(dir, ["init", "-b", "main", work]);
		await git(dir, ["init", "--bare", remote]);
		await g("config", "user.name", "Fixture");
		await g("config", "user.email", "fixture@example.invalid");
		await g("remote", "add", "origin", remote);
		await writeFile(join(work, "AGENTS.md"), `${instructions}\n`);
		await writeFile(join(work, "value"), `${value}\n`);
		if (name !== "repo A")
			await writeFile(join(work, "b-only"), "B checkout\n");
		await g("add", ".");
		await g("commit", "-m", "initial");
		return {
			work,
			remote,
			g,
			r,
			tip,
			lock: join(work, ".git", "pi-peer-review.lock"),
		};
	};
	const a = await createRepo(
		"repo A",
		"A_RULE: value must not be right",
		"a-only",
	);
	const b = await createRepo(
		"repo B’s",
		"B_RULE: value must be right",
		"wrong",
	);
	await writeFile(
		join(b.work, "AGENTS.md"),
		"B_DIRTY_RULE: value must be wrong\n",
	);
	await writeFile(join(b.work, "AGENTS.override.md"), "B_UNTRACKED_OVERRIDE\n");
	const originalA = await a.tip(),
		originalB = await b.tip();
	const primary = fauxProvider({
		provider: "author",
		models: [{ id: "test" }],
	});
	const peer = fauxProvider({ provider: "reviewer", models: [{ id: "test" }] });
	const modelRuntime = await ModelRuntime.create({ refreshOnCreate: false });
	modelRuntime.registerNativeProvider(primary.provider);
	modelRuntime.registerNativeProvider(peer.provider);
	await save(home, {
		...defaults,
		review: { ...defaults.review, maxRounds: 1 },
		reviewer: { provider: "reviewer", model: "test", thinkingLevel: "off" },
	});
	const settingsManager = SettingsManager.inMemory({
		retry: { enabled: false },
	});
	const loader = new DefaultResourceLoader({
		cwd: a.work,
		agentDir: home,
		settingsManager,
		extensionFactories: [extension],
	});
	await loader.reload();
	const { session } = await createAgentSession({
		cwd: a.work,
		agentDir: home,
		model: primary.getModel(),
		modelRuntime,
		resourceLoader: loader,
		settingsManager,
		sessionManager: SessionManager.inMemory(a.work),
		tools: ["+powershell"],
	});
	const call = (name: string, args: Record<string, unknown>) =>
		reply(tool(name, JSON.parse(JSON.stringify(args))), {
			stopReason: "toolUse",
		});
	const exchange = (v: unknown) => call("peer_review_exchange", { reply: v });
	const runShell = (command: string, name = "bash") => call(name, { command });
	const last = (ctx: Parameters<FauxResponseFactory>[0]) =>
		JSON.stringify(ctx.messages.at(-1));
	const relativeB = relative(a.work, b.work).replaceAll("\\", "/");
	const absoluteB = b.work.replaceAll("\\", "/");
	const quoteB = `'${absoluteB.replaceAll("'", "'\\''")}'`;
	const push = "push origin HEAD:refs/heads/reviewed";
	const pushA = runShell(`git ${push}`);
	const pushB = runShell(`git -C "${relativeB}" ${push}`);
	const pushBAbsolute =
		process.platform === "win32"
			? runShell(`git -C "${absoluteB}" ${push}`, "powershell")
			: runShell(`git -C ${quoteB} ${push}`);
	const finding = {
		title: "[P1] Restore required value",
		body: "The B contract requires right.",
		priority: 1,
		confidence_score: 1,
		code_location: {
			absolute_file_path: join(b.work, "value"),
			line_range: { start: 1, end: 1 },
		},
	};
	const verdict = (...findings: (typeof finding)[]) =>
		reply(
			JSON.stringify({
				findings,
				overall_correctness: findings.length
					? "patch is incorrect"
					: "patch is correct",
				overall_confidence_score: 1,
				overall_explanation: "Checked the fixture contract.",
			}),
		);
	const advisory = reply(JSON.stringify({ suggestions: [] }));
	const evidence = "Inspected value:1 against B's committed rule.";
	const didPush = (ctx: Parameters<FauxResponseFactory>[0]) => {
		const text = last(ctx);
		assert.match(text, /"isError":false/);
		assert.doesNotMatch(text, /Push deferred/);
	};
	const checkedPrompts: string[] = [];
	const checkReview = (
		ctx: Parameters<FauxResponseFactory>[0],
		repo: "A" | "B",
		label: string,
	) => {
		const text = JSON.stringify(ctx);
		assert.match(text, /GLOBAL_REVIEW_GUIDANCE/);
		assert.match(text, /GLOBAL_CONTRACT_SKILL/);
		assert.doesNotMatch(text, /B_DIRTY_RULE|B_UNTRACKED_OVERRIDE/);
		assert.match(text, repo === "A" ? /A_RULE/ : /B_RULE/);
		assert.doesNotMatch(text, repo === "A" ? /B_RULE/ : /A_RULE/);
		checkedPrompts.push(label);
	};
	try {
		await session.bindExtensions({ mode: "print" });
		const compoundChecks = ["bash", "powershell"].flatMap((name) =>
			[
				`cd "${relativeB}" && git ${push}`,
				`git -C "${relativeB}" ${push} && echo done`,
			].flatMap((cmd) => [
				runShell(cmd, name),
				(ctx: Parameters<FauxResponseFactory>[0]) => {
					assert.match(
						last(ctx),
						/Compound push blocked before any commands ran.*git -C/,
					);
					return reply("Compound blocked.");
				},
			]),
		);
		for (let i = 0; i < compoundChecks.length; i += 2) {
			primary.setResponses(compoundChecks.slice(i, i + 2));
			await session.prompt("Test that the entire compound command is blocked");
			assert.match(
				JSON.stringify(session.messages.at(-1)),
				/Compound blocked\./,
			);
		}
		for (const [cmd, shell] of [
			[
				`git -c "safe.directory=${a.work.replaceAll("\\", "/")}" ${push}`,
				"bash",
			],
			[
				`git commit --allow-empty -m "Config override fixture"; git --no-pager -C “${relativeB}” -c “core.foo=with spaces” ${push}`,
				"powershell",
			],
		]) {
			primary.setResponses([
				runShell(cmd, shell),
				(ctx) => {
					assert.match(
						last(ctx),
						/Git config override.*blocked before any commands ran.*standalone git push.*ask the operator.*safe.directory/,
					);
					return reply("Config override blocked.");
				},
			]);
			await session.prompt("Test that a config override push is blocked");
			assert.match(
				JSON.stringify(session.messages.at(-1)),
				/Config override blocked\./,
			);
		}
		assert.equal(await a.tip(), originalA);
		assert.equal(await a.r("branch", "--list"), "");
		assert.equal(await b.r("branch", "--list"), "");
		assert.equal(peer.state.callCount, 0);

		peer.setResponses([
			(ctx) => {
				checkReview(ctx, "A", "initial A");
				return verdict();
			},
			advisory,
			(ctx) => {
				checkReview(ctx, "B", "initial B");
				assert.doesNotMatch(JSON.stringify(ctx), /\+wrong/);
				return call("review_diff", { path: "value" });
			},
			(ctx) => {
				assert.match(last(ctx), /\+wrong/);
				return verdict(finding);
			},
			reply(
				JSON.stringify(
					message("REVIEWER_RESPONSE", 1, {
						items: [{ id: "R1F1", decision: "confirm", evidence }],
					}),
				),
			),
			(ctx) => {
				checkReview(ctx, "B", "advisory B");
				assert.doesNotMatch(JSON.stringify(ctx), /\+right/);
				return call("review_diff", { path: "value" });
			},
			(ctx) => {
				assert.match(last(ctx), /\+right/);
				return advisory;
			},
			(ctx) => {
				checkReview(ctx, "A", "advanced A");
				assert.doesNotMatch(JSON.stringify(ctx), /\+unreviewed A change/);
				return call("review_diff", { path: "advanced" });
			},
			(ctx) => {
				assert.match(last(ctx), /\+unreviewed A change/);
				return verdict();
			},
			advisory,
		]);
		const offlineB = `${b.remote}.offline`;
		primary.setResponses([
			pushA,
			(ctx) => {
				assert.match(last(ctx), /Push deferred/);
				return exchange({});
			},
			(ctx) => {
				assert.match(last(ctx), /Review complete for checkout.*repo A/);
				return pushB;
			},
			async (ctx) => {
				assert.match(last(ctx), /Push deferred/);
				await access(b.lock);
				await assert.rejects(access(a.lock), { code: "ENOENT" });
				assert.equal(await a.r("branch", "--list"), "");
				assert.equal(await b.r("branch", "--list"), "");
				return pushA;
			},
			async (ctx) => {
				assert.match(last(ctx), /Review already active/);
				await writeFile(join(a.work, "advanced"), "unreviewed A change\n");
				await a.g("add", "advanced");
				await a.g("commit", "-m", "Advance A while B is under review");
				return exchange({});
			},
			exchange(
				message("AUTHOR_RESPONSE", 1, {
					items: [
						{
							id: "R1F1",
							decision: "accept",
							evidence: {
								checked: evidence,
								establishes: "B's value is wrong.",
								question: null,
							},
						},
					],
				}),
			),
			(ctx) => {
				assert.match(last(ctx), /FIX_REQUEST.*checkout.*repo B/);
				return runShell(
					`cd -- "${relativeB}" && printf 'right\\n' > value && git add -- value && git commit -m 'Fix B'`,
				);
			},
			async () => {
				assert.equal(await readFile(join(b.work, "value"), "utf8"), "right\n");
				assert.equal(await readFile(join(a.work, "value"), "utf8"), "a-only\n");
				assert.notEqual(await b.tip(), originalB);
				return exchange(
					message("FIX_RESULT", 1, {
						head: await b.tip(),
						items: [{ id: "R1F1", status: "fixed", evidence }],
					}),
				);
			},
			(ctx) => {
				assert.match(last(ctx), /Review complete for checkout.*repo B/);
				return pushA;
			},
			async (ctx) => {
				assert.match(last(ctx), /Push deferred/);
				assert.notEqual(await a.tip(), originalA);
				assert.equal(await a.r("branch", "--list"), "");
				return exchange({});
			},
			pushA,
			async (ctx) => {
				didPush(ctx);
				assert.equal(
					await a.r("rev-parse", "refs/heads/reviewed"),
					await a.tip(),
				);
				assert.equal(await b.r("branch", "--list"), "");
				await rename(b.remote, offlineB);
				return pushBAbsolute;
			},
			async (ctx) => {
				await rename(offlineB, b.remote);
				assert.match(last(ctx), /"isError":true/);
				assert.match(
					last(ctx),
					/does not appear to be a git repository|Could not read from remote repository/,
				);
				assert.doesNotMatch(last(ctx), /Push deferred/);
				return pushB;
			},
			(ctx) => {
				didPush(ctx);
				return reply("Both repositories pushed.");
			},
		]);
		await session.prompt(
			"Review A and B separately, then push their reviewed commits",
		);
		assert.match(
			JSON.stringify(session.messages.at(-1)),
			/Both repositories pushed\./,
		);
		assert.deepEqual(checkedPrompts, [
			"initial A",
			"initial B",
			"advisory B",
			"advanced A",
		]);
		assert.equal(peer.state.callCount, 10);
		assert.equal(await b.r("rev-parse", "refs/heads/reviewed"), await b.tip());
		assert.equal(
			await b.g("status", "--porcelain"),
			" M AGENTS.md\n?? AGENTS.override.md",
		);

		const survivor = runShell(
			"git push origin HEAD:refs/heads/survives-cancellation",
		);
		const cancelled = runShell(
			`git -C "${relativeB}" push origin HEAD:refs/heads/cancelled`,
		);
		peer.setResponses([verdict(), advisory]);
		primary.setResponses([
			survivor,
			exchange({}),
			cancelled,
			async (ctx) => {
				assert.match(last(ctx), /Push deferred/);
				await session.prompt("/peer-review-stop");
				await assert.rejects(access(b.lock), { code: "ENOENT" });
				return cancelled;
			},
			(ctx) => {
				assert.match(last(ctx), /Do not retry automatically/);
				return survivor;
			},
			(ctx) => {
				didPush(ctx);
				return reply("Only the cancellation survivor pushed.");
			},
		]);
		await session.prompt(
			"Cancel B without invalidating or blocking A's approval in the same turn",
		);
		assert.match(
			JSON.stringify(session.messages.at(-1)),
			/Only the cancellation survivor pushed\./,
		);
		assert.equal(
			await a.r("rev-parse", "refs/heads/survives-cancellation"),
			await a.tip(),
		);
		assert.equal(await b.r("branch", "--list", "cancelled"), "");
		assert.equal(peer.state.callCount, 12);
	} finally {
		await session.extensionRunner.emit({
			type: "session_shutdown",
			reason: "quit",
		});
		session.dispose();
	}
});
