import test from "node:test";
import assert from "node:assert/strict";
import fs, { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import {
	ModelRuntime,
	createAgentSession,
	createMcpExtension,
	DefaultResourceLoader,
	type ExtensionUIContext,
	SettingsManager,
	SessionManager,
} from "@earendil-works/pi-coding-agent";
import type { TranscriptContext } from "@earendil-works/pi-ai";
import {
	fauxProvider,
	fauxAssistantMessage as reply,
	fauxToolCall as tool,
} from "@earendil-works/pi-ai/providers/faux";
import { type Component, getKeybindings } from "@earendil-works/pi-tui";
import extension from "../src/extension.ts";
import { git } from "../src/git.ts";
import { save, defaults } from "../src/config.ts";
import { message } from "../src/protocol.ts";
// Real Pi agent loop, extension runner, hooks, MCP connection, and primary shell. Only model responses are scripted.
await test("native Pi: deferred push → independent MCP review → committed fix → fresh round → main session pushes", async (t) => {
	const dir = await mkdtemp(join(tmpdir(), "pi peer sdk ")),
		work = join(dir, "work"),
		home = join(dir, "agent"),
		remote = join(dir, "remote");
	t.after(() => rm(dir, { recursive: true, force: true }));
	process.env.PI_CODING_AGENT_DIR = home;
	process.env.GIT_CONFIG_GLOBAL = join(dir, "empty");
	process.env.GIT_CONFIG_NOSYSTEM = "1";
	await mkdir(work);
	await mkdir(join(home, "skills", "contract"), { recursive: true });
	const skill = join(home, "skills", "contract", "SKILL.md");
	await writeFile(
		skill,
		"---\nname: contract\ndescription: Inspect the test contract\n---\nSKILL_EVIDENCE",
	);
	await writeFile(
		join(home, "mcp.json"),
		JSON.stringify({
			mcpServers: {
				docs: {
					command: process.execPath,
					args: [
						fileURLToPath(
							new URL("../fixtures/docs-server.mjs", import.meta.url),
						),
					],
					exposure: "codemode",
				},
			},
		}),
	);
	const g = (...a: string[]) => git(work, a);
	await git(dir, ["init", "--bare", remote]);
	await g("init", "-b", "main");
	await g("config", "user.name", "Fixture");
	await g("config", "user.email", "fixture@example.invalid");
	await g("remote", "add", "origin", remote);
	await writeFile(join(work, "value"), "wrong\n");
	await g("add", ".");
	await g("commit", "-m", "initial");
	const initial = await g("rev-parse", "HEAD");
	const primary = fauxProvider({
			provider: "author",
			models: [{ id: "test" }],
		}),
		peer = fauxProvider({
			provider: "reviewer",
			models: [{ id: "test" }, { id: "small", contextWindow: 16000 }],
			tokensPerSecond: 500,
			tokenSize: { min: 4, max: 4 },
		});
	const modelRuntime = await ModelRuntime.create({ refreshOnCreate: false });
	modelRuntime.registerNativeProvider(primary.provider);
	modelRuntime.registerNativeProvider(peer.provider);
	// Faux streams have zero pricing. Attach deterministic costs to their final
	// messages, including a distinct primary cost that must not enter the footer.
	const streamSimple = modelRuntime.streamSimple.bind(modelRuntime);
	let reviewerReplyCost = 0.006;
	t.mock.method(
		modelRuntime,
		"streamSimple",
		(...args: Parameters<typeof streamSimple>) => {
			const cost = args[0].provider === "reviewer" ? reviewerReplyCost : 0.1;
			const stream = streamSimple(...args);
			const result = stream.result.bind(stream);
			stream.result = async () => {
				const msg = await result();
				return {
					...msg,
					usage: {
						...msg.usage,
						cost: { ...msg.usage.cost, output: cost, total: cost },
					},
				};
			};
			return stream;
		},
	);
	await save(home, {
		...defaults,
		ui: { autoShowTranscript: true, logLevel: "debug" },
		reviewer: { provider: "reviewer", model: "test", thinkingLevel: "off" },
	});
	const call = (name: string, args: Record<string, unknown>) =>
		reply(tool(name, JSON.parse(JSON.stringify(args))), {
			stopReason: "toolUse",
		});
	const exchange = (v: unknown) => call("peer_review_exchange", { reply: v });
	const body = {
		title: "[P1] Restore the required value",
		priority: 1,
		body: "The contract requires right",
		confidence_score: 1,
		code_location: {
			absolute_file_path: join(work, "value"),
			line_range: { start: 1, end: 1 },
		},
	};
	const verdict = (...findings: (typeof body)[]) =>
		reply(
			JSON.stringify({
				findings,
				overall_correctness: findings.length
					? "patch is incorrect"
					: "patch is correct",
				overall_confidence_score: 1,
				overall_explanation: "Verified the contract.",
			}),
		);
	const noSuggestions = reply(JSON.stringify({ suggestions: [] }));
	const evidence = "Inspected value:1 against the requirement";
	const authorEvidence = {
		checked: evidence,
		establishes: "The implementation disagrees with the fixture's contract.",
		question: null,
	};
	const counterEvidence = {
		...authorEvidence,
		establishes: "The new value matches the fixture's contract.",
	};
	const id = "R1F1";
	const followupId = "R2F1";
	let footerStatus: string | undefined;
	const checks: string[] = [];
	peer.setResponses([
		(ctx) => {
			const text = JSON.stringify(ctx);
			assert.ok(!text.includes("PRIMARY_ONLY"));
			assert.ok(text.includes("Inspect the test contract"));
			assert.ok(text.includes('"name":"mcp__docs__lookup"'));
			assert.ok(!text.includes('"name":"mcp__docs__update"'));
			checks.push("clean");
			return call("inspect", { path: skill });
		},
		(ctx) => {
			assert.ok(JSON.stringify(ctx).includes("SKILL_EVIDENCE"));
			assert.equal(footerStatus, "PR (test ~$0.006) 1/3");
			checks.push("skill");
			return call("mcp__docs__lookup", {});
		},
		(ctx) => {
			assert.ok(JSON.stringify(ctx).includes("REQUIREMENT_42"));
			checks.push("mcp");
			return verdict(body);
		},
		(ctx) => {
			assert.ok(JSON.stringify(ctx).includes("REQUIREMENT_42"));
			checks.push("retained");
			return reply(
				JSON.stringify(
					message("REVIEWER_RESPONSE", 1, {
						items: [{ id, decision: "confirm", evidence }],
					}),
				),
			);
		},
		(ctx) => {
			const text = JSON.stringify(ctx);
			assert.ok(
				!text.includes("REQUIREMENT_42") &&
					!text.includes("PRIMARY_ONLY") &&
					!text.includes("+right"),
			);
			checks.push("fresh");
			assert.equal(footerStatus, "PR (test ~$0.024) 2/3: P1 1");
			return reply("Not a structured verdict");
		},
		() => {
			assert.equal(footerStatus, "PR (test ~$0.030) 2/3: P1 1");
			return verdict({
				...body,
				title: "[P0] Restore the required value",
				priority: 0,
			});
		},
		reply(
			JSON.stringify(
				message("REVIEWER_RESPONSE", 2, {
					items: [{ id: followupId, decision: "withdraw", evidence }],
				}),
			),
		),
		async (ctx) => {
			const text = JSON.stringify(ctx);
			assert.match(text, /advisory simplification review/);
			assert.doesNotMatch(text, /\+right/);
			assert.doesNotMatch(
				text,
				/Codex schema|REQUIREMENT_42|PRIMARY_ONLY|R2F1/,
			);
			assert.equal(await git(remote, ["branch", "--list"]), "");
			checks.push("advisory");
			return noSuggestions;
		},
	]);
	const firstPush = call("bash", {
		command: "git push -u origin HEAD:refs/heads/reviewed",
	});
	primary.setResponses([
		firstPush,
		async (ctx) => {
			assert.ok(JSON.stringify(ctx).includes("investigation"));
			assert.equal(footerStatus, "PR (test) 1/3");
			assert.equal(await git(remote, ["branch", "--list"]), "");
			return exchange({});
		},
		exchange(
			message("AUTHOR_RESPONSE", 1, {
				items: [{ id, decision: "accept", evidence: authorEvidence }],
			}),
		),
		call("bash", {
			command: "echo right > value && git add value && git commit -m fix",
		}),
		async () =>
			exchange(
				message("FIX_RESULT", 1, {
					head: await g("rev-parse", "HEAD"),
					items: [{ id, status: "fixed", evidence: "Changed value to right." }],
				}),
			),
		exchange({}),
		() => {
			assert.equal(footerStatus, "PR (test ~$0.036) 2/3: P0 1, P1 1");
			return exchange(
				message("AUTHOR_RESPONSE", 2, {
					items: [
						{
							id: followupId,
							decision: "challenge",
							evidence: counterEvidence,
						},
					],
				}),
			);
		},
		async (ctx) => {
			const messages = JSON.stringify(ctx);
			assert.match(messages, /PRIMARY_ONLY/);
			const completion = JSON.stringify(ctx.messages.at(-1));
			assert.match(completion, /fixedChanges.*Changed value to right/);
			assert.match(completion, /final reply to the user/);
			assert.match(completion, /may now run the original git push/);
			assert.equal(footerStatus, "PR (test ~$0.048) 2/3: P0 1, P1 1");
			assert.equal(await git(remote, ["branch", "--list"]), "");
			checks.push("primary retained");
			return firstPush;
		},
		reply("Finished."),
	]);
	const settingsManager = SettingsManager.inMemory({
		retry: { enabled: false },
	});
	let settleTrace: string[] | undefined;
	const loader = new DefaultResourceLoader({
		cwd: work,
		agentDir: home,
		settingsManager,
		extensionFactories: [
			extension,
			createMcpExtension(),
			(pi) => {
				pi.on("agent_before_settle", (e) => {
					settleTrace?.push(
						`before: ${e.outcome}, ${e.continue}, ${e.entries.length}`,
					);
				});
				pi.on("agent_settled", (e) => {
					settleTrace?.push(`settled: aborted=${e.aborted}`);
				});
			},
		],
	});
	await loader.reload();
	const { session } = await createAgentSession({
		cwd: work,
		agentDir: home,
		model: primary.getModel(),
		modelRuntime,
		resourceLoader: loader,
		settingsManager,
		sessionManager: SessionManager.inMemory(work),
	});
	let panel: (Component & { dispose?(): void }) | undefined;
	const renderPanel = () => panel?.render(85).join("\n") ?? "";
	const pressPanel = (key: string) => panel?.handleInput?.(key);
	const notifications: string[] = [];
	const permissionNotices = () =>
		notifications.filter((text) => text.includes("/peer-review permissions"));
	let openings = 0;
	let sawPartial = false;
	let cancelOnPreview = false;
	let stopRequest: Promise<unknown> | undefined;
	let permissions = "";
	const ui: Pick<
		ExtensionUIContext,
		"custom" | "editor" | "notify" | "setStatus"
	> = {
		async custom(factory, options) {
			openings++;
			assert.equal(options?.overlay, true);
			return new Promise((resolve, reject) => {
				void Promise.resolve(
					factory(
						{
							terminal: { rows: 50 },
							requestRender() {
								const frame = renderPanel();
								if (
									cancelOnPreview &&
									!stopRequest &&
									frame.includes("streaming (unvalidated)")
								)
									stopRequest = session.prompt("/peer-review-stop");
								if (
									!sawPartial &&
									frame.includes("streaming (unvalidated)") &&
									frame.includes("{") &&
									!frame.includes("overall_explanation")
								) {
									sawPartial = true;
									panel?.handleInput?.("\x1b");
								}
							},
						} as Parameters<typeof factory>[0],
						{ fg: (_color: string, value: string) => value } as Parameters<
							typeof factory
						>[1],
						getKeybindings() as Parameters<typeof factory>[2],
						(value) => {
							panel?.dispose?.();
							panel = undefined;
							resolve(value);
						},
					),
				)
					.then((component) => {
						panel = component;
					})
					.catch(reject);
			});
		},
		async editor(_title, prefill) {
			permissions = prefill ?? "";
			return undefined;
		},
		notify(text) {
			notifications.push(text);
		},
		setStatus(key, text) {
			if (key === "peer-review") footerStatus = text;
		},
	};
	try {
		await session.bindExtensions({
			uiContext: ui as ExtensionUIContext,
			mode: "tui",
		});
		await session.prompt("PRIMARY_ONLY push committed work");
		assert.equal(footerStatus, "PR (test ~$0.048) 2/3: P0 1, P1 1");
		assert.match(
			notifications.join("\n"),
			/Reviewer ~\$0\.048[\s\S]+may now run the original git push/,
		);
		assert.equal(sawPartial, true);
		assert.equal(
			permissionNotices().length,
			1,
			"permission cue is shown once across both rounds",
		);
		assert.equal(
			openings,
			1,
			"auto-show does not reopen after dismissal in a later round",
		);
		assert.equal(panel, undefined);
		await session.prompt("/peer-review transcript");
		assert.equal(openings, 2);
		assert.match(renderPanel(), /Completed/);
		assert.match(
			renderPanel(),
			/Simplification \(advisory\)[\s\S]+No simplification suggestions/,
		);
		for (let i = 0; i < 10; i++) pressPanel("\x1b[A");
		assert.match(renderPanel(), /Author \(author\/test\)/);
		assert.match(renderPanel(), /Reviewer \(reviewer\/test\)/);
		assert.deepEqual(
			checks,
			[
				"clean",
				"skill",
				"mcp",
				"retained",
				"fresh",
				"advisory",
				"primary retained",
			],
			JSON.stringify(
				session.messages
					.filter((x) => x.role === "toolResult")
					.map((x) => x.content),
			).slice(-4000),
		);
		const final = await g("rev-parse", "HEAD");
		assert.notEqual(final, initial);
		assert.equal(
			await git(remote, ["rev-parse", "refs/heads/reviewed"]),
			final,
		);

		assert.equal(await g("config", "branch.main.merge"), "refs/heads/reviewed");
		await session.prompt("/peer-review transcript");
		assert.equal(renderPanel(), "");
		assert.equal(footerStatus, "PR (test ~$0.048) 2/3: P0 1, P1 1");

		primary.setResponses([
			() => {
				assert.equal(footerStatus, undefined);
				return call("peer_review", { base: initial });
			},
			exchange({}),
			reply("Stopped."),
		]);
		reviewerReplyCost = 0.002;
		peer.setResponses([verdict()]);
		cancelOnPreview = true;
		await session.prompt("Start manual review and cancel during streaming");
		assert.ok(stopRequest);
		await stopRequest;
		assert.equal(openings, 3, "manual review also auto-opens");
		assert.match(renderPanel(), /Failed · Cancelled by operator/);
		assert.equal(footerStatus, "PR (test ~$0.002) 1/3");
		assert.match(
			notifications.join("\n"),
			/Peer review failed · Cancelled by operator · Reviewer ~\$0\.002/,
		);
		assert.doesNotMatch(
			renderPanel(),
			/streaming \(unvalidated\)|Verified the contract/,
		);
		assert.equal(
			await git(remote, ["rev-parse", "refs/heads/reviewed"]),
			final,
		);

		await session.prompt("/peer-review transcript");
		await writeFile(
			join(home, "peer-review.json"),
			JSON.stringify({
				version: defaults.version,
				reviewer: { provider: "reviewer", model: "test", thinkingLevel: "off" },
				review: defaults.review,
				triggers: defaults.triggers,
			}),
		);
		notifications.length = 0;
		reviewerReplyCost = 0;
		let followUpAnswered = false;
		const followUp = "Queued follow-up after review";
		primary.setResponses([
			call("peer_review", { base: initial }),
			exchange({}),
			exchange(
				message("AUTHOR_RESPONSE", 1, {
					items: [{ id, decision: "accept", evidence: authorEvidence }],
				}),
			),
			call("bash", {
				command:
					"echo better > value && git add value && git commit -m 'manual fix'",
			}),
			async () =>
				exchange(
					message("FIX_RESULT", 1, {
						head: await g("rev-parse", "HEAD"),
						items: [{ id, status: "fixed", evidence }],
					}),
				),
			async (ctx) => {
				assert.match(
					JSON.stringify(ctx.messages.at(-1)),
					/SIMPLIFICATION_REQUEST.*Drop the test-only wrapper/,
				);
				return exchange(
					message("SIMPLIFICATION_RESULT", 1, {
						head: await g("rev-parse", "HEAD"),
						items: [
							{
								id: "S1",
								status: "declined",
								evidence: "The wrapper has other fixture callers.",
							},
						],
					}),
				);
			},
			async (ctx) => {
				assert.match(JSON.stringify(ctx.messages.at(-1)), /REVIEW_COMPLETED/);
				assert.equal(footerStatus, "PR (test) 1/3: P2 1");
				await session.prompt(followUp, { streamingBehavior: "followUp" });
				assert.equal(footerStatus, "PR (test) 1/3: P2 1");
				return reply("Finished manual review.");
			},
			(ctx) => {
				assert.ok(JSON.stringify(ctx).includes(followUp));
				assert.equal(footerStatus, undefined);
				followUpAnswered = true;
				return reply("Answered follow-up.");
			},
		]);
		peer.setResponses([
			call("files", { contains: "value" }),
			verdict({ ...body, title: "[P2] Update the test fixture", priority: 2 }),
			reply(
				JSON.stringify(
					message("REVIEWER_RESPONSE", 1, {
						items: [{ id, decision: "confirm", evidence }],
					}),
				),
			),
			call("review_diff", { path: "value" }),
			(ctx) => {
				assert.match(JSON.stringify(ctx.messages.at(-1)), /\+better/);
				assert.doesNotMatch(
					JSON.stringify(ctx),
					/grep returned zero|REVIEWER_RESPONSE/,
				);
				return reply(
					JSON.stringify({
						suggestions: [
							{
								category: "unneeded-code",
								title: "Drop the test-only wrapper",
								file: "value",
								line: 1,
								evidence: "The fixture calls the helper directly.",
								change: "Remove the unused wrapper.",
							},
						],
					}),
				);
			},
		]);
		await session.prompt("Review using settings without a UI section");
		assert.equal(followUpAnswered, true, "queued user turn clears the footer");
		assert.equal(openings, 3, "existing settings do not auto-open the overlay");
		assert.equal(
			permissionNotices().length,
			1,
			"permissions cue is visible without an open transcript",
		);
		assert.match(
			notifications.join("\n"),
			/completed[\s\S]+final fixes have not had another independent full review/,
		);
		assert.equal(
			await git(remote, ["rev-parse", "refs/heads/reviewed"]),
			final,
		);
		await session.prompt("/peer-review permissions");
		assert.match(
			permissions,
			/Nested tools shared: mcp__docs__lookup[\s\S]+Excluded:[\s\S]+mcp__docs__update/,
		);
		await session.prompt("/peer-review transcript");
		pressPanel("\x1b[H");
		const info = renderPanel();
		assert.match(info, /Scope · Round 1[\s\S]+1 commit, 1 file, \+1\/-1/);
		assert.match(
			info,
			/Reviewer \(reviewer\/test\)[\s\S]+Verified the contract/,
		);
		pressPanel("\x1b[F");
		assert.match(
			renderPanel(),
			/Simplification \(advisory\)[\s\S]+Drop the test-only wrapper[\s\S]+value:1[\s\S]+Evidence: The fixture calls the helper directly/,
		);
		assert.match(renderPanel(), /Completed/);
		assert.doesNotMatch(renderPanel(), /Handoff/);
		assert.doesNotMatch(
			info,
			/Listing committed files|Tool permissions|Git scope|Independent investigation|"overall_explanation"/,
		);

		// Dirty files don't block review; the primary must leave them alone.
		await writeFile(join(work, "value"), "STAGED_ONLY\n");
		await g("add", "value");
		await writeFile(join(work, "value"), "WORKTREE_ONLY\n");
		await writeFile(join(work, "scratch"), "UNTRACKED_ONLY\n");
		await writeFile(join(work, ".gitattributes"), "value -diff\n");
		await g("add", ".gitattributes");
		await writeFile(join(work, ".diff-order"), "value\n");
		await g("config", "diff.orderFile", ".diff-order");
		const outgoing = await g("rev-parse", "HEAD");
		assert.match(
			await g("diff", final, outgoing, "--", "value"),
			/Binary files/,
		);
		const status = await g("status", "--porcelain");
		const push = call("bash", {
			command: "git push origin HEAD:refs/heads/reviewed",
		});
		// The upstream is up to date, but the explicit push destination is behind.
		await g("push", "origin", "HEAD:refs/heads/up-to-date");
		await g("branch", "--set-upstream-to=origin/up-to-date");
		await git(remote, ["update-ref", "refs/heads/release", final]);
		await g("fetch", "origin");
		await g("config", "push.pushOption", "ci.skip");
		const releasePush = call("bash", {
			command: "git push origin HEAD:refs/heads/release",
		});
		primary.setResponses([
			releasePush,
			exchange({}),
			async (ctx) => {
				assert.match(JSON.stringify(ctx), /may now run the original git push/);
				assert.equal(
					await git(remote, ["rev-parse", "refs/heads/release"]),
					final,
				);
				return releasePush;
			},
			async (ctx) => {
				assert.match(
					JSON.stringify(ctx),
					/receiving end does not support push options/,
				);
				assert.equal(
					await git(remote, ["rev-parse", "refs/heads/release"]),
					final,
				);
				await g("config", "--unset", "push.pushOption");
				return releasePush;
			},
			reply("Push retried without another review."),
		]);
		let reviewedWithoutPushPlan = false;
		peer.setResponses([
			call("review_diff", { path: "value" }),
			(ctx) => {
				assert.match(JSON.stringify(ctx.messages.at(-1)), /\+better/);
				reviewedWithoutPushPlan = true;
				return verdict();
			},
			noSuggestions,
		]);
		const beforeReleaseReview = peer.state.callCount;
		await session.prompt(
			"Review, then run the push with normal Git diagnostics",
		);
		assert.equal(reviewedWithoutPushPlan, true);
		assert.equal(peer.state.callCount, beforeReleaseReview + 3);
		assert.match(notifications.at(-1) ?? "", /Peer review completed/);
		assert.equal(
			await git(remote, ["rev-parse", "refs/heads/release"]),
			outgoing,
		);
		await g("branch", "--set-upstream-to=origin/reviewed");

		await writeFile(join(work, "isolated-fix"), "wrong\n");
		await g("add", "isolated-fix");
		await g(
			"commit",
			"--only",
			"-m",
			"Introduce isolated fixture",
			"--",
			"isolated-fix",
		);
		await writeFile(join(work, "isolated-fix"), "incomplete local fix\n");
		const dirtyPush = call("bash", {
			command: "git push origin HEAD:refs/heads/dirty-fix",
		});
		primary.setResponses([
			dirtyPush,
			exchange({}),
			exchange(
				message("AUTHOR_RESPONSE", 1, {
					items: [{ id, decision: "accept", evidence: authorEvidence }],
				}),
			),
			(ctx) => {
				assert.match(JSON.stringify(ctx.messages.at(-1)), /FIX_REQUEST/);
				return call("bash", {
					command:
						"echo right > isolated-fix && git commit --only -m fix -- isolated-fix",
				});
			},
			async () => {
				assert.equal(await g("status", "--porcelain"), status);
				// Simulate a local edit left on the same path after the fix commit.
				await writeFile(join(work, "isolated-fix"), "right\nlocal edit\n");
				return exchange(
					message("FIX_RESULT", 1, {
						items: [{ id, status: "fixed", evidence }],
						head: await g("rev-parse", "HEAD"),
					}),
				);
			},
			dirtyPush,
			reply("Pushed the isolated fix, with unrelated edits intact."),
		]);
		peer.setResponses([
			verdict({
				...body,
				priority: 3,
				title: "[P3] Fix the isolated fixture",
				code_location: {
					...body.code_location,
					absolute_file_path: join(work, "isolated-fix"),
				},
			}),
			reply(
				JSON.stringify(
					message("REVIEWER_RESPONSE", 1, {
						items: [{ id, decision: "confirm", evidence }],
					}),
				),
			),
			noSuggestions,
		]);
		await session.prompt(
			"Review and push just the committed work, preserving staged edits",
		);
		assert.match(notifications.at(-1) ?? "", /Peer review completed/);
		assert.equal(
			await git(remote, ["show", "refs/heads/dirty-fix:isolated-fix"]),
			"right",
		);
		assert.equal(
			await readFile(join(work, "isolated-fix"), "utf8"),
			"right\nlocal edit\n",
		);
		await g("restore", "--", "isolated-fix");
		assert.equal(await g("status", "--porcelain"), status);
		assert.equal(
			await git(remote, ["rev-parse", "refs/heads/reviewed"]),
			final,
		);

		primary.setResponses([push, exchange({}), push, reply("Finished.")]);
		let reviewedCommittedOnly = false;
		let advisoryInput: string | undefined;
		peer.setResponses([
			(ctx) => {
				const text = JSON.stringify(ctx);
				assert.doesNotMatch(
					text,
					/\+better|STAGED_ONLY|WORKTREE_ONLY|UNTRACKED_ONLY/,
				);
				return call("review_diff", { path: "value" });
			},
			(ctx) => {
				const output = JSON.stringify(ctx.messages.at(-1));
				assert.match(output, /\+better/);
				assert.doesNotMatch(output, /STAGED_ONLY|WORKTREE_ONLY|UNTRACKED_ONLY/);
				return call("history", { commit: outgoing });
			},
			(ctx) => {
				const history = ctx.messages.filter(
					(m) => m.role === "toolResult" && m.toolName === "history",
				);
				assert.match(JSON.stringify(history), /\+better/);
				assert.doesNotMatch(
					JSON.stringify(history),
					/STAGED_ONLY|WORKTREE_ONLY|UNTRACKED_ONLY/,
				);
				reviewedCommittedOnly = true;
				return verdict();
			},
			(ctx) => {
				advisoryInput = JSON.stringify(ctx);
				return reply("", {
					stopReason: "error",
					errorMessage: "Provider unavailable",
				});
			},
		]);
		await session.prompt("Try the push again");
		assert.ok(advisoryInput, "the advisory provider received the request");
		assert.match(advisoryInput, /advisory simplification review/);
		assert.doesNotMatch(
			advisoryInput,
			/\+better|STAGED_ONLY|WORKTREE_ONLY|UNTRACKED_ONLY/,
		);
		assert.match(
			notifications.at(-1) ?? "",
			/Simplification review unavailable[\s\S]+may now run the original git push/,
		);
		assert.equal(reviewedCommittedOnly, true);
		assert.equal(
			await git(remote, ["show", "refs/heads/reviewed:value"]),
			"better",
		);
		assert.equal(await g("status", "--porcelain"), status);
		assert.equal(await g("show", ":value"), "STAGED_ONLY");

		// A large change is inspected on demand; provider rejection can still occur.
		const longLine = `LONG_LINE_HEAD_${"😀".repeat(4_500)}LONG_LINE_TAIL`;
		const large = `FIRST_LARGE_PATCH_LINE\n${"test fixture line\n".repeat(15000)}LAST_LARGE_PATCH_LINE\n${longLine}\n`;
		assert.ok(large.length > 240_000);
		await writeFile(join(work, "large.txt"), large);
		await g("add", "large.txt");
		await g("commit", "--only", "-m", "Large fixture", "--", "large.txt");
		const beforeLargePush = await git(remote, [
			"rev-parse",
			"refs/heads/reviewed",
		]);
		const largeTip = await g("rev-parse", "HEAD");
		const configure = (model: string) =>
			save(home, {
				...defaults,
				reviewer: { provider: "reviewer", model, thinkingLevel: "off" },
			});
		const promptPush = async () => {
			primary.setResponses([
				push,
				exchange({}),
				(ctx) =>
					JSON.stringify(ctx).includes("may now run the original git push")
						? push
						: reply("Stopped."),
				reply("Finished."),
			]);
			await session.prompt("Review and push the large fixture");
		};
		await configure("small");
		// Git evidence failure must stop handoff even if the model answers cleanly.
		const blob = await g("rev-parse", "HEAD:large.txt");
		const blobPath = join(
			work,
			".git",
			"objects",
			blob.slice(0, 2),
			blob.slice(2),
		);
		const heldBlob = join(dir, "held-blob");
		await fs.rename(blobPath, heldBlob);
		try {
			for (const name of ["review_diff", "inspect"]) {
				peer.setResponses([
					call(name, { path: "large.txt" }),
					(ctx) => {
						const evidence = ctx.messages.at(-1);
						assert.ok(evidence?.role === "toolResult" && evidence.isError);
						return verdict();
					},
				]);
				await promptPush();
				assert.match(
					notifications.at(-1) ?? "",
					/could not obtain requested Git evidence/,
					name,
				);
				assert.equal(
					await git(remote, ["rev-parse", "refs/heads/reviewed"]),
					beforeLargePush,
				);
			}
		} finally {
			await fs.rename(heldBlob, blobPath);
		}
		const callsBefore = peer.state.callCount;
		const overflow = reply("", {
			stopReason: "error",
			errorMessage: "Input exceeds the context window",
		});
		const overflowEstimate = () => {
			const notice = notifications.at(-1) ?? "";
			assert.match(
				notice,
				/provider reported a context overflow for reviewer\/small/,
			);
			const match =
				/Estimated input: ~([\d,]+) tokens; Pi model context window: 16,000 tokens/.exec(
					notice,
				);
			assert.ok(match, notice);
			return Number(match[1].replaceAll(",", ""));
		};
		peer.setResponses([overflow]);
		await promptPush();
		const firstEstimate = overflowEstimate();
		assert.ok(
			firstEstimate < 16_000,
			"the initial request omits the large patch",
		);
		assert.equal(peer.state.callCount, callsBefore + 1);

		peer.setResponses([call("history", { commit: largeTip }), overflow]);
		await promptPush();
		const withHistory = overflowEstimate();
		assert.ok(
			withHistory > firstEstimate + 1_000 && withHistory < 16_000,
			"the failing request now includes one bounded history page",
		);
		assert.equal(peer.state.callCount, callsBefore + 3);
		assert.equal(
			await git(remote, ["rev-parse", "refs/heads/reviewed"]),
			beforeLargePush,
		);

		peer.setResponses([
			(ctx) => {
				const text = JSON.stringify(ctx);
				assert.doesNotMatch(
					text,
					/FIRST_LARGE_PATCH_LINE|LAST_LARGE_PATCH_LINE/,
				);
				assert.ok(text.length < 16_000);
				return call("inspect", { path: "large.tx" });
			},
			(ctx) => {
				const lookup = ctx.messages.at(-1);
				assert.ok(lookup?.role === "toolResult" && lookup.isError);
				assert.match(JSON.stringify(lookup), /No committed file at that path/);
				return call("review_diff", {});
			},
			(ctx) => {
				const listing = JSON.stringify(ctx.messages.at(-1));
				assert.match(listing, /large\.txt/);
				assert.doesNotMatch(listing, /FIRST_LARGE_PATCH_LINE/);
				return call("review_diff", { path: "large.txt" });
			},
			(ctx) => {
				const output = ctx.messages.at(-1);
				assert.ok(output?.role === "toolResult");
				const [patch, more] = output.content;
				assert.ok(patch?.type === "text" && more?.type === "text");
				assert.match(patch.text, /\+FIRST_LARGE_PATCH_LINE/);
				assert.doesNotMatch(patch.text, /LAST_LARGE_PATCH_LINE/);
				assert.ok(patch.text.length <= 8192);
				const next = /offset=(\d+)/.exec(more.text);
				assert.ok(next);
				return call("review_diff", {
					path: "large.txt",
					offset: Number(next[1]),
				});
			},
			(ctx) => {
				const page = JSON.stringify(ctx.messages.at(-1));
				assert.match(page, /\+test fixture line/);
				assert.doesNotMatch(
					page,
					/FIRST_LARGE_PATCH_LINE|LAST_LARGE_PATCH_LINE/,
				);
				return call("inspect", { path: "large.txt", offset: 15002 });
			},
			(ctx) => {
				const output = ctx.messages.at(-1);
				assert.ok(output?.role === "toolResult");
				const [, body, more] = output.content;
				assert.ok(body?.type === "text" && more?.type === "text");
				assert.match(body.text, /^LAST_LARGE_PATCH_LINE\nLONG_LINE_HEAD_/);
				assert.ok(body.text.length <= 8192);
				assert.doesNotMatch(body.text, /[\uD800-\uDFFF]/u);
				assert.doesNotMatch(body.text, /LONG_LINE_TAIL/);
				const next = /pageOffset=(\d+)/.exec(more.text);
				assert.ok(next);
				return call("inspect", {
					path: "large.txt",
					offset: 15002,
					pageOffset: Number(next[1]),
				});
			},
			(ctx) => {
				const inspect = ctx.messages.filter(
					(m) =>
						m.role === "toolResult" && m.toolName === "inspect" && !m.isError,
				);
				const body = inspect
					.map((m) => {
						assert.ok(m.role === "toolResult");
						const block = m.content[1];
						assert.ok(block?.type === "text");
						assert.doesNotMatch(block.text, /[\uD800-\uDFFF]/u);
						return block.text;
					})
					.join("");
				assert.equal(body, `LAST_LARGE_PATCH_LINE\n${longLine}`);
				return verdict();
			},
			noSuggestions,
		]);
		await promptPush();
		assert.match(notifications.at(-1) ?? "", /Peer review completed/);
		assert.equal(
			await git(remote, ["rev-parse", "refs/heads/reviewed"]),
			largeTip,
		);
		await configure("test");

		await git(remote, ["symbolic-ref", "HEAD", "refs/heads/reviewed"]);
		await g("remote", "set-head", "origin", "-a");
		const branchPush = call("bash", {
			command: "git push origin HEAD:refs/heads/at-baseline",
		});
		primary.setResponses([
			branchPush,
			exchange({}),
			branchPush,
			reply("Finished."),
		]);
		peer.setResponses([
			(ctx) => {
				const request = ctx.messages.at(-1);
				assert.equal(request?.role, "user");
				const content =
					typeof request.content === "string"
						? request.content
						: request.content
								.map((part) => (part.type === "text" ? part.text : ""))
								.join("");
				const { payload } = JSON.parse(content);
				assert.equal(payload.base, payload.tip);
				assert.ok(!Object.hasOwn(payload, "patch"));
				assert.doesNotMatch(JSON.stringify(ctx), /FIRST_LARGE_PATCH_LINE/);
				return verdict();
			},
		]);
		await session.prompt("Create a branch at the remote default tip");
		assert.equal(
			await git(remote, ["rev-parse", "refs/heads/at-baseline"]),
			largeTip,
		);

		const changedPush = call("bash", {
			command: "git push origin HEAD:refs/heads/changed",
		});
		primary.setResponses([
			changedPush,
			exchange({}),
			async (ctx) => {
				assert.match(JSON.stringify(ctx), /may now run the original git push/);
				await writeFile(join(work, "handoff.txt"), "After first review\n");
				await g("add", "handoff.txt");
				await g(
					"commit",
					"--only",
					"-m",
					"Changed reviewed tip",
					"--",
					"handoff.txt",
				);
				return changedPush;
			},
			async (ctx) => {
				assert.match(
					JSON.stringify(ctx.messages.at(-1)),
					/Push deferred for peer review/,
				);
				assert.equal(await git(remote, ["branch", "--list", "changed"]), "");
				return exchange({});
			},
			changedPush,
			async () => {
				assert.equal(
					await git(remote, ["rev-parse", "refs/heads/changed"]),
					await g("rev-parse", "HEAD"),
				);
				return changedPush;
			},
			(ctx) => {
				assert.match(
					JSON.stringify(ctx.messages.at(-1)),
					/Push deferred for peer review/,
				);
				return exchange({});
			},
			changedPush,
			reply("Pushed after new review."),
		]);
		peer.setResponses([verdict(), verdict(), noSuggestions, verdict()]);
		const beforeChanged = peer.state.callCount;
		await session.prompt(
			"Require review for a changed tip, then consume approval after a successful push",
		);
		assert.equal(peer.state.callCount, beforeChanged + 4);
		assert.equal(
			await git(remote, ["rev-parse", "refs/heads/changed"]),
			await g("rev-parse", "HEAD"),
		);

		const compound =
			"echo $((1 << 2))\ngit commit --allow-empty -m 'Compound fixture'\ngit push origin HEAD:refs/heads/changed";
		const beforeCompoundRemote = await git(remote, [
			"rev-parse",
			"refs/heads/changed",
		]);
		assert.equal(
			await session.extensionRunner.emitUserBash({
				type: "user_bash",
				cwd: work,
				command: compound,
				excludeFromContext: false,
			}),
			undefined,
		);
		const beforeCompound = peer.state.callCount;
		const beforeCompoundTip = await g("rev-parse", "HEAD");
		primary.setResponses([
			call("bash", { command: compound }),
			(ctx) => {
				assert.match(
					JSON.stringify(ctx),
					/Compound push blocked before any commands ran.*standalone git push/,
				);
				return reply("The commit and push must run separately.");
			},
		]);
		await session.prompt("Try to commit and push in one call");
		assert.equal(peer.state.callCount, beforeCompound);
		assert.equal(await g("rev-parse", "HEAD"), beforeCompoundTip);
		assert.equal(
			await git(remote, ["rev-parse", "refs/heads/changed"]),
			beforeCompoundRemote,
		);

		// Stub gh so a preflight regression cannot contact GitHub.
		const ghStub = "gh() { echo gh_fixture_ran; }\n";
		const ghCreate =
			"gh repo create fixture/example --private --source . --remote origin";
		const ghPublish = `${ghCreate} --push`;
		assert.equal(
			await session.extensionRunner.emitUserBash({
				type: "user_bash",
				cwd: work,
				command: ghPublish,
				excludeFromContext: false,
			}),
			undefined,
		);
		primary.setResponses([
			call("bash", {
				command: `${ghStub}git commit --allow-empty -m 'Create fixture' && ${ghPublish}`,
			}),
			async (ctx) => {
				const result = JSON.stringify(ctx.messages.at(-1));
				assert.match(
					result,
					/--push blocked before any commands ran.*without --push.*standalone git push/,
				);
				assert.doesNotMatch(result, /gh_fixture_ran/);
				assert.equal(await g("rev-parse", "HEAD"), beforeCompoundTip);
				return call("bash", { command: `${ghStub}${ghCreate}` });
			},
			(ctx) => {
				assert.match(JSON.stringify(ctx.messages.at(-1)), /gh_fixture_ran/);
				return reply("Created a repository without publishing commits.");
			},
		]);
		await session.prompt("Try to publish using gh repo create");
		assert.equal(peer.state.callCount, beforeCompound);

		primary.setResponses([
			call("bash", {
				command: "git push --dry-run origin HEAD:refs/heads/operator 2>&1;",
			}),
			(ctx) => {
				assert.match(JSON.stringify(ctx), /\[new branch\]/);
				return reply("Git handled the standalone dry run.");
			},
		]);
		const beforeDryRun = peer.state.callCount;
		await session.prompt("Run the unreviewed dry run");
		assert.equal(peer.state.callCount, beforeDryRun);
		assert.equal(await git(remote, ["branch", "--list", "operator"]), "");
		await g("config", "push.followTags", "true");
		primary.setResponses([
			call("bash", { command: "git push origin HEAD:refs/heads/with-tags" }),
			reply("Git handled the push outside automatic review."),
		]);
		await session.prompt("Run a push configured to follow tags");
		assert.equal(peer.state.callCount, beforeDryRun);
		assert.equal(
			await git(remote, ["rev-parse", "refs/heads/with-tags"]),
			await g("rev-parse", "HEAD"),
		);
		await g("config", "--unset", "push.followTags");
		const otherRemote = join(dir, "secondary");
		await git(dir, ["init", "--bare", otherRemote]);
		await g("config", "--add", "remote.origin.pushurl", remote);
		await g("config", "--add", "remote.origin.pushurl", otherRemote);
		await g(
			"config",
			"remote.origin.push",
			"refs/heads/main:refs/heads/fanout",
		);
		primary.setResponses([
			call("bash", { command: "git push origin" }),
			reply("Git handled the configured destinations."),
		]);
		await session.prompt("Use the configured Git destinations");
		assert.equal(peer.state.callCount, beforeDryRun);
		for (const endpoint of [remote, otherRemote])
			assert.equal(
				await git(endpoint, ["rev-parse", "refs/heads/fanout"]),
				await g("rev-parse", "HEAD"),
			);
		await g("config", "--unset", "remote.origin.push");
		await g("config", "--unset-all", "remote.origin.pushurl");

		// An unchanged cached tracking tip does not prove the remote still exists.
		const changedTip = await g("rev-parse", "HEAD");
		assert.equal(await g("rev-parse", "origin/changed"), changedTip);
		await git(remote, ["update-ref", "-d", "refs/heads/changed"]);
		peer.setResponses([verdict()]);
		primary.setResponses([
			changedPush,
			async () => {
				assert.equal(await git(remote, ["branch", "--list", "changed"]), "");
				return exchange({});
			},
			changedPush,
			reply("Pushed after the review."),
		]);
		const beforeStaleReview = peer.state.callCount;
		await session.prompt("Try a destination deleted behind the local cache");
		assert.equal(peer.state.callCount, beforeStaleReview + 1);
		assert.equal(
			await git(remote, ["rev-parse", "refs/heads/changed"]),
			changedTip,
		);

		// Git can expand symlinks or use different casing than the temp path.
		const checkoutPath = await g("rev-parse", "--show-toplevel");
		const cancelDuringCheckoutLookup = async (prompt: string) => {
			const nativeRealpath = fs.realpath;
			let lookupStarted!: () => void;
			let resumeLookup!: () => void;
			const lookupReady = new Promise<void>((resolve) => {
				lookupStarted = resolve;
			});
			const lookupResume = new Promise<void>((resolve) => {
				resumeLookup = resolve;
			});
			const mockRealpath = t.mock.method(
				fs,
				"realpath",
				async (...args: Parameters<typeof nativeRealpath>) => {
					if (args[0] === checkoutPath) {
						lookupStarted();
						await lookupResume;
					}
					return nativeRealpath(...args);
				},
			);
			syncBuiltinESMExports();
			const lookupRun = session.prompt(prompt);
			try {
				await Promise.race([
					lookupReady,
					lookupRun.then(() => assert.fail("Checkout lookup was not paused")),
				]);
				await session.prompt("/peer-review-stop");
			} finally {
				resumeLookup();
				await lookupRun.finally(() => {
					mockRealpath.mock.restore();
					syncBuiltinESMExports();
				});
			}
		};
		primary.setResponses([
			call("bash", { command: "git push origin HEAD:refs/heads/preflight" }),
			(ctx) => {
				const messages = JSON.stringify(ctx.messages.at(-1));
				assert.match(messages, /Cancelled by operator/);
				assert.doesNotMatch(messages, /investigation|may now run/);
				return reply("Cancelled before review started.");
			},
		]);
		const beforePreflightReview = peer.state.callCount;
		await cancelDuringCheckoutLookup("Cancel during the Git scope lookup");
		assert.equal(peer.state.callCount, beforePreflightReview);
		assert.equal(await git(remote, ["branch", "--list", "preflight"]), "");
		assert.match(
			JSON.stringify(session.messages.at(-1)),
			/Cancelled before review started/,
		);

		let releaseStarted!: () => void;
		let resumeRelease!: () => void;
		const lockRelease = new Promise<void>((resolve) => {
			releaseStarted = resolve;
		});
		const resume = new Promise<void>((resolve) => {
			resumeRelease = resolve;
		});
		const nativeRmdir = fs.rmdir;
		const mockedRmdir = t.mock.method(
			fs,
			"rmdir",
			async (...args: Parameters<typeof nativeRmdir>) => {
				if (String(args[0]).endsWith("pi-peer-review.lock")) {
					releaseStarted();
					await resume;
				}
				return nativeRmdir(...args);
			},
		);
		syncBuiltinESMExports();
		const cancelledPush = call("bash", {
			command: "git push origin HEAD:refs/heads/cancelled",
		});
		peer.setResponses([verdict(), noSuggestions]);
		primary.setResponses([
			cancelledPush,
			exchange({}),
			(ctx) => {
				const messages = JSON.stringify(ctx.messages.slice(-2));
				assert.match(messages, /REVIEW_FAILED.*Cancelled by operator/);
				assert.doesNotMatch(messages, /may now run the original git push/);
				return cancelledPush;
			},
			(ctx) => {
				assert.match(
					JSON.stringify(ctx.messages.at(-1)),
					/Do not retry automatically/,
				);
				return reply("Cancelled before handoff.");
			},
		]);
		const cancelling = session.prompt(
			"Start the review and cancel during lock release",
		);
		try {
			await Promise.race([
				lockRelease,
				cancelling.then(() =>
					assert.fail("Review settled before lock release"),
				),
			]);
			await session.prompt("/peer-review-stop");
		} finally {
			resumeRelease();
			await cancelling.finally(() => {
				mockedRmdir.mock.restore();
				syncBuiltinESMExports();
			});
		}
		assert.match(
			notifications.at(-1) ?? "",
			/Peer review failed · Cancelled by operator/,
		);
		assert.equal(await git(remote, ["branch", "--list", "cancelled"]), "");
		assert.match(
			JSON.stringify(session.messages.at(-1)),
			/Cancelled before handoff/,
		);

		await t.test(
			"chat fallback settles without continuing or handing off the push",
			async () => {
				const head = await g("rev-parse", "HEAD");
				const beforeStatus = await g("status", "--porcelain");
				const beforeNotices = notifications.length;
				const blocked =
					"No in-scope fix; a new configuration override needs approval and ask_user is unavailable.";
				const question =
					"Review stopped with one unresolved finding. Should I add a configuration override?";
				peer.setResponses([
					verdict({
						...body,
						body: "The fixed value cannot serve callers that need another default.",
					}),
					reply(
						JSON.stringify(
							message("REVIEWER_RESPONSE", 1, {
								items: [
									{
										id,
										decision: "confirm",
										evidence: "All callers share a single fixed value.",
									},
								],
							}),
						),
					),
				]);
				const responses: Parameters<typeof primary.setResponses>[0] = [
					call("bash", {
						command: "git push origin HEAD:refs/heads/scope-approval",
					}),
					exchange({}),
					exchange(
						message("AUTHOR_RESPONSE", 1, {
							items: [
								{
									id,
									decision: "accept",
									evidence: {
										checked: "Compared value:1 with the caller requirements.",
										establishes:
											"Supporting the other default requires new configuration behavior.",
										question: null,
									},
								},
							],
						}),
					),
					(ctx) => {
						assert.doesNotMatch(JSON.stringify(ctx), /"name":"ask_user"/);
						assert.match(
							JSON.stringify(ctx.messages.at(-1)),
							/submit FIX_RESULT and wait for the review to end before asking in chat/,
						);
						return exchange(
							message("FIX_RESULT", 1, {
								head,
								items: [{ id, status: "failed", evidence: blocked }],
							}),
						);
					},
					(ctx) => {
						const result = JSON.stringify(ctx.messages.at(-1));
						assert.match(result, /REVIEW_FAILED.*Failed remediation/);
						assert.doesNotMatch(result, /may now run the original git push/);
						return reply(question);
					},
				];
				primary.setResponses(responses);
				const beforePrimary = primary.state.callCount;
				const beforePeer = peer.state.callCount;
				const trace: string[] = [];
				settleTrace = trace;
				try {
					await session.prompt("Review and push without expanding scope");
				} finally {
					settleTrace = undefined;
				}
				assert.deepEqual(trace, [
					"before: completed, false, 0",
					"settled: aborted=false",
				]);
				assert.equal(primary.state.callCount, beforePrimary + responses.length);
				assert.equal(peer.state.callCount, beforePeer + 2);
				assert.ok(JSON.stringify(session.messages.at(-1)).includes(question));
				assert.match(
					notifications.at(-1) ?? "",
					/Peer review failed · Failed remediation/,
				);
				assert.doesNotMatch(
					notifications.slice(beforeNotices).join("\n"),
					/may now run the original git push/,
				);
				assert.equal(
					await git(remote, ["branch", "--list", "scope-approval"]),
					"",
				);
				assert.equal(await g("rev-parse", "HEAD"), head);
				assert.equal(await g("status", "--porcelain"), beforeStatus);
			},
		);

		// Declining a suggestion preserves staged edits and the reviewed tip.
		assert.equal(await g("status", "--porcelain"), status);
		await writeFile(
			join(work, "cleanup-example.txt"),
			"keep fixture row\nkeep fixture row\n",
		);
		await g("add", "cleanup-example.txt");
		await g(
			"commit",
			"--only",
			"-m",
			"Add duplicate fixture row",
			"--",
			"cleanup-example.txt",
		);
		const advisoryTip = await g("rev-parse", "HEAD");
		await writeFile(join(work, "cleanup-example.txt"), "keep fixture row\n");
		await g("add", "cleanup-example.txt");
		const advisoryStatus = await g("status", "--porcelain");
		const advisoryPush = call("bash", {
			command: "git push origin HEAD:refs/heads/advisory",
		});
		const cleanupReview = (ctx: TranscriptContext) => {
			assert.match(JSON.stringify(ctx), /Advisory simplification review/i);
			return reply(
				JSON.stringify({
					suggestions: [
						{
							category: "unneeded-code",
							title: "Drop the duplicate fixture row",
							file: "cleanup-example.txt",
							line: 2,
							evidence:
								"The first fixture row already contains the same value.",
							change: "Keep the first fixture row only.",
						},
					],
				}),
			);
		};
		peer.setResponses([verdict(), cleanupReview]);
		primary.setResponses([
			advisoryPush,
			exchange({}),
			async (ctx) => {
				assert.equal(await git(remote, ["branch", "--list", "advisory"]), "");
				const text = JSON.stringify(ctx.messages.at(-1));
				assert.match(text, /SIMPLIFICATION_REQUEST/);
				assert.match(text, /Drop the duplicate fixture row/);
				assert.doesNotMatch(text, /may now run the original git push/);
				return exchange(
					message("SIMPLIFICATION_RESULT", 1, {
						head: advisoryTip,
						items: [
							{
								id: "S1",
								status: "declined",
								evidence:
									"The same file has a staged change that must be left alone.",
							},
						],
					}),
				);
			},
			(ctx) => {
				const text = JSON.stringify(ctx.messages.at(-1));
				assert.match(text, /REVIEW_COMPLETED/);
				assert.match(text, /may now run the original git push/);
				return advisoryPush;
			},
			reply("Pushed the reviewed commit after declining the suggestion."),
		]);
		const beforeAdvisory = peer.state.callCount;
		await session.prompt("Push the reviewed changes");
		assert.equal(await g("rev-parse", "HEAD"), advisoryTip);
		assert.equal(
			await git(remote, ["rev-parse", "refs/heads/advisory"]),
			advisoryTip,
		);
		assert.equal(peer.state.callCount, beforeAdvisory + 2);
		assert.match(notifications.at(-1) ?? "", /1 simplification suggestion/);
		assert.equal(await g("status", "--porcelain"), advisoryStatus);
		assert.equal(await g("show", ":cleanup-example.txt"), "keep fixture row");
		await g("restore", "--staged", "--worktree", "--", "cleanup-example.txt");
		assert.equal(await g("status", "--porcelain"), status);

		// A clean linked worktree can still have an operator merge in progress.
		const mergeWork = join(dir, "cleanup merge worktree");
		await g("worktree", "add", "-b", "cleanup-merge", mergeWork, advisoryTip);
		const mergeSide = await g(
			"commit-tree",
			`${advisoryTip}^{tree}`,
			"-p",
			advisoryTip,
			"-m",
			"Empty side for pending merge",
		);
		const mergeGit = (...args: string[]) => git(mergeWork, args);
		await mergeGit("merge", "--no-ff", "--no-commit", mergeSide);
		assert.equal(await mergeGit("status", "--porcelain"), "");
		const mergePush = call("bash", {
			command: `git -C "${mergeWork.replaceAll("\\", "/")}" push origin HEAD:refs/heads/cleanup-merge`,
		});
		peer.setResponses([verdict(), cleanupReview]);
		primary.setResponses([
			mergePush,
			exchange({}),
			(ctx) => {
				const text = JSON.stringify(ctx.messages.at(-1));
				assert.match(text, /REVIEW_COMPLETED/);
				assert.match(
					text,
					/simplificationReport.*declined.*A Git operation is in progress/,
				);
				assert.doesNotMatch(text, /SIMPLIFICATION_REQUEST/);
				assert.match(text, /may now run the original git push/);
				return mergePush;
			},
			reply(
				"Pushed the already-reviewed tip without touching the pending merge.",
			),
		]);
		await session.prompt("Review and push the linked worktree");
		assert.equal(
			await git(remote, ["rev-parse", "refs/heads/cleanup-merge"]),
			advisoryTip,
		);
		assert.equal(await mergeGit("rev-parse", "HEAD"), advisoryTip);
		assert.equal(await mergeGit("rev-parse", "MERGE_HEAD"), mergeSide);
		assert.equal(await mergeGit("status", "--porcelain"), "");
		await mergeGit("merge", "--abort");
		await g("worktree", "remove", mergeWork);

		const cleanupPush = call("bash", {
			command: "git push origin HEAD:refs/heads/cleanup-applied",
		});
		let cleanupTip = "";
		peer.setResponses([
			verdict(),
			cleanupReview,
			(ctx) => {
				assert.match(
					JSON.stringify(ctx.messages.at(-1)),
					new RegExp(cleanupTip),
				);
				assert.doesNotMatch(
					JSON.stringify(ctx.messages),
					/Drop the duplicate fixture row/,
				);
				return call("review_diff", { path: "cleanup-example.txt" });
			},
			(ctx) => {
				assert.match(JSON.stringify(ctx.messages.at(-1)), /\+keep fixture row/);
				assert.equal(
					JSON.stringify(ctx.messages.at(-1)).match(/\+keep fixture row/g)
						?.length,
					1,
				);
				return verdict();
			},
		]);
		primary.setResponses([
			cleanupPush,
			exchange({}),
			async (ctx) => {
				const text = JSON.stringify(ctx.messages.at(-1));
				assert.match(text, /SIMPLIFICATION_REQUEST/);
				assert.doesNotMatch(text, /may now run the original git push/);
				await writeFile(
					join(work, "cleanup-example.txt"),
					"keep fixture row\n",
				);
				await g(
					"commit",
					"--only",
					"-m",
					"Simplify fixture",
					"--",
					"cleanup-example.txt",
				);
				cleanupTip = await g("rev-parse", "HEAD");
				return exchange(
					message("SIMPLIFICATION_RESULT", 1, {
						head: cleanupTip,
						items: [
							{
								id: "S1",
								status: "applied",
								evidence:
									"The committed fixture now has one row instead of two.",
							},
						],
					}),
				);
			},
			async (ctx) => {
				const text = JSON.stringify(ctx.messages.at(-1));
				assert.match(text, /fresh correctness round 2/);
				assert.doesNotMatch(text, /may now run the original git push/);
				assert.equal(
					await git(remote, ["branch", "--list", "cleanup-applied"]),
					"",
				);
				return exchange({});
			},
			(ctx) => {
				const text = JSON.stringify(ctx.messages.at(-1));
				assert.match(text, /REVIEW_COMPLETED/);
				assert.match(text, /may now run the original git push/);
				assert.ok(text.includes(cleanupTip));
				return cleanupPush;
			},
			reply("Pushed after reviewing the committed cleanup."),
		]);
		const beforeCleanup = peer.state.callCount;
		await session.prompt("Apply useful simplifications before pushing");
		assert.equal(peer.state.callCount, beforeCleanup + 4);
		assert.equal(
			await git(remote, ["rev-parse", "refs/heads/cleanup-applied"]),
			cleanupTip,
		);
		assert.equal(await g("status", "--porcelain"), status);

		const approveWithoutPushing = async (pushCall: ReturnType<typeof call>) => {
			peer.setResponses([verdict(), noSuggestions]);
			primary.setResponses([
				pushCall,
				exchange({}),
				(ctx) => {
					assert.match(
						JSON.stringify(ctx.messages.at(-1)),
						/may now run the original git push/,
					);
					return reply("Ready, but not pushing yet.");
				},
			]);
			await session.prompt("Start pre-push review but stop after approval");
		};
		const revokedPush = call("bash", {
			command: "git push origin HEAD:refs/heads/revoked",
		});
		await approveWithoutPushing(revokedPush);
		peer.setResponses([
			reply("", { stopReason: "error", errorMessage: "Fixture review failed" }),
		]);
		primary.setResponses([
			call("peer_review", {}),
			exchange({}),
			reply("New review failed."),
		]);
		await session.prompt("Reassess the same branch before I push");
		assert.match(notifications.at(-1) ?? "", /Peer review failed/);
		primary.setResponses([
			revokedPush,
			async (ctx) => {
				assert.match(
					JSON.stringify(ctx.messages.at(-1)),
					/Push deferred for peer review/,
				);
				assert.equal(await git(remote, ["branch", "--list", "revoked"]), "");
				return exchange({});
			},
			revokedPush,
			reply("Pushed after fresh approval."),
		]);
		peer.setResponses([verdict(), noSuggestions]);
		await session.prompt("Push after fresh review");
		assert.equal(
			await git(remote, ["rev-parse", "refs/heads/revoked"]),
			cleanupTip,
		);

		await approveWithoutPushing(revokedPush);
		primary.setResponses([
			call("peer_review", {}),
			reply("Stopped during setup."),
		]);
		await cancelDuringCheckoutLookup(
			"Reassess again, then cancel during checkout discovery",
		);
		assert.match(notifications.at(-1) ?? "", /Cancelled by operator/);
		primary.setResponses([
			revokedPush,
			(ctx) => {
				assert.match(
					JSON.stringify(ctx.messages.at(-1)),
					/Push deferred for peer review/,
				);
				return exchange({});
			},
			revokedPush,
			reply("Approved again and pushed."),
		]);
		peer.setResponses([verdict()]);
		await session.prompt("Verify cancellation revoked the old approval");

		const disabledPush = call("bash", {
			command: "git push origin HEAD:refs/heads/disabled",
		});
		await approveWithoutPushing(disabledPush);
		await save(home, {
			...defaults,
			triggers: { beforePush: false },
			reviewer: { provider: "reviewer", model: "test", thinkingLevel: "off" },
		});
		primary.setResponses([
			call("bash", { command: `${ghStub}${ghPublish}` }),
			(ctx) => {
				assert.match(JSON.stringify(ctx.messages.at(-1)), /gh_fixture_ran/);
				return call("bash", {
					command:
						"git -c core.foo=fixture push origin HEAD:refs/heads/disabled",
				});
			},
			reply("Pushed while review was disabled."),
		]);
		await session.prompt("Push with the trigger disabled");
		assert.equal(
			await git(remote, ["rev-parse", "refs/heads/disabled"]),
			cleanupTip,
		);
		await configure("test");
		primary.setResponses([
			disabledPush,
			(ctx) => {
				assert.match(
					JSON.stringify(ctx.messages.at(-1)),
					/Push deferred for peer review/,
				);
				return exchange({});
			},
			disabledPush,
			reply("Pushed with review enabled again."),
		]);
		peer.setResponses([verdict()]);
		const beforeReenabled = peer.state.callCount;
		await session.prompt("Verify re-enabling requires fresh review");
		assert.equal(peer.state.callCount, beforeReenabled + 1);

		await t.test(
			"a thrown exchange reports earlier fixes as an error without a handoff",
			async () => {
				const file = "exchange-error.txt";
				await writeFile(join(work, file), "wrong\n");
				await g("add", "--", file);
				await g("commit", "--only", "-m", "Add review fixture", "--", file);
				const fixEvidence = "Changed exchange-error.txt to the required value.";
				const noticesBefore = notifications.length;
				peer.setResponses([
					verdict({
						...body,
						code_location: {
							...body.code_location,
							absolute_file_path: join(work, file),
						},
					}),
					reply(
						JSON.stringify(
							message("REVIEWER_RESPONSE", 1, {
								items: [{ id, decision: "confirm", evidence }],
							}),
						),
					),
					reply("Invalid verdict"),
					reply("Still invalid"),
				]);
				primary.setResponses([
					call("bash", {
						command: "git push origin HEAD:refs/heads/exchange-error",
					}),
					exchange({}),
					exchange(
						message("AUTHOR_RESPONSE", 1, {
							items: [{ id, decision: "accept", evidence: authorEvidence }],
						}),
					),
					async () => {
						await writeFile(join(work, file), "right\n");
						await g("commit", "--only", "-m", "Fix review fixture", "--", file);
						return exchange(
							message("FIX_RESULT", 1, {
								head: await g("rev-parse", "HEAD"),
								items: [{ id, status: "fixed", evidence: fixEvidence }],
							}),
						);
					},
					exchange({}),
					(ctx) => {
						const failure = ctx.messages.at(-1);
						assert.ok(failure?.role === "toolResult");
						assert.equal(failure.isError, true);
						const text = JSON.stringify(failure.content);
						assert.match(
							text,
							/REVIEW_FAILED.*Invalid structured reviewer response after correction/,
						);
						assert.match(
							text,
							/fixedChanges.*Changed exchange-error\.txt to the required value/,
						);
						assert.match(text, /Briefly summarize any committed fixes/);
						assert.doesNotMatch(text, /may now run the original git push/);
						return reply(
							"Fixed the fixture, but verification failed and I did not push.",
						);
					},
				]);
				await session.prompt(
					"Push the fixture, reporting any fixes if the review fails",
				);
				assert.match(
					JSON.stringify(session.messages.at(-1)),
					/verification failed/,
				);
				assert.doesNotMatch(
					notifications.slice(noticesBefore).join("\n"),
					/may now run the original git push/,
				);
				assert.equal(
					await git(remote, ["branch", "--list", "exchange-error"]),
					"",
				);
			},
		);
	} finally {
		await session.extensionRunner.emit({
			type: "session_shutdown",
			reason: "quit",
		});
		session.dispose();
	}
	assert.equal(renderPanel(), "", "shutdown dismisses the overlay");
	assert.equal(footerStatus, undefined, "shutdown clears the footer");
});
