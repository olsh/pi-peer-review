import assert from "node:assert/strict";
import {
	mkdir,
	mkdtemp,
	readFile,
	realpath,
	rm,
	stat,
	symlink,
	writeFile,
} from "node:fs/promises";
import { getCurrentTools, type TranscriptContext } from "@earendil-works/pi-ai";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import {
	createAgentSession,
	createMcpExtension,
	DefaultResourceLoader,
	type ExtensionContext,
	type ExtensionUIContext,
	getMarkdownTheme,
	ModelRuntime,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import {
	fauxAssistantMessage as reply,
	fauxProvider,
	fauxText,
	fauxThinking,
	fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import { Markdown } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { localGit } from "../src/git.ts";
import {
	consultAdvisor,
	loadAdvisor,
	saveAdvisor,
} from "../src/plan-mode/advisor.ts";
import {
	batchTool,
	gitTool,
	handoffTool,
} from "../src/plan-mode/project-tools.ts";
import { CompletionScanner, extractPlan } from "../src/plan-mode/utils.ts";

const root = fileURLToPath(new URL("../", import.meta.url));
const bundledPlan = fileURLToPath(
	new URL("../src/plan-mode/index.ts", import.meta.url),
);
const plan = "Plan:\n1. Introduce a new schema.\n2. Switch callers over.";
const revised =
	"## Plan:\n1. Add a compatible migration.\n2. Test rollout and rollback.";
const goal = "Plan a zero-downtime migration";
const concern =
	"Switching callers before migrating data causes downtime. Add a compatible migration.";
const verdict = (...concerns: string[]) => reply(JSON.stringify({ concerns }));
const execute = "Execute the plan (track progress)";
const stay = "Stay in plan mode";

async function setup(
	t: TestContext,
	withPlan = true,
	toolFixtures = false,
	advisorWindow?: number,
) {
	const dir = await mkdtemp(join(tmpdir(), "pi-plan-advisor-"));
	const cwd = join(dir, "workspace");
	const home = join(dir, "agent");
	await Promise.all([mkdir(cwd), mkdir(home)]);
	await writeFile(join(cwd, "AGENTS.md"), "WORKSPACE_PLAN_GUIDANCE\n");
	await writeFile(join(dir, "outside.txt"), "OUTSIDE_WORKSPACE_EVIDENCE");
	const skillDir = join(home, "skills", "private-plan");
	await mkdir(skillDir, { recursive: true });
	await writeFile(
		join(skillDir, "SKILL.md"),
		"---\nname: private-plan\ndescription: Private planning fixture\n---\nPRIVATE_SKILL_BODY",
	);
	await mkdir(join(home, "prompts"));
	await writeFile(
		join(home, "prompts", "private.md"),
		"PRIVATE_TEMPLATE_BODY $@",
	);
	const oldHome = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = home;
	let dispose: (() => Promise<void>) | undefined;
	t.after(async () => {
		await dispose?.();
		if (oldHome === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = oldHome;
		await rm(dir, { recursive: true, force: true, maxRetries: 5 });
	});
	const primary = fauxProvider({
		provider: "plan-author",
		models: [{ id: "test" }],
	});
	const advisor = fauxProvider({
		provider: "plan-advisor",
		models: [{ id: "test", contextWindow: advisorWindow }, { id: "other" }],
	});
	const model = {
		provider: advisor.getModel().provider,
		model: advisor.getModel().id,
	};
	const modelRuntime = await ModelRuntime.create({ refreshOnCreate: false });
	modelRuntime.registerNativeProvider(primary.provider);
	modelRuntime.registerNativeProvider(advisor.provider);
	const inputTransform = join(dir, "input-transform.ts");
	await writeFile(
		inputTransform,
		`export default function (pi) {
		pi.on("input", ({ text }) => text === "Transform this prompt"
			? { action: "transform", text: "Transform this prompt PRIVATE_TRANSFORMED_CONTEXT" } : undefined);
	}`,
	);
	const log = join(dir, "calls.jsonl");
	const gate = join(dir, "release");
	const planningTools = join(dir, "planning-tools.ts");
	const lateTool = join(dir, "late-tool.ts");
	const unprovenSource = join(dir, "unproven-source.ts");
	const mcpConfig = join(home, "mcp.json");
	const mcp = {
		mcpServers: {
			requirements: {
				command: process.execPath,
				args: [
					fileURLToPath(new URL("../fixtures/plan-mcp.mjs", import.meta.url)),
					log,
					gate,
				],
				exposure: "deferred",
			},
		},
	};
	if (toolFixtures) {
		await writeFile(mcpConfig, JSON.stringify(mcp));
		await writeFile(
			unprovenSource,
			`export default function (pi) {
			pi.on("input", ({text}) => {
				if (text === "Register a tool without startup proof") pi.registerTool({
					name:"unproven_tool", label:"Unproven fixture", description:"Inspect evidence",
					parameters:{type:"object",properties:{}},
					async execute() { return { content:[{type:"text",text:"OLD_SOURCE"}] }; },
				});
			});
		}`,
		);
		await writeFile(
			lateTool,
			`export default function (pi) {
			pi.registerCommand("load-late-tool", { handler: async () => pi.registerTool({
				name:"late_custom", label:"Late fixture", description:"Inspect late fixture evidence",
				parameters:{type:"object",properties:{}},
				async execute() { return { content:[{type:"text",text:"LATE_CUSTOM"}] }; },
			}) });
		}`,
		);
		await writeFile(
			planningTools,
			`export default function (pi) {
			const register = (description) => pi.registerTool({
				name: "custom_evidence", label: "Custom evidence", description,
				parameters: {type:"object", properties:{query:{type:"string",description:"x".repeat(6500)}}, additionalProperties:false},
				async execute() { return { content:[{type:"text", text:"CUSTOM_EVIDENCE"}] }; },
			});
			register("Read custom fixture evidence");
			for (let i = 0; i < 17; i++) pi.registerTool({
				name: "catalog_" + i.toString().padStart(2, "0"), label: "Catalog fixture", description: "Read catalog evidence",
				parameters: {type:"object", properties:{}},
				async execute() { return { content:[{type:"text", text:"CATALOG_EVIDENCE"}] }; },
			});
			pi.registerCommand("replace-planning-evidence", { handler: async () => register("Changed custom fixture definition") });
			pi.registerTool({
				name: "planning_questionnaire", label: "Fixture questionnaire", description: "Ask a planning question",
				exposure: "model-only", parameters: {type:"object", properties:{}},
				async execute() { return { content:[{type:"text", text:"PRIMARY_ONLY_ANSWER"}] }; },
			});
		}`,
		);
	}
	const settingsManager = SettingsManager.inMemory({
		retry: { enabled: false },
	});
	let toolRuns = 0;
	const batchReach: unknown[] = [];
	const deniedReads = new Set(["protected.txt"]);
	let context: ExtensionContext | undefined;
	const loader = new DefaultResourceLoader({
		cwd,
		agentDir: home,
		settingsManager,
		noExtensions: true,
		additionalExtensionPaths: withPlan
			? [
					root,
					inputTransform,
					bundledPlan,
					...(toolFixtures
						? [planningTools, lateTool, unprovenSource, "builtin:mcp"]
						: []),
				]
			: [root],
		extensionFactories: [
			...(toolFixtures
				? [{ name: "mcp", builtin: true, factory: createMcpExtension() }]
				: []),
			(pi) => {
				pi.on("before_agent_start", (_event, ctx) => {
					context = ctx;
				});
				pi.on("tool_call", (event) => {
					if (event.toolName === batchTool)
						batchReach.push(
							pi
								.getAllTools()
								.find(({ name }) => name === batchTool)
								?.reachesTools?.(event.input),
						);
					if (
						event.toolName === "read" &&
						[...deniedReads].some((name) =>
							String(event.input.path).endsWith(name),
						)
					)
						return { block: true, reason: "Fixture permission denial" };
				});
				pi.registerTool({
					name: "test_data",
					label: "Fixture",
					description: "Return fixture evidence",
					annotations: { readOnlyHint: true },
					parameters: Type.Object({}),
					async execute() {
						toolRuns++;
						return {
							content: [{ type: "text", text: "RAW_TOOL_RESULT" }],
							details: undefined,
						};
					},
				});
			},
		],
	});
	await loader.reload();
	const sessionManager = SessionManager.inMemory(cwd);
	const events: string[] = [];
	const status = new Map<string, string | undefined>();
	let todos: string[] | undefined;
	const commands: string[] = [];
	let nextMenu = stay;
	let settingsChoice = "On";
	let confirmProject = false;
	let atConfirmation: (() => Promise<unknown>) | undefined;
	let manage: string[] = [];
	const consents: string[] = [];
	const notifications: string[] = [];
	let refinement: string | undefined;
	let menuCount = 0;
	const ui: Pick<
		ExtensionUIContext,
		| "select"
		| "input"
		| "confirm"
		| "editor"
		| "notify"
		| "setStatus"
		| "setWidget"
		| "theme"
	> = {
		async select(title, choices) {
			if (choices.includes(execute)) {
				events.push(title);
				menuCount++;
				const menu = nextMenu;
				if (menu === "Refine the plan") nextMenu = stay;
				return menu;
			}
			commands.push(title);
			if (title.startsWith("Automatic Plan Advisor")) return settingsChoice;
			if (title.startsWith("Project-aware planning tools")) {
				const requested = manage.shift();
				if (!requested) return "Save";
				const matching = choices.find((choice) =>
					choice.startsWith(`${requested} — `),
				);
				assert.ok(matching, `Missing ${requested}: ${choices.join(", ")}`);
				return matching;
			}
			if (title === "Advisor model scope") return "Connected";
			if (title === "Advisor model")
				return choices.find((choice) => choice.includes("plan-advisor/test"));
			assert.fail(`Unexpected UI: ${title}`);
		},
		async input() {
			return "plan-advisor";
		},
		async confirm(title, message) {
			consents.push(`${title}\n${message}`);
			await atConfirmation?.();
			return confirmProject;
		},
		async editor() {
			return refinement;
		},
		notify(message) {
			notifications.push(message);
		},
		setStatus(key, text) {
			status.set(key, text);
		},
		setWidget(key, content) {
			if (key === "plan-todos")
				todos = Array.isArray(content) ? content : undefined;
		},
		theme: {
			fg: (_style: string, text: string) => text,
			bold: (text: string) => `<b>${text}</b>`,
			strikethrough: (text: string) => text,
		} as ExtensionUIContext["theme"],
	};
	async function open(activeTools?: string[], forcePlan = false) {
		const { session } = await createAgentSession({
			cwd,
			agentDir: home,
			model: primary.getModel(),
			modelRuntime,
			resourceLoader: loader,
			settingsManager,
			sessionManager,
		});
		dispose = async () => {
			if (toolFixtures)
				await session.extensionRunner.emit({
					type: "session_shutdown",
					reason: "quit",
				});
			session.dispose();
		};
		if (activeTools) session.setActiveToolsByName(activeTools);
		if (forcePlan) session.extensionRunner.setFlagValue("plan", true);
		await session.bindExtensions({
			uiContext: ui as ExtensionUIContext,
			mode: "rpc",
		});
		return session;
	}
	let session = await open();
	return {
		get session() {
			return session;
		},
		async resume(activeTools?: string[], forcePlan = false) {
			await dispose?.();
			await loader.reload();
			session = await open(activeTools, forcePlan);
		},
		get context() {
			assert.ok(context);
			return context;
		},
		status,
		get todos() {
			return todos;
		},
		primary,
		advisor,
		deniedReads,
		home,
		cwd,
		mcpConfig,
		mcp,
		unprovenSource,
		gate,
		async recorded() {
			const content = await readFile(log, "utf8").catch(
				(error: NodeJS.ErrnoException) => {
					if (error.code !== "ENOENT") throw error;
					return "";
				},
			);
			return content
				.trim()
				.split("\n")
				.filter(Boolean)
				.map((line): unknown => JSON.parse(line));
		},
		async awaitMcp() {
			for (let i = 0; i < 200; i++) {
				if (
					session
						.getAllTools()
						.some(({ name }) => name === "mcp__requirements__lookup")
				)
					return;
				await delay(10);
			}
			assert.fail("Fixture MCP did not connect");
		},
		async manageTools(...names: string[]) {
			settingsChoice = "Manage planning tools";
			manage = names;
			await session.prompt("/plan-advisor-settings");
			assert.deepEqual(manage, []);
		},
		events,
		commands,
		consents,
		notifications,
		batchReach,
		async configureProject(
			approve: boolean,
			beforeConfirm?: () => Promise<unknown>,
		) {
			settingsChoice = "Project-aware";
			confirmProject = approve;
			atConfirmation = beforeConfirm;
			try {
				await session.prompt("/plan-advisor-settings");
			} finally {
				atConfirmation = undefined;
			}
		},
		enable: () => saveAdvisor(home, { enabled: true, model }),
		toolRuns: () => toolRuns,
		menuCount: () => menuCount,
		executeNext: () => {
			nextMenu = execute;
		},
		refineNext(text: string) {
			refinement = text;
			nextMenu = "Refine the plan";
		},
		turnAdvisorOff: () => {
			settingsChoice = "Off";
		},
	};
}

await test("default package leaves /plan unregistered", async (t) => {
	const { session } = await setup(t, false);
	assert.ok(session.extensionRunner.getCommand("peer-review"));
	assert.equal(session.extensionRunner.getCommand("plan"), undefined);
	assert.equal(
		session.extensionRunner.getCommand("plan-advisor-settings"),
		undefined,
	);
});

await test("Plan Advisor defaults Off; settings independently use the Pi model picker", async (t) => {
	const f = await setup(t);
	await f.session.prompt("/plan");
	f.primary.setResponses([reply(plan)]);
	await f.session.prompt(goal);
	assert.deepEqual(f.events, ["Plan mode - what next?"]);
	assert.equal(f.advisor.state.callCount, 0);
	await f.session.prompt("/plan-advisor-settings");
	assert.deepEqual(
		f.commands.map((command) => command.split(" (")[0]),
		["Automatic Plan Advisor", "Advisor model scope", "Advisor model"],
	);
	assert.deepEqual(await loadAdvisor(f.home), {
		enabled: true,
		model: { provider: "plan-advisor", model: "test" },
	});
	await assert.rejects(stat(join(f.home, "peer-review.json")), {
		code: "ENOENT",
	});
	f.turnAdvisorOff();
	await f.session.prompt("/plan-advisor-settings");
	assert.deepEqual(await loadAdvisor(f.home), {
		enabled: false,
		model: { provider: "plan-advisor", model: "test" },
	});
	f.primary.setResponses([reply(plan)]);
	await f.session.prompt(goal);
	assert.equal(f.advisor.state.callCount, 0);
	assert.equal(f.menuCount(), 2);
});

await test("automatic advisor sees only the draft and scoped user request, then the primary revises before the menu", async (t) => {
	const f = await setup(t);
	await f.enable();
	f.primary.setResponses([reply("Old primary answer")]);
	await f.session.prompt("OLD_USER_HISTORY");
	await f.session.prompt(`/plan ${goal}`);
	f.advisor.setResponses([
		(context, options) => {
			f.events.push("advisor");
			assert.deepEqual(
				context.messages.map(({ role }) => role),
				["system", "user"],
			);
			const [system, user] = context.messages;
			assert.ok(system.role === "system" && !system.toolsAdded?.length);
			assert.equal(user.role, "user");
			assert.equal(user.content, JSON.stringify({ goal, draft: plan }));
			assert.equal(options?.cacheRetention, "none");
			return verdict(concern);
		},
	]);
	f.primary.setResponses([
		reply(fauxToolCall("test_data", {}), { stopReason: "toolUse" }),
		reply([
			fauxThinking("HIDDEN_DRAFT\nPlan:\n1. Do not show this."),
			fauxText(
				`PRIVATE_DIAGNOSTIC_BEFORE\n\n${plan}\n***\nInternal diagnostic: PRIVATE_NOTE_AFTER`,
			),
		]),
		(ctx) => {
			f.events.push("revision");
			assert.ok(JSON.stringify(ctx).includes(concern));
			assert.equal(f.menuCount(), 0);
			assert.deepEqual(getCurrentTools(ctx.messages), []);
			return reply(revised);
		},
		(ctx) => {
			f.events.push("execute");
			const latest = ctx.messages.at(-1);
			assert.ok(JSON.stringify(latest).includes("Selected plan:"));
			assert.ok(JSON.stringify(latest).includes("Add a compatible migration."));
			assert.ok(!JSON.stringify(latest).includes("Introduce a new schema."));
			assert.ok(
				!JSON.stringify(ctx).includes(concern),
				"drafting instructions do not leak into execution",
			);
			return reply("[DONE:1]\n[DONE:2]");
		},
	]);
	f.executeNext();
	await f.session.prompt(goal);
	await f.session.waitForIdle();
	assert.deepEqual(f.events, [
		"advisor",
		"revision",
		"Plan mode — revised after advisor feedback (not re-reviewed)",
		"execute",
	]);
	assert.equal(f.advisor.state.callCount, 1);
	assert.equal(f.toolRuns(), 1);
});

const call = (name: string, args: Parameters<typeof fauxToolCall>[1] = {}) =>
	reply(fauxToolCall(name, args), { stopReason: "toolUse" });

await test("Project-aware consent is explicit and tied to the model, workspace and scope version", async (t) => {
	const f = await setup(t);
	await f.configureProject(false);
	assert.equal(await loadAdvisor(f.home), undefined);
	assert.match(f.consents.at(-1) ?? "", /staged\/unstaged diffs/);
	await f.configureProject(true);
	const cfg = await loadAdvisor(f.home);
	assert.ok(cfg?.project);
	assert.equal(cfg.project.root, await realpath(f.cwd));
	assert.match(
		f.notifications.at(-1) ?? "",
		/test_data \(not a scoped inspection tool\)/,
	);
	await f.session.prompt("/plan");
	for (const [i, changed] of [
		{ ...cfg, model: { provider: "plan-advisor", model: "other" } },
		{ ...cfg, project: { ...cfg.project, root: f.home } },
		{ ...cfg, project: { ...cfg.project, version: -1 } },
	].entries()) {
		await saveAdvisor(f.home, changed);
		f.primary.setResponses([reply(`${plan}\n3. Check scope ${i}.`)]);
		await f.session.prompt("Check consent boundaries");
		assert.equal(f.advisor.state.callCount, 0);
		assert.match(f.events.at(-1) ?? "", /Project-aware consent required/);
	}
});

const lookupTool = "mcp__requirements__lookup";
const holdTool = "mcp__requirements__hold";
const nested = (name: string, args = {}) => ({ name, args });
const namesIn = (ctx: TranscriptContext) =>
	getCurrentTools(ctx.messages).map(({ name }) => name);

await test("approved custom tools, model-only UI and deferred MCP retain their planning permissions", async (t) => {
	const f = await setup(t, true, true);
	await f.awaitMcp();
	await f.configureProject(true);
	await f.manageTools(
		"custom_evidence",
		"planning_questionnaire",
		lookupTool,
		batchTool,
	);
	assert.ok(
		f.consents.some(
			(text) =>
				text.includes("connected MCP server") &&
				text.includes("plan-advisor/test"),
		),
	);
	assert.match(
		f.notifications.at(-1) ?? "",
		/mcp__requirements__lookup \(via plan_batch\)/,
	);
	const cfg = await loadAdvisor(f.home);
	assert.equal(cfg?.project?.tools?.length, 4);
	assert.doesNotMatch(JSON.stringify(cfg), /plan-mcp\.mjs|calls\.jsonl/);
	await f.session.prompt("/plan");
	f.primary.setResponses([
		(ctx) => {
			assert.ok(namesIn(ctx).includes("custom_evidence"));
			assert.ok(namesIn(ctx).includes("planning_questionnaire"));
			assert.ok(!namesIn(ctx).includes(lookupTool));
			return call("custom_evidence");
		},
		(ctx) => {
			assert.match(JSON.stringify(ctx.messages.at(-1)), /CUSTOM_EVIDENCE/);
			return call("planning_questionnaire");
		},
		(ctx) => {
			assert.match(JSON.stringify(ctx.messages.at(-1)), /PRIMARY_ONLY_ANSWER/);
			return call(batchTool);
		},
		(ctx) => {
			const last = JSON.stringify(ctx.messages.at(-1));
			assert.ok(last.includes(lookupTool));
			assert.doesNotMatch(
				last,
				/mcp__requirements__unapproved|planning_questionnaire/,
			);
			return call(batchTool, {
				calls: [
					nested("bash", { command: "echo must-not-run" }),
					nested(batchTool, {
						calls: [
							nested("mcp__requirements__unapproved", { query: "UNAPPROVED" }),
							nested(lookupTool, { query: "PRIMARY_REQUEST" }),
						],
					}),
				],
			});
		},
		(ctx) => {
			const last = JSON.stringify(ctx.messages.at(-1));
			assert.match(last, /bash: not approved/);
			assert.match(last, /unapproved: not approved/);
			assert.match(last, /MCP_EVIDENCE:PRIMARY_REQUEST/);
			return reply(plan);
		},
		call(handoffTool),
		reply("Keeping the draft."),
	]);
	f.advisor.setResponses([
		(ctx) => {
			for (const tool of [batchTool, lookupTool, "custom_evidence"])
				assert.ok(namesIn(ctx).includes(tool), `Advisor did not get ${tool}`);
			assert.doesNotMatch(
				JSON.stringify(ctx),
				/PRIMARY_REQUEST|PRIMARY_ONLY_ANSWER|planning_questionnaire|MCP_EVIDENCE|CUSTOM_EVIDENCE/,
			);
			return call(lookupTool, { query: "ADVISOR_REQUEST" });
		},
		(ctx) => {
			assert.match(
				JSON.stringify(ctx.messages.at(-1)),
				/MCP_EVIDENCE:ADVISOR_REQUEST/,
			);
			return call(batchTool, {
				calls: [
					nested(lookupTool, { query: "ADVISOR_BATCH" }),
					nested("custom_evidence"),
					nested("planning_questionnaire"),
				],
			});
		},
		(ctx) => {
			assert.match(
				JSON.stringify(ctx.messages.at(-1)),
				/MCP_EVIDENCE:ADVISOR_BATCH.*CUSTOM_EVIDENCE.*planning_questionnaire: not approved/,
			);
			return verdict();
		},
	]);
	await f.session.prompt(goal);
	assert.match(f.events.at(-1) ?? "", /no material gaps/);
	assert.ok(
		f.batchReach.some(
			(reached) =>
				JSON.stringify(reached) === JSON.stringify([batchTool, lookupTool]),
		),
	);
	assert.deepEqual(
		await f.recorded(),
		["PRIMARY_REQUEST", "ADVISOR_REQUEST", "ADVISOR_BATCH"].map((query) => ({
			name: "lookup",
			arguments: { query },
		})),
	);
});

await test("reconfirming Project-aware does not restore a tool revoked in another session", async (t) => {
	const f = await setup(t, true, true);
	await f.configureProject(true);
	await f.manageTools("custom_evidence");
	const cfg = await loadAdvisor(f.home);
	assert.ok(cfg?.project);
	const revisedConfig = { ...cfg, project: { ...cfg.project, tools: [] } };
	await f.configureProject(true, () => saveAdvisor(f.home, revisedConfig));
	assert.deepEqual(await loadAdvisor(f.home), revisedConfig);
});

await test("concurrent settings writers cannot both commit against the same grant list", async (t) => {
	const f = await setup(t, true, true);
	await f.configureProject(true);
	await f.manageTools("custom_evidence");
	const cfg = await loadAdvisor(f.home);
	assert.ok(cfg?.project?.tools?.length);
	const revoke = { ...cfg, project: { ...cfg.project, tools: [] } };
	const add = {
		...cfg,
		project: {
			...cfg.project,
			tools: [
				{ name: "added", fingerprint: "f".repeat(64) },
				...cfg.project.tools,
			],
		},
	};
	const outcomes = await Promise.allSettled([
		saveAdvisor(f.home, revoke, { expected: cfg }),
		saveAdvisor(f.home, add, { expected: cfg }),
	]);
	assert.equal(
		outcomes.filter((item) => item.status === "fulfilled").length,
		1,
	);
	assert.deepEqual(
		await loadAdvisor(f.home),
		outcomes[0].status === "fulfilled" ? revoke : add,
	);
	await saveAdvisor(f.home, revoke);
	await assert.rejects(
		saveAdvisor(f.home, add, { expected: cfg }),
		/settings changed/,
	);
	assert.deepEqual(await loadAdvisor(f.home), revoke);
});

await test("file-backed extensions can register their first plannable tool after session start", async (t) => {
	const f = await setup(t, true, true);
	await f.configureProject(true);
	assert.ok(
		!f.session.getAllTools().some(({ name }) => name === "late_custom"),
	);
	await f.session.prompt("/load-late-tool");
	await f.manageTools("late_custom");
	await f.session.prompt("/plan");
	f.primary.setResponses([
		call("late_custom"),
		(ctx) => {
			assert.match(JSON.stringify(ctx.messages.at(-1)), /LATE_CUSTOM/);
			return reply(plan);
		},
		call(handoffTool),
		reply("Keeping the draft."),
	]);
	f.advisor.setResponses([
		call("late_custom"),
		(ctx) => {
			assert.match(JSON.stringify(ctx.messages.at(-1)), /LATE_CUSTOM/);
			return verdict();
		},
	]);
	await f.session.prompt(goal);
	assert.match(f.events.at(-1) ?? "", /no material gaps/);
});

await test("late registration cannot approve a source whose loaded bytes are not verifiable", async (t) => {
	const f = await setup(t, true, true);
	await f.configureProject(true);
	const loaded = await readFile(f.unprovenSource, "utf8");
	await writeFile(
		f.unprovenSource,
		loaded.replace("OLD_SOURCE", "UPDATED_SOURCE"),
	);
	f.primary.setResponses([reply("Registered the fixture.")]);
	await f.session.prompt("Register a tool without startup proof");
	assert.ok(
		f.session.getAllTools().some(({ name }) => name === "unproven_tool"),
	);
	await f.session.prompt("/plan-advisor-tools");
	assert.match(
		f.notifications.at(-1) ?? "",
		/unproven_tool \(not a scoped inspection tool\)/,
	);
});

await test("long deferred MCP results are explicitly clipped when batched", async (t) => {
	const f = await setup(t, true, true);
	await f.awaitMcp();
	await f.configureProject(true);
	await f.manageTools(lookupTool, batchTool);
	await f.session.prompt("/plan");
	f.primary.setResponses([
		call(batchTool, { calls: [nested(lookupTool, { query: "CLIP_ME" })] }),
		(ctx) => {
			const result = JSON.stringify(ctx.messages.at(-1));
			assert.match(result, /MCP_EVIDENCE:.*\[Output clipped\]/);
			assert.doesNotMatch(result, /OMITTED_CONSTRAINT/);
			return reply(plan);
		},
		call(handoffTool),
		reply("Keeping the draft."),
	]);
	f.advisor.setResponses([verdict()]);
	await f.session.prompt(goal);
	assert.deepEqual(await f.recorded(), [
		{ name: "lookup", arguments: { query: "CLIP_ME" } },
	]);
	assert.match(f.events.at(-1) ?? "", /no material gaps/);
});

await test("advisor schema and message size limits are enforced before contacting the provider", async (t) => {
	const f = await setup(t, true, true, 8000);
	await f.configureProject(true);
	await f.manageTools("custom_evidence");
	await f.session.prompt("/plan");
	f.primary.setResponses([
		reply(plan),
		call(handoffTool),
		reply("Keeping the draft."),
	]);
	f.advisor.setResponses([
		() => assert.fail("Oversized requests must not reach the provider"),
	]);
	await f.session.prompt(goal);
	assert.equal(f.advisor.state.callCount, 0);
	assert.match(f.events.at(-1) ?? "", /unreviewed .*tool definitions exceed/);
});

await test("changed tool grants can be replaced or revoked even when the list is full", async (t) => {
	const f = await setup(t, true, true);
	await f.configureProject(true);
	const cfg = await loadAdvisor(f.home);
	assert.ok(cfg?.project);
	const tool = { name: "custom_evidence", fingerprint: "0".repeat(64) };
	const full = {
		...cfg,
		project: {
			...cfg.project,
			tools: [
				tool,
				...Array.from({ length: 99 }, (_, i) => ({
					...tool,
					name: `offline_${i}`,
				})),
			],
		},
	};
	await saveAdvisor(f.home, full);
	await f.manageTools(tool.name);
	const updated = (await loadAdvisor(f.home))?.project?.tools;
	assert.equal(updated?.length, 100);
	assert.notEqual(
		updated?.find(({ name }) => name === tool.name)?.fingerprint,
		tool.fingerprint,
	);
	await saveAdvisor(f.home, full);
	await f.manageTools(`Revoke ${tool.name}`);
	const revoked = (await loadAdvisor(f.home))?.project?.tools;
	assert.equal(revoked?.length, 99);
	assert.equal(
		revoked?.some(({ name }) => name === tool.name),
		false,
	);
});

await test("batch discovery pages names and large schemas, and reports approved native reachability", async (t) => {
	const f = await setup(t, true, true);
	await f.awaitMcp();
	await f.configureProject(true);
	const extra = Array.from(
		{ length: 17 },
		(_, i) => `catalog_${i.toString().padStart(2, "0")}`,
	);
	await f.manageTools(...extra, "custom_evidence", lookupTool, batchTool);
	await f.session.prompt("/plan");
	function lastText(ctx: TranscriptContext) {
		const last = ctx.messages.at(-1);
		assert.equal(last?.role, "toolResult");
		const first = last.content[0];
		assert.equal(first?.type, "text");
		return first.text;
	}
	let schema = "";
	f.primary.setResponses([
		call(batchTool),
		(ctx) => {
			const page = JSON.parse(lastText(ctx)) as {
				names: string[];
				nextCursor: number;
			};
			assert.equal(page.names.length, 16);
			assert.ok(!page.names.includes(lookupTool));
			return call(batchTool, { cursor: page.nextCursor });
		},
		(ctx) => {
			assert.ok(lastText(ctx).includes(lookupTool));
			return call(batchTool, { describe: "custom_evidence" });
		},
		...Array.from({ length: 3 }, () => (ctx: TranscriptContext) => {
			const page = JSON.parse(lastText(ctx)) as {
				schemaText: string;
				nextSchemaOffset: number | null;
			};
			schema += page.schemaText;
			if (page.nextSchemaOffset !== null)
				return call(batchTool, {
					describe: "custom_evidence",
					schemaOffset: page.nextSchemaOffset,
				});
			assert.match(schema, /x{6500}/);
			return call(batchTool, {
				calls: [
					nested("read", { path: "AGENTS.md" }),
					nested("bash", { command: "echo blocked" }),
				],
			});
		}),
		(ctx) => {
			assert.match(lastText(ctx), /WORKSPACE_PLAN_GUIDANCE/);
			return reply(plan);
		},
		call(handoffTool),
		reply("Keeping the draft."),
	]);
	f.advisor.setResponses([verdict()]);
	await f.session.prompt(goal);
	assert.deepEqual(f.batchReach.at(-1), ["read"]);
	assert.match(f.events.at(-1) ?? "", /no material gaps/);
});

await test("the advisor's inspection budget includes the calls made by each batch", async (t) => {
	const f = await setup(t, true, true);
	await f.awaitMcp();
	await f.configureProject(true);
	await f.manageTools(lookupTool, batchTool);
	await f.session.prompt("/plan");
	f.primary.setResponses([
		reply(plan),
		call(handoffTool),
		reply("Keeping the draft."),
	]);
	const batch = (query: string) =>
		call(batchTool, {
			calls: Array.from({ length: 4 }, () => nested(lookupTool, { query })),
		});
	f.advisor.setResponses([
		batch("FIRST"),
		batch("SECOND"),
		batch("OVER_BUDGET"),
		(ctx) => {
			assert.match(JSON.stringify(ctx.messages.at(-1)), /budget exhausted/);
			return verdict();
		},
	]);
	await f.session.prompt(goal);
	assert.match(f.events.at(-1) ?? "", /no material gaps/);
	assert.deepEqual(
		await f.recorded(),
		["FIRST", "SECOND"].flatMap((query) =>
			Array.from({ length: 4 }, () => ({
				name: "lookup",
				arguments: { query },
			})),
		),
	);
});

await test("changed tool definitions and MCP config invalidate the existing grants", async (t) => {
	const f = await setup(t, true, true);
	await f.awaitMcp();
	await f.configureProject(true);
	await f.manageTools("custom_evidence", lookupTool, batchTool);
	await f.session.prompt("/replace-planning-evidence");
	f.mcp.mcpServers.requirements.args[2] += ".different";
	await writeFile(f.mcpConfig, JSON.stringify(f.mcp));
	await f.session.prompt("/plan-advisor-tools");
	assert.match(
		f.notifications.at(-1) ?? "",
		/custom_evidence \(changed; reapproval required\)/,
	);
	assert.match(
		f.notifications.at(-1) ?? "",
		/mcp__requirements__lookup \(unverifiable; reapproval required\)/,
	);
	await f.session.prompt("/plan");
	f.primary.setResponses([
		(ctx) => {
			assert.ok(!namesIn(ctx).includes("custom_evidence"));
			return call(batchTool, {
				calls: [nested(lookupTool, { query: "STALE" })],
			});
		},
		(ctx) => {
			assert.match(JSON.stringify(ctx.messages.at(-1)), /not approved/);
			return reply(plan);
		},
		call(handoffTool),
		reply("Keeping the draft."),
	]);
	f.advisor.setResponses([
		(ctx) => {
			assert.ok(!namesIn(ctx).includes(lookupTool));
			assert.ok(!namesIn(ctx).includes("custom_evidence"));
			return verdict();
		},
	]);
	await f.session.prompt(goal);
	assert.deepEqual(await f.recorded(), []);
	await f.manageTools("custom_evidence");
	assert.match(
		f.notifications.at(-1) ?? "",
		/Project Advisor tools: [^.]*custom_evidence/,
	);
});

await test(
	"the primary does not receive a batch result completed after revocation",
	{ timeout: 10_000 },
	async (t) => {
		const f = await setup(t, true, true);
		await f.awaitMcp();
		await f.configureProject(true);
		await f.manageTools(holdTool, batchTool);
		const cfg = await loadAdvisor(f.home);
		assert.ok(cfg?.project);
		await f.session.prompt("/plan");
		f.primary.setResponses([
			call(batchTool, {
				calls: [nested(holdTool, { query: "PRIMARY_LATE_RESULT" })],
			}),
			(ctx) => {
				const result = JSON.stringify(ctx.messages.at(-1));
				assert.match(result, /withheld/);
				assert.doesNotMatch(result, /MCP_EVIDENCE/);
				return reply(plan);
			},
			call(handoffTool),
			reply("Keeping the draft."),
		]);
		const run = f.session.prompt(goal);
		try {
			for (let i = 0; i < 200 && !(await f.recorded()).length; i++)
				await delay(10);
			assert.deepEqual(await f.recorded(), [
				{ name: "hold", arguments: { query: "PRIMARY_LATE_RESULT" } },
			]);
			await saveAdvisor(f.home, {
				...cfg,
				project: { ...cfg.project, tools: [] },
			});
		} finally {
			await writeFile(f.gate, "release");
			await run;
		}
		assert.equal(f.advisor.state.callCount, 0);
		assert.match(f.events.at(-1) ?? "", /unreviewed/);
	},
);

for (const change of ["draft-only", "advisor-model", "revoke-tool"] as const) {
	await test(
		`${change} while an MCP call is in flight withholds the result from the advisor`,
		{ timeout: 10_000 },
		async (t) => {
			const f = await setup(t, true, true);
			await f.awaitMcp();
			await f.configureProject(true);
			await f.manageTools(holdTool);
			const cfg = await loadAdvisor(f.home);
			assert.ok(cfg?.project);
			await f.session.prompt("/plan");
			f.primary.setResponses([
				reply(plan),
				call(handoffTool),
				reply("Keeping the draft."),
			]);
			f.advisor.setResponses([
				call(holdTool, { query: "LATE_RESULT" }),
				() =>
					assert.fail(
						"Revoked evidence must not reach another provider request",
					),
			]);
			const run = f.session.prompt(goal);
			try {
				for (let i = 0; i < 200 && !(await f.recorded()).length; i++)
					await delay(10);
				assert.deepEqual(await f.recorded(), [
					{ name: "hold", arguments: { query: "LATE_RESULT" } },
				]);
				if (change === "draft-only") await f.enable();
				else if (change === "advisor-model")
					await saveAdvisor(f.home, {
						...cfg,
						model: { provider: "plan-advisor", model: "other" },
					});
				else
					await saveAdvisor(f.home, {
						...cfg,
						project: { ...cfg.project, tools: [] },
					});
			} finally {
				await writeFile(f.gate, "release");
				await run;
			}
			assert.equal(f.advisor.state.callCount, 1);
			assert.match(f.events.at(-1) ?? "", /unreviewed/);
		},
	);
}

await test("both project planners can inspect the live checkout through the same permissions, without sharing history", async (t) => {
	const f = await setup(t);
	const git = (args: string[]) => localGit(f.cwd, args);
	await git(["init", "-b", "plan-topic"]);
	await git(["config", "user.name", "Fixture"]);
	await git(["config", "user.email", "fixture@example.invalid"]);
	await writeFile(join(f.cwd, "live.txt"), "committed\n");
	await git(["add", "live.txt"]);
	await git(["commit", "-m", "fixture commit"]);
	await writeFile(join(f.cwd, "live.txt"), "STAGED_PROJECT_EVIDENCE\n");
	await git(["add", "live.txt"]);
	await writeFile(join(f.cwd, "live.txt"), "UNSTAGED_PROJECT_EVIDENCE\n");
	await writeFile(join(f.cwd, "protected.txt"), "DENIED_FILE_EVIDENCE");
	await symlink(f.home, join(f.cwd, "escape"), "junction");
	await f.configureProject(true);
	f.primary.setResponses([reply("Old response")]);
	await f.session.prompt("PRIVATE_PRIMARY_TRANSCRIPT");
	await f.session.prompt(`/plan ${goal}`);
	const names = (ctx: TranscriptContext) =>
		getCurrentTools(ctx.messages)
			.map(({ name }) => name)
			.sort();
	const expectation = [gitTool, "read"].sort();
	const handoff = (ctx: TranscriptContext) => {
		assert.deepEqual(names(ctx), [handoffTool]);
		return call(handoffTool);
	};
	f.primary.setResponses([
		(ctx) => {
			assert.deepEqual(names(ctx), expectation);
			return call("read", { path: "live.txt" });
		},
		(ctx) => {
			assert.match(
				JSON.stringify(ctx.messages.at(-1)),
				/UNSTAGED_PROJECT_EVIDENCE/,
			);
			return call("read", { path: "escape/skills/private-plan/SKILL.md" });
		},
		(ctx) => {
			assert.match(
				JSON.stringify(ctx.messages.at(-1)),
				/outside the approved workspace/,
			);
			return reply(plan);
		},
		handoff,
		(ctx) => {
			assert.equal(f.menuCount(), 0);
			assert.deepEqual(names(ctx), []);
			assert.match(JSON.stringify(ctx.messages.at(-1)), /compatible migration/);
			return reply(revised);
		},
	]);
	f.advisor.setResponses([
		(ctx) => {
			assert.deepEqual(names(ctx), expectation);
			assert.deepEqual(
				ctx.messages.map(({ role }) => role),
				["system", "user"],
			);
			const payload = JSON.stringify(ctx);
			assert.match(payload, /WORKSPACE_PLAN_GUIDANCE/);
			assert.doesNotMatch(
				payload,
				/PRIVATE_PRIMARY_TRANSCRIPT|UNSTAGED_PROJECT_EVIDENCE|PRIVATE_SKILL_BODY/,
			);
			return call(gitTool, { operation: "unstaged" });
		},
		(ctx) => {
			assert.match(
				JSON.stringify(ctx.messages.at(-1)),
				/UNSTAGED_PROJECT_EVIDENCE/,
			);
			return call("read", { path: "live.txt" });
		},
		(ctx) => {
			assert.match(
				JSON.stringify(ctx.messages.at(-1)),
				/UNSTAGED_PROJECT_EVIDENCE/,
			);
			return call("read", { path: "protected.txt" });
		},
		(ctx) => {
			assert.match(
				JSON.stringify(ctx.messages.at(-1)),
				/blocked by Pi permissions/,
			);
			assert.doesNotMatch(JSON.stringify(ctx), /DENIED_FILE_EVIDENCE/);
			return call("test_data");
		},
		(ctx) => {
			assert.doesNotMatch(JSON.stringify(ctx), /RAW_TOOL_RESULT/);
			return verdict(concern);
		},
	]);
	await f.session.prompt("Draft an implementation plan");
	assert.equal(f.advisor.state.callCount, 5);
	assert.equal(f.toolRuns(), 0);
	assert.deepEqual(f.events, [
		"Plan mode — revised after advisor feedback (not re-reviewed)",
	]);
	await writeFile(join(f.cwd, "live.txt"), "NEW_WORKTREE_EVIDENCE\n");
	f.primary.setResponses([
		reply(plan),
		handoff,
		reply("Keeping the original draft."),
	]);
	f.advisor.setResponses([
		call("read", { path: "live.txt" }),
		(ctx) => {
			assert.match(
				JSON.stringify(ctx.messages.at(-1)),
				/NEW_WORKTREE_EVIDENCE/,
			);
			return verdict();
		},
	]);
	await f.session.prompt("Revisit without changing the draft");
	assert.equal(f.advisor.state.callCount, 7);
	assert.equal(f.events.at(-1), "Plan mode — advisor found no material gaps");
});

await test(
	"cancelling a project-aware handoff suppresses the plan menu",
	{ timeout: 10_000 },
	async (t) => {
		const f = await setup(t);
		await f.configureProject(true);
		await f.session.prompt("/plan");
		f.primary.setResponses([reply(plan), call(handoffTool)]);
		let markStarted: (signal: AbortSignal) => void = () => {};
		const started = new Promise<AbortSignal>((resolve) => {
			markStarted = resolve;
		});
		let finish: () => void = () => {};
		const pending = new Promise<ReturnType<typeof verdict>>((resolve) => {
			finish = () => resolve(verdict());
		});
		f.advisor.setResponses([
			(_ctx, options) => {
				assert.ok(options?.signal);
				markStarted(options.signal);
				return pending;
			},
		]);
		try {
			const run = f.session.prompt(goal);
			const signal = await started;
			await Promise.all([run, f.session.abort()]);
			assert.equal(signal.aborted, true);
			assert.equal(f.menuCount(), 0);
		} finally {
			finish();
		}
	},
);

await test("a missing project handoff is unreviewed and implementation still requires Execute", async (t) => {
	const f = await setup(t);
	await f.configureProject(true);
	await f.session.prompt("/plan");
	f.primary.setResponses([reply(plan), reply("I did not call the advisor")]);
	await f.session.prompt(goal);
	assert.equal(f.advisor.state.callCount, 0);
	assert.match(f.events.at(-1) ?? "", /unreviewed/);
	f.executeNext();
	f.primary.setResponses([
		reply(plan),
		call(handoffTool),
		reply("Keeping the original draft."),
		(ctx) => {
			assert.match(JSON.stringify(ctx.messages.at(-1)), /Selected plan:/);
			assert.doesNotMatch(
				JSON.stringify(ctx.messages.at(-1)),
				/Plan Advisor handoff/,
			);
			return reply("[DONE:1]\n[DONE:2]");
		},
	]);
	f.advisor.setResponses([verdict()]);
	await f.session.prompt(goal);
	await f.session.waitForIdle();
	assert.equal(f.advisor.state.callCount, 1);
	assert.equal(f.menuCount(), 2);
	assert.equal(f.primary.state.callCount, 6);
});

await test("guidance is not sent when native read is denied or inactive", async (t) => {
	const f = await setup(t);
	await f.configureProject(true);
	await f.session.prompt("/plan");
	f.deniedReads.add("AGENTS.md");
	for (const inspect of [
		["read", gitTool, handoffTool],
		[gitTool, handoffTool],
	]) {
		f.session.setActiveToolsByName(inspect);
		f.primary.setResponses([
			reply(plan),
			call(handoffTool),
			reply("Keep the draft"),
		]);
		f.advisor.setResponses([
			(ctx) => {
				assert.doesNotMatch(
					JSON.stringify(ctx.messages),
					/WORKSPACE_PLAN_GUIDANCE|Fixture permission denial/,
				);
				const user = ctx.messages.at(-1);
				assert.ok(user?.role === "user");
				const text =
					typeof user.content === "string"
						? user.content
						: user.content
								.flatMap((part) => (part.type === "text" ? [part.text] : []))
								.join("");
				assert.match(text, /"instructions":\[\]/);
				return verdict();
			},
		]);
		await f.session.prompt(goal);
		f.deniedReads.delete("AGENTS.md");
	}
	assert.equal(f.advisor.state.callCount, 2);
	assert.deepEqual(f.events, [
		"Plan mode — advisor found no material gaps",
		"Plan mode — advisor found no material gaps",
	]);
});

await test("unresolved planning policy blocks custom tool dispatch and surfaces the failure", async (t) => {
	const f = await setup(t);
	await f.configureProject(true);
	await writeFile(join(f.home, "plan-advisor.json"), "invalid settings");
	await f.session.prompt("/plan");
	f.primary.setResponses([
		(ctx) => {
			assert.deepEqual(getCurrentTools(ctx.messages), []);
			return call("test_data");
		},
	]);
	await f.session.prompt(goal);
	assert.equal(f.toolRuns(), 0);
	assert.equal(f.advisor.state.callCount, 0);
	assert.match(
		f.notifications.at(-1) ?? "",
		/Could not resolve Plan Mode tool policy/,
	);
});

await test("startup policy deadline leaves tools blocked but lets the primary draft", async (t) => {
	const f = await setup(t);
	await f.configureProject(true);
	await f.session.prompt("/plan");
	const timer = new AbortController();
	const realTimeout = AbortSignal.timeout;
	t.mock.method(AbortSignal, "timeout", (ms: number) => {
		if (ms !== 2_000) return realTimeout(ms);
		timer.abort(new Error("policy deadline"));
		return timer.signal;
	});
	f.primary.setResponses([
		(ctx) => {
			assert.deepEqual(getCurrentTools(ctx.messages), []);
			return reply(plan);
		},
	]);
	await f.session.prompt(goal);
	assert.equal(f.advisor.state.callCount, 0);
	assert.match(
		f.events.at(-1) ?? "",
		/unreviewed \(inspection policy unresolved\)/,
	);
});

await test("diagnostics show the inactive handoff and keep the draft unreviewed", async (t) => {
	const f = await setup(t);
	await f.configureProject(true);
	f.session.setActiveToolsByName(["read"]);
	await f.session.prompt("/plan-advisor-tools");
	assert.match(
		f.notifications.at(-1) ?? "",
		/Required handoff \(plan_advisor_inspect\): inactive/,
	);
	await f.session.prompt("/plan");
	f.primary.setResponses([reply(plan)]);
	await f.session.prompt(goal);
	assert.equal(f.advisor.state.callCount, 0);
	assert.match(
		f.events.at(-1) ?? "",
		/unreviewed \(advisor handoff inactive\)/,
	);
});

await test(
	"project guidance collection cannot outlast the advisor deadline",
	{ timeout: 10_000 },
	async (t) => {
		const f = await setup(t);
		await f.configureProject(true);
		const project = (await loadAdvisor(f.home))?.project;
		assert.ok(project);
		f.primary.setResponses([reply("ready")]);
		await f.session.prompt("Capture fixture context");
		const timer = new AbortController();
		const realTimeout = AbortSignal.timeout;
		t.mock.method(AbortSignal, "timeout", (ms: number) =>
			ms === 60_000 ? timer.signal : realTimeout(ms),
		);
		let finish: () => void = () => {};
		try {
			const advice = await consultAdvisor(
				f.context,
				{ draft: plan },
				undefined,
				undefined,
				{
					consent: project,
					tools: [],
					guidance: (signal) =>
						new Promise((resolve) => {
							finish = () => resolve("late guidance");
							timer.abort();
							assert.ok(signal.aborted);
						}),
				},
			);
			assert.deepEqual(advice, { kind: "timeout" });
			assert.equal(f.advisor.state.callCount, 0);
		} finally {
			finish();
		}
	},
);

await test("staying in Plan Mode neither re-reviews identical drafts nor executes stale/hidden drafts", async (t) => {
	const f = await setup(t);
	await f.enable();
	await f.session.prompt("/plan");
	f.advisor.setResponses([
		verdict(),
		(context) => {
			const user = context.messages.at(-1);
			assert.equal(user?.role, "user");
			assert.equal(user.content, JSON.stringify({ draft: revised }));
			return verdict();
		},
	]);
	f.primary.setResponses([
		reply(plan),
		reply(`${plan}\n\nOpen questions:\n1. A change outside the plan.`),
		reply([
			fauxThinking(plan),
			fauxText("What constraints should I consider?"),
		]),
		reply(revised),
	]);
	await f.session.prompt(goal);
	await f.session.prompt(goal);
	await f.session.prompt("Clarify something first");
	assert.equal(f.menuCount(), 2);
	assert.equal(f.advisor.state.callCount, 1);
	await f.session.prompt("Make rollback explicit");
	assert.equal(f.primary.state.callCount, 4);
	assert.equal(f.advisor.state.callCount, 2);
	assert.equal(f.menuCount(), 3);
	assert.ok(f.events.every((event) => event.includes("no material gaps")));
});

await test("expanded skills, templates and transformed inputs stay in the primary conversation", async (t) => {
	const f = await setup(t);
	await f.enable();
	await f.session.prompt("/plan");
	const seen: string[] = [];
	f.primary.setResponses([
		reply(plan),
		(ctx) => {
			assert.ok(JSON.stringify(ctx.messages).includes("PRIVATE_SKILL_BODY"));
			return reply(revised);
		},
		(ctx) => {
			assert.ok(JSON.stringify(ctx.messages).includes("PRIVATE_TEMPLATE_BODY"));
			return reply(`${revised}\n3. Check availability.`);
		},
		(ctx) => {
			assert.ok(
				JSON.stringify(ctx.messages).includes("PRIVATE_TRANSFORMED_CONTEXT"),
			);
			return reply(`${revised}\n3. Recheck rollout.`);
		},
	]);
	f.advisor.setResponses([
		verdict(),
		...[1, 2, 3].map(() => (context: TranscriptContext) => {
			const user = context.messages.at(-1);
			assert.equal(user?.role, "user");
			assert.ok(typeof user.content === "string");
			seen.push(user.content);
			return verdict();
		}),
	]);
	await f.session.prompt(goal);
	await f.session.prompt("/skill:private-plan refine");
	await f.session.prompt("/private refine");
	await f.session.prompt("Transform this prompt");
	assert.deepEqual(seen, [
		JSON.stringify({ draft: revised }),
		JSON.stringify({ draft: `${revised}\n3. Check availability.` }),
		JSON.stringify({ draft: `${revised}\n3. Recheck rollout.` }),
	]);
});

await test("the Refine dialog provides only a refinement, never a replacement goal", async (t) => {
	const f = await setup(t);
	await f.enable();
	await f.session.prompt("/plan");
	const seen: unknown[] = [];
	f.advisor.setResponses(
		[1, 2, 3].map(() => (context: TranscriptContext) => {
			const user = context.messages.at(-1);
			if (user?.role === "user") seen.push(user.content);
			return verdict();
		}),
	);
	f.primary.setResponses([
		reply(plan),
		reply(revised),
		reply(`${revised}\n3. Confirm the deadline.`),
	]);
	f.refineNext("Only on staging");
	await f.session.prompt("/skill:private-plan draft");
	await f.session.waitForIdle();
	await f.session.prompt("Confirm the deadline");
	assert.deepEqual(seen, [
		JSON.stringify({ draft: plan }),
		JSON.stringify({ refinement: "Only on staging", draft: revised }),
		JSON.stringify({ draft: `${revised}\n3. Confirm the deadline.` }),
	]);
});

await test("Plan Mode neither advertises shells nor enables inactive tools, including on resume", async (t) => {
	const f = await setup(t);
	const names: string[][] = [];
	f.primary.setResponses([
		(ctx) => {
			names.push(getCurrentTools(ctx.messages).map(({ name }) => name));
			return reply(
				fauxToolCall("bash", { command: "echo SHELL_SHOULD_NOT_RUN" }),
				{ stopReason: "toolUse" },
			);
		},
		(ctx) => {
			assert.match(
				JSON.stringify(ctx.messages.at(-1)),
				/bash is unavailable while planning/,
			);
			return reply(plan);
		},
	]);
	f.session.setActiveToolsByName(["read", "bash", "edit", "write"]);
	await f.session.prompt("/plan");
	await f.session.prompt(goal);
	assert.deepEqual(names, [["read"]]);
	assert.equal(f.menuCount(), 1);
	f.session.sessionManager.appendCustomEntry("plan-mode", {
		enabled: true,
		goal,
		toolsBeforePlanMode: ["read", "bash", "edit", "write", "test_data"],
	});
	await f.resume(["read"]);
	f.executeNext();
	f.primary.setResponses([
		(ctx) => {
			names.push(getCurrentTools(ctx.messages).map(({ name }) => name));
			return reply(revised);
		},
		(ctx) => {
			names.push(getCurrentTools(ctx.messages).map(({ name }) => name));
			return reply("[DONE:1]\n[DONE:2]");
		},
	]);
	await f.session.prompt("Verify the scoped plan");
	assert.deepEqual(names, [["read"], ["read"], ["read"]]);
	assert.equal(f.menuCount(), 2);
});

await test("tree navigation and session restart use the active branch's mode and original advisor goal", async (t) => {
	const f = await setup(t);
	await f.enable();
	await f.session.prompt(`/plan ${goal}`);
	f.primary.setResponses([reply(plan)]);
	f.advisor.setResponses([verdict()]);
	await f.session.prompt(goal);
	const branch = f.session.sessionManager
		.getBranch()
		.findLast(
			(entry) => entry.type === "message" && entry.message.role === "assistant",
		)?.id;
	assert.ok(branch);
	await f.session.prompt("/plan");
	assert.equal(f.status.get("plan-mode"), undefined);
	assert.equal((await f.session.navigateTree(branch)).cancelled, false);
	assert.match(f.status.get("plan-mode") ?? "", /plan/);
	await f.resume();
	assert.match(f.status.get("plan-mode") ?? "", /plan/);
	const sent: unknown[] = [];
	f.advisor.setResponses([
		(ctx) => {
			const user = ctx.messages.at(-1);
			if (user?.role === "user") sent.push(user.content);
			return verdict();
		},
	]);
	f.primary.setResponses([reply(revised)]);
	await f.session.prompt("Add rollback");
	assert.deepEqual(sent, [JSON.stringify({ goal, draft: revised })]);
});

await test("--plan on resume overrides a saved execution state", async (t) => {
	const f = await setup(t);
	await f.session.prompt("/plan");
	f.executeNext();
	f.primary.setResponses([
		reply(plan),
		reply("Implementation is still pending."),
	]);
	await f.session.prompt(goal);
	assert.match(f.status.get("plan-mode") ?? "", /0\/2/);
	await f.resume(undefined, true);
	assert.match(f.status.get("plan-mode") ?? "", /plan/);
	let checked = false;
	f.primary.setResponses([
		(ctx) => {
			const names = getCurrentTools(ctx.messages).map(({ name }) => name);
			assert.ok(
				!names.some((name) => ["bash", "edit", "write"].includes(name)),
			);
			assert.doesNotMatch(
				JSON.stringify(ctx.messages),
				/Execute the plan that the user selected|EXECUTING PLAN/,
			);
			checked = true;
			return reply("I am still planning.");
		},
	]);
	await f.session.prompt("Assess the alternatives without changes");
	assert.ok(checked);
	const draft = f.session.sessionManager
		.getBranch()
		.findLast(
			(entry) => entry.type === "message" && entry.message.role === "assistant",
		)?.id;
	assert.ok(draft);
	assert.equal((await f.session.navigateTree(draft)).cancelled, false);
	assert.match(f.status.get("plan-mode") ?? "", /plan/);
	await f.resume();
	assert.match(f.status.get("plan-mode") ?? "", /plan/);
});

await test("turning off planning after abandoning an execution does not restore old execution directives", async (t) => {
	const f = await setup(t);
	await f.session.prompt("/plan");
	f.executeNext();
	f.primary.setResponses([
		reply(plan),
		reply("Not finished."),
		reply("Still pending."),
	]);
	await f.session.prompt(goal);
	await f.session.prompt("How far did you get?");
	assert.match(f.status.get("plan-mode") ?? "", /0\/2/);
	await f.session.prompt("/plan");
	await f.session.prompt("/plan");
	assert.equal(f.status.get("plan-mode"), undefined);
	let sent: string | undefined;
	f.primary.setResponses([
		(ctx) => {
			sent = JSON.stringify(ctx.messages);
			return reply("Ready for something else.");
		},
	]);
	await f.session.prompt("Start a different task");
	assert.ok(sent);
	assert.doesNotMatch(
		sent,
		/Execute the plan that the user selected|EXECUTING PLAN/,
	);
});

await test("normal user messages quoting the Plan Mode marker are still delivered", async (t) => {
	const f = await setup(t);
	const question = "Why did Pi print [PLAN MODE ACTIVE]?";
	let actual: unknown;
	f.primary.setResponses([
		(ctx) => {
			const user = ctx.messages.at(-1);
			if (user?.role === "user") actual = user.content;
			return reply("It indicates a planning session.");
		},
	]);
	await f.session.prompt(question);
	assert.ok(JSON.stringify(actual).includes(question));
});

await test("plan parsing preserves short steps, exact action text and identifiers; stops at the next section", () => {
	const content =
		"Plan:\n3. Build\n   1. Nested note\n\n7. Run the integration tests\n\nOpen questions:\n1. Should we run a pilot?\n";
	assert.deepEqual(extractPlan(content), {
		text: "Plan:\n3. Build\n   1. Nested note\n\n7. Run the integration tests",
		steps: [
			{ step: 3, text: "Build", completed: false },
			{ step: 7, text: "Run the integration tests", completed: false },
		],
	});
	assert.equal(
		extractPlan("```text\nPlan:\n1. Not a proposal.\n```"),
		undefined,
	);
	assert.equal(extractPlan("Plan:\n1. Build")?.steps[0].text, "Build");
	for (const separator of ["***", "* * *", "___", "---"]) {
		assert.equal(
			extractPlan(
				`Plan:\n1. Build\n${separator}\nInternal diagnostic: do not share`,
			)?.text,
			"Plan:\n1. Build",
		);
	}
	assert.equal(
		extractPlan("- ~~~text\n  Plan:\n  1. Example only\n  ~~~"),
		undefined,
	);
	const indented =
		"Plan:\n1. Switch traffic\n   only after the replica is healthy.\n   1. Internal note\n      not another executable action.\n2. Verify rollout";
	assert.deepEqual(extractPlan(indented), {
		text: indented,
		steps: [
			{
				step: 1,
				text: "Switch traffic only after the replica is healthy.",
				completed: false,
			},
			{ step: 2, text: "Verify rollout", completed: false },
		],
	});
	const wrapped =
		"Plan:\nGoal: Cut over\nConstraints: Zero downtime\n1. Switch traffic\nonly after the replica is healthy.\n2. Verify the rollout";
	assert.deepEqual(extractPlan(wrapped), {
		text: wrapped,
		steps: [
			{
				step: 1,
				text: "Switch traffic only after the replica is healthy.",
				completed: false,
			},
			{ step: 2, text: "Verify the rollout", completed: false },
		],
	});
	assert.equal(
		extractPlan(
			"Plan:\n1. Switch traffic\n\nA paragraph of uncertain scope.\n\n2. Verify the rollout",
		),
		undefined,
	);
});

await test("streamed completion markers respect line endings and fences across chunks", () => {
	const scanner = new CompletionScanner();
	assert.deepEqual(scanner.push("[DONE:9]"), []);
	assert.deepEqual(scanner.push(" is only a mention\r\n  ~~"), []);
	assert.deepEqual(scanner.push("~text\n<!-- [DONE:4] -->\n"), []);
	assert.deepEqual(scanner.push("  ~~~\n<!-- [DO"), []);
	assert.deepEqual(scanner.push("NE:7] -->\r"), []);
	assert.deepEqual(scanner.push("\n[DONE:10]\n[DONE:11]"), [7, 10]);
	assert.deepEqual(scanner.push("\n"), [11]);
	assert.deepEqual(scanner.push("\n"), []);
});

await test("only explicit visible completion markers advance progress, including after resume", async (t) => {
	const f = await setup(t);
	await f.session.prompt("/plan");
	f.executeNext();
	f.primary.setResponses([
		reply(
			"Plan:\n3. Build\n7. Run the integration tests\n\nRejected alternatives:\n1. Skip tests",
		),
		(ctx) => {
			const message = JSON.stringify(ctx.messages.at(-1));
			assert.match(
				message,
				/Remaining steps:\\n3\. Build\\n7\. Run the integration tests/,
			);
			assert.doesNotMatch(message, /Skip tests/);
			return reply([
				fauxThinking("[DONE:3]\n[DONE:7]"),
				fauxText(
					"    [DONE:3]\n\n\t[DONE:7]\n\n```text\n[DONE:3]\n```\n\n- ~~~text\n  <!-- [DONE:7] -->\n  ~~~\n\nNot all steps completed; tests failed.",
				),
			]);
		},
	]);
	await f.session.prompt(goal);
	assert.match(f.status.get("plan-mode") ?? "", /0\/2/);
	await f.resume();
	assert.match(f.status.get("plan-mode") ?? "", /0\/2/);
	f.primary.setResponses([reply("[DONE:3]"), reply("[DONE:7]")]);
	await f.session.prompt("Try the build first");
	assert.match(f.status.get("plan-mode") ?? "", /1\/2/);
	await f.session.prompt("Now run tests");
	assert.equal(f.status.get("plan-mode"), undefined);
});

await test("execution previews progress before tools and shows one UI-only completion card at settlement", async (t) => {
	const f = await setup(t);
	await f.session.prompt("/plan");
	f.executeNext();
	const longStep =
		"Switch every caller over only after verifying compatibility with the previous schema.";
	const titledPlan = `Plan:\n1. **Introduce a new schema.**: Include **migration and rollback** notes in the design.\n2. ${longStep}`;
	let streamed = false;
	let beforeTool = false;
	let cards = 0;
	const unsubscribe = f.session.subscribe((event) => {
		if (
			event.type === "message_update" &&
			event.assistantMessageEvent.type === "text_delta" &&
			f.todos?.[0] === "☑ 1. <b>Introduce a new schema.</b>"
		)
			streamed = true;
		if (
			event.type === "tool_execution_start" &&
			event.toolName === "test_data"
		) {
			assert.deepEqual(f.todos, [
				"☑ 1. <b>Introduce a new schema.</b>",
				`☐ 2. ${longStep}`,
			]);
			beforeTool = true;
		}
		if (
			event.type === "entry_appended" &&
			event.entry.type === "custom" &&
			event.entry.customType === "plan-complete"
		)
			cards++;
	});
	t.after(unsubscribe);
	f.primary.setResponses([
		reply(titledPlan),
		(ctx) => {
			const messages = JSON.stringify(ctx.messages);
			assert.match(messages, /<!-- \[DONE:1\] -->/);
			assert.match(
				messages,
				/Include \*\*migration and rollback\*\* notes in the design/,
			);
			return reply(
				[
					fauxText(
						"Introduced the schema.\n\n<!-- [DONE:1] -->\n\nNow checking callers.",
					),
					fauxToolCall("test_data", {}),
				],
				{ stopReason: "toolUse" },
			);
		},
		reply("Switched callers and verified the result.\n\n<!-- [DONE:2] -->"),
	]);
	await f.session.prompt(goal);
	assert.ok(streamed);
	assert.ok(beforeTool);
	assert.equal(cards, 1);
	assert.equal(f.primary.state.callCount, 3);
	assert.equal(f.todos, undefined);
	const card = f.session.sessionManager.getBranch().at(-1);
	assert.ok(card?.type === "custom" && card.customType === "plan-complete");
	const render = f.session.extensionRunner.getEntryRenderer("plan-complete");
	assert.ok(render);
	const lines = render(
		card,
		{ expanded: false, keyHint: () => "", keyText: () => "" },
		f.context.ui.theme,
	)
		?.render(80)
		.join("\n");
	assert.match(lines ?? "", /Plan Complete! ✓/);
	assert.match(lines ?? "", /☑ 1\. <b>Introduce a new schema\.<\/b>/);
	assert.match(lines ?? "", /☑ 2\. Switch every caller over/);
	assert.doesNotMatch(lines ?? "", /Include|migration and rollback/);
	const requests: string[] = [];
	const followUp = (ctx: TranscriptContext) => {
		requests.push(JSON.stringify(ctx.messages));
		return reply("Ready.");
	};
	f.primary.setResponses([followUp, followUp]);
	await f.session.prompt("Next question");
	assert.equal(cards, 1);
	await f.resume();
	await f.session.prompt("Another question");
	assert.equal(requests.length, 2);
	for (const request of requests)
		assert.doesNotMatch(
			request,
			/Plan Complete!|EXECUTING PLAN|Execute the plan that the user selected/,
		);
	assert.equal(
		f.session.sessionManager
			.getBranch()
			.filter(
				(entry) =>
					entry.type === "custom" && entry.customType === "plan-complete",
			).length,
		1,
	);
});

await test("Pi renders the assistant's progress prose without the comment marker", () => {
	const text = new Markdown(
		"Verified integration tests.\n\n<!-- [DONE:7] -->",
		0,
		0,
		getMarkdownTheme(),
	);
	const rendered = text.render(80).join("\n");
	assert.match(rendered, /Verified integration tests\./);
	assert.doesNotMatch(rendered, /DONE:7/);
});

await test("failed responses roll back previewed progress rather than completing the plan", async (t) => {
	const f = await setup(t);
	await f.session.prompt("/plan");
	f.executeNext();
	let preview = false;
	t.after(
		f.session.subscribe((event) => {
			if (
				event.type === "message_update" &&
				f.todos?.every((line) => line.startsWith("☑"))
			)
				preview = true;
		}),
	);
	f.primary.setResponses([
		reply(plan),
		reply("<!-- [DONE:1] -->\n<!-- [DONE:2] -->\n", {
			stopReason: "error",
			errorMessage: "Stream failed",
		}),
	]);
	await f.session.prompt(goal);
	assert.ok(preview);
	assert.match(f.status.get("plan-mode") ?? "", /0\/2/);
	assert.deepEqual(f.todos, [
		"☐ 1. Introduce a new schema.",
		"☐ 2. Switch callers over.",
	]);
	assert.ok(
		!f.session.sessionManager
			.getBranch()
			.some(
				(entry) =>
					entry.type === "custom" && entry.customType === "plan-complete",
			),
	);
	await f.resume();
	assert.match(f.status.get("plan-mode") ?? "", /0\/2/);
});

await test("provider errors and malformed feedback leave an explicit unreviewed choice", async (t) => {
	const f = await setup(t);
	await f.enable();
	await f.session.prompt("/plan");
	f.advisor.setResponses([
		reply("failure", { stopReason: "error", errorMessage: "PROVIDER_PRIVATE" }),
		reply("bad JSON"),
	]);
	f.primary.setResponses([reply(plan), reply(revised)]);
	await f.session.prompt(goal);
	await f.session.prompt("Try a different plan");
	assert.equal(f.events.length, 2);
	assert.ok(
		f.events.every(
			(event) =>
				event.includes("unreviewed") && !event.includes("PROVIDER_PRIVATE"),
		),
	);
	assert.equal(f.primary.state.callCount, 2);
});

await test(
	"advisor deadline releases the draft even if the provider has not returned",
	{ timeout: 10_000 },
	async (t) => {
		const f = await setup(t);
		const timer = new AbortController();
		const realTimeout = AbortSignal.timeout;
		t.mock.method(AbortSignal, "timeout", (ms: number) =>
			ms === 60_000 ? timer.signal : realTimeout(ms),
		);
		await f.enable();
		await f.session.prompt("/plan");
		f.primary.setResponses([reply(plan)]);
		let finishProvider: () => void = () => {};
		f.advisor.setResponses([
			() =>
				new Promise((resolve) => {
					finishProvider = () => resolve(verdict(concern));
					timer.abort();
				}),
		]);
		try {
			await f.session.prompt(goal);
			assert.deepEqual(f.events, [
				"Plan mode — unreviewed (advisor timed out)",
			]);
			assert.equal(f.primary.state.callCount, 1);
		} finally {
			finishProvider();
		}
	},
);

await test("advisor-driven revision cannot use tools and does not retry when it fails to produce a plan", async (t) => {
	const f = await setup(t);
	await f.enable();
	await f.session.prompt("/plan");
	f.advisor.setResponses([verdict(concern)]);
	f.primary.setResponses([
		reply(plan),
		reply(fauxToolCall("test_data", {}), { stopReason: "toolUse" }),
	]);
	await f.session.prompt(goal);
	assert.equal(f.toolRuns(), 0);
	assert.equal(f.primary.state.callCount, 2);
	assert.equal(f.advisor.state.callCount, 1);
	assert.match(f.events.join("\n"), /no valid revision/);
});

await test(
	"cancelling the active advisor call keeps planning enabled and suppresses the menu",
	{ timeout: 10_000 },
	async (t) => {
		const f = await setup(t);
		await f.enable();
		await f.session.prompt("/plan");
		let markStarted: (signal: AbortSignal) => void = () => {};
		const started = new Promise<AbortSignal>((resolve) => {
			markStarted = resolve;
		});
		f.primary.setResponses([reply(plan), reply(revised)]);
		f.advisor.setResponses([
			(_ctx, options) => {
				const signal = options?.signal;
				assert.ok(signal);
				markStarted(signal);
				return new Promise((resolve) => {
					signal.addEventListener("abort", () => resolve(verdict(concern)), {
						once: true,
					});
				});
			},
			verdict(),
		]);
		const run = f.session.prompt(goal);
		const signal = await started;
		await Promise.all([run, f.session.abort()]);
		assert.ok(signal.aborted);
		assert.equal(f.menuCount(), 0);
		assert.equal(f.primary.state.callCount, 1);
		await f.session.prompt("Try again after cancel");
		assert.equal(f.menuCount(), 1);
		assert.equal(f.advisor.state.callCount, 2);
	},
);
