import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import {
	ModelRuntime,
	createAgentSession,
	createMcpExtension,
	DefaultResourceLoader,
	SettingsManager,
	SessionManager,
} from "@earendil-works/pi-coding-agent";
import {
	fauxProvider,
	fauxAssistantMessage as reply,
	fauxToolCall as tool,
} from "@earendil-works/pi-ai/providers/faux";
import extension from "../src/extension.ts";
import { git } from "../src/git.ts";
import { save, defaults } from "../src/config.ts";
import { message } from "../src/protocol.ts";
// Real Pi agent loop, extension runner, hooks, MCP connection, primary shell and git transport. Only model responses are scripted.
await test("native Pi: blocked push → independent MCP investigation → debate in retained sessions → tested fix → fresh round → bare remote", async (t) => {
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
		peer = fauxProvider({ provider: "reviewer", models: [{ id: "test" }] });
	const modelRuntime = await ModelRuntime.create({ refreshOnCreate: false });
	modelRuntime.registerNativeProvider(primary.provider);
	modelRuntime.registerNativeProvider(peer.provider);
	await save(home, {
		...defaults,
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
	const verdict = (found: boolean) =>
		reply(
			JSON.stringify({
				findings: found ? [body] : [],
				overall_correctness: found ? "patch is incorrect" : "patch is correct",
				overall_confidence_score: 1,
				overall_explanation: "Verified the contract.",
			}),
		);
	const evidence = "Inspected value:1 against the requirement";
	const id = "R1F1";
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
			checks.push("skill");
			return call("mcp__docs__lookup", {});
		},
		(ctx) => {
			assert.ok(JSON.stringify(ctx).includes("REQUIREMENT_42"));
			checks.push("mcp");
			return verdict(true);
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
					text.includes("+right"),
			);
			checks.push("fresh");
			return verdict(false);
		},
	]);
	primary.setResponses([
		call("bash", { command: "git push -u origin HEAD:reviewed" }),
		async (ctx) => {
			assert.ok(JSON.stringify(ctx).includes("investigation"));
			assert.equal(await git(remote, ["branch", "--list"]), "");
			return exchange({});
		},
		exchange(
			message("AUTHOR_RESPONSE", 1, {
				items: [{ id, decision: "accept", evidence }],
			}),
		),
		call("bash", {
			command: "echo right > value && git add value && git commit -m fix",
		}),
		call("peer_review_validate", { command: "grep -q right value" }),
		async () =>
			exchange(
				message("FIX_RESULT", 1, {
					head: await g("rev-parse", "HEAD"),
					passed: true,
					validation: "grep returned zero",
					items: [{ id, status: "fixed", evidence }],
				}),
			),
		exchange({}),
		(ctx) => {
			assert.ok(JSON.stringify(ctx).includes("PRIMARY_ONLY"));
			checks.push("primary retained");
			return reply("Finished.");
		},
	]);
	const settingsManager = SettingsManager.inMemory({
		retry: { enabled: false },
	});
	const loader = new DefaultResourceLoader({
		cwd: work,
		agentDir: home,
		settingsManager,
		extensionFactories: [extension, createMcpExtension()],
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
	try {
		await session.bindExtensions({});
		await session.prompt("PRIMARY_ONLY push committed work");
		assert.deepEqual(
			checks,
			["clean", "skill", "mcp", "retained", "fresh", "primary retained"],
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
	} finally {
		await session.extensionRunner.emit({
			type: "session_shutdown",
			reason: "quit",
		});
		session.dispose();
	}
});
