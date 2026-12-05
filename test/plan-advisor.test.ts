import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test, type TestContext } from "node:test";
import {
	createAgentSession,
	DefaultResourceLoader,
	type ExtensionUIContext,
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
import { Type } from "typebox";
import { loadAdvisor, saveAdvisor } from "../src/plan-mode/advisor.ts";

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

async function setup(t: TestContext, withPlan = true) {
	const dir = await mkdtemp(join(tmpdir(), "pi-plan-advisor-"));
	const cwd = join(dir, "workspace");
	const home = join(dir, "agent");
	await Promise.all([mkdir(cwd), mkdir(home)]);
	const oldHome = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = home;
	let dispose: (() => void) | undefined;
	t.after(async () => {
		dispose?.();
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
		models: [{ id: "test" }],
	});
	const model = {
		provider: advisor.getModel().provider,
		model: advisor.getModel().id,
	};
	const modelRuntime = await ModelRuntime.create({ refreshOnCreate: false });
	modelRuntime.registerNativeProvider(primary.provider);
	modelRuntime.registerNativeProvider(advisor.provider);
	const settingsManager = SettingsManager.inMemory({
		retry: { enabled: false },
	});
	let toolRuns = 0;
	const loader = new DefaultResourceLoader({
		cwd,
		agentDir: home,
		settingsManager,
		noExtensions: true,
		additionalExtensionPaths: withPlan ? [root, bundledPlan] : [root],
		extensionFactories: [
			(pi) => {
				pi.registerTool({
					name: "test_data",
					label: "Fixture",
					description: "Return fixture evidence",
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
	const { session } = await createAgentSession({
		cwd,
		agentDir: home,
		model: primary.getModel(),
		modelRuntime,
		resourceLoader: loader,
		settingsManager,
		sessionManager: SessionManager.inMemory(cwd),
	});
	dispose = () => session.dispose();
	const events: string[] = [];
	const commands: string[] = [];
	let nextMenu = stay;
	let settingsChoice = "On";
	let menuCount = 0;
	const ui: Pick<
		ExtensionUIContext,
		"select" | "input" | "notify" | "setStatus" | "setWidget" | "theme"
	> = {
		async select(title, choices) {
			if (choices.includes(execute)) {
				events.push(title);
				menuCount++;
				return nextMenu;
			}
			commands.push(title);
			if (title.startsWith("Automatic Plan Advisor")) return settingsChoice;
			if (title === "Advisor model scope") return "Connected";
			if (title === "Advisor model")
				return choices.find((choice) => choice.includes("plan-advisor/test"));
			assert.fail(`Unexpected UI: ${title}`);
		},
		async input() {
			return "plan-advisor";
		},
		notify() {},
		setStatus() {},
		setWidget() {},
		theme: {
			fg: (_style: string, text: string) => text,
			strikethrough: (text: string) => text,
		} as ExtensionUIContext["theme"],
	};
	await session.bindExtensions({
		uiContext: ui as ExtensionUIContext,
		mode: "rpc",
	});
	return {
		session,
		primary,
		advisor,
		home,
		events,
		commands,
		enable: () => saveAdvisor(home, { enabled: true, model }),
		toolRuns: () => toolRuns,
		menuCount: () => menuCount,
		executeNext: () => {
			nextMenu = execute;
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
	await f.session.prompt("/plan");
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
			fauxText(plan),
		]),
		(ctx) => {
			f.events.push("revision");
			assert.ok(JSON.stringify(ctx).includes(concern));
			assert.equal(f.menuCount(), 0);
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
			return reply("All steps completed.");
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

await test("staying in Plan Mode neither re-reviews identical drafts nor executes stale/hidden drafts", async (t) => {
	const f = await setup(t);
	await f.enable();
	await f.session.prompt("/plan");
	f.advisor.setResponses([
		verdict(),
		(context) => {
			const user = context.messages.at(-1);
			assert.equal(user?.role, "user");
			assert.equal(
				user.content,
				JSON.stringify({
					goal,
					refinement: "Make rollback explicit",
					draft: revised,
				}),
			);
			return verdict();
		},
	]);
	f.primary.setResponses([
		reply(plan),
		reply(plan),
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
