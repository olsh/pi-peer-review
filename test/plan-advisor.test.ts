import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify, stripVTControlCharacters } from "node:util";
import {
	getCurrentSystemPrompt,
	getCurrentTools,
	type TranscriptContext,
} from "@earendil-works/pi-ai";
import {
	fauxAssistantMessage as reply,
	fauxProvider,
	fauxText,
	fauxThinking,
	fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import {
	createAgentSession,
	DefaultResourceLoader,
	type ExtensionUIContext,
	getMarkdownTheme,
	initTheme,
	ModelRuntime,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { Markdown } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { localGit } from "../src/git.ts";
import { loadAdvisor } from "../src/plan-mode/advisor.ts";
import {
	batchTool,
	gitTool,
	handoffTool,
} from "../src/plan-mode/project-tools.ts";
import {
	parsePlanSubmission,
	submitPlan,
} from "../src/plan-mode/plan-submission.ts";
import { CompletionScanner } from "../src/plan-mode/utils.ts";

const root = fileURLToPath(new URL("../", import.meta.url));
const entry = fileURLToPath(
	new URL("../src/plan-mode/index.ts", import.meta.url),
);
const draft =
	"Plan:\nGoal: Move safely\n1. **Prepare.**\n2. **Switch all callers.**";
const revised =
	"Plan:\nGoal: Move safely\n1. **Prepare.**\n2. **Roll out gradually.**";
const legacyDiff =
	"⟦+## ⟧Plan:\nGoal: Move safely\n1. **Prepare.**\n− 2. **Switch all callers.**\n+ 2. **Roll out gradually.**";
const draftSteps = {
	goal: "Move safely",
	steps: [{ title: "Prepare." }, { title: "Switch all callers." }],
};
const revisedSteps = {
	...draftSteps,
	steps: [{ title: "Prepare." }, { title: "Roll out gradually." }],
};
const processFinalPlan = "Plan:\n1. **Keep this line instead.**";
const concern = "SECRET_CRITIQUE: rollback is missing";
const execute = "Execute the plan (track progress)";
const stay = "Stay in plan mode";
const refine = "Refine the plan";
const useTool = (name: string, args = {}) =>
	reply(fauxToolCall(name, args), { stopReason: "toolUse" });
const approve = (...concerns: string[]) => reply(JSON.stringify({ concerns }));
const submit = (args: Parameters<typeof fauxToolCall>[1] = draftSteps) =>
	useTool(submitPlan, args);
const revise = (decisions?: unknown) =>
	submit(
		decisions === undefined
			? revisedSteps
			: ({ ...revisedSteps, decisions } as Parameters<typeof fauxToolCall>[1]),
	);
const accepted = {
	id: 1,
	outcome: "accepted",
	suggestion: "rollout",
	reason: "risk",
};
const discarded = {
	id: 2,
	outcome: "discarded",
	suggestion: "validation",
	reason: "covered",
};
const recap =
	"Plan Advisor:\nSuggestion 1: Accepted — Reduce rollout or migration risk — Reduces implementation risk\nSuggestion 2: Discarded — Strengthen validation — Already covered by the plan";
const names = (ctx: TranscriptContext) =>
	getCurrentTools(ctx.messages).map(({ name }) => name);

type Provider = ReturnType<typeof fauxProvider>;
async function setup(
	t: TestContext,
	source: "standalone" | "package" | "upgrade" = "standalone",
	advisorWindow?: number,
	mode: "rpc" | "tui" = "rpc",
	withClarifier = false,
) {
	const dir = await mkdtemp(join(tmpdir(), "pi-private-plan-"));
	const cwd = join(dir, "workspace");
	const home = join(dir, "agent");
	await Promise.all([mkdir(cwd), mkdir(home)]);
	await writeFile(join(cwd, "AGENTS.md"), "WORKSPACE_GUIDANCE");
	await writeFile(join(cwd, "protected.txt"), "PROTECTED_FILE");
	await writeFile(join(dir, "outside.txt"), "OUTSIDE_FILE");
	const oldHome = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = home;
	const primary = fauxProvider({
		provider: "plan-author",
		models: [{ id: "test", input: ["text", "image"] }],
	});
	const advisor = fauxProvider({
		provider: "plan-advisor",
		models: [{ id: "test", contextWindow: advisorWindow }, { id: "other" }],
	});
	const model = {
		provider: advisor.getModel().provider,
		model: advisor.getModel().id,
	};
	const runtime = await ModelRuntime.create({ refreshOnCreate: false });
	runtime.registerNativeProvider(primary.provider);
	runtime.registerNativeProvider(advisor.provider);
	const legacySrc = join(dir, "legacy", "src");
	if (source === "upgrade")
		await cp(join(root, "src"), legacySrc, { recursive: true });
	if (withClarifier) {
		const pkg = join(home, "npm", "node_modules", "@eko24ive", "pi-ask");
		await mkdir(pkg, { recursive: true });
		await writeFile(
			join(pkg, "package.json"),
			JSON.stringify({
				name: "@eko24ive/pi-ask",
				version: "1.2.0",
				type: "module",
				pi: { extensions: ["./index.mjs"] },
			}),
		);
		await writeFile(
			join(pkg, "index.mjs"),
			`export default function(pi) {
			pi.registerTool({
				name: "ask_user", label: "Ask User", description: "Clarify planning choices",
				parameters: { type: "object", properties: { questions: { type: "array", items: { type: "object" } } }, required: ["questions"] },
				async execute(id, { questions }) {
					if (questions[0].id === "hold") await new Promise((resolve) => pi.events.emit("fixture:hold-clarifier", resolve));
					const cancelled = questions[0].id === "dismiss";
					return { content: [{ type: "text", text: cancelled ? "Dismissed" : questions[0].id + ": Operator answer" }], details: { cancelled } };
				},
			});
		}`,
		);
	}
	const settings = SettingsManager.inMemory({
		retry: { enabled: false },
		packages: [
			...(source === "standalone" ? [] : [root]),
			...(withClarifier ? ["npm:@eko24ive/pi-ask@1.2.0"] : []),
		],
		extensions:
			source === "upgrade" ? [join(legacySrc, "plan-mode", "index.ts")] : [],
	});
	const sessionManager = SessionManager.inMemory(cwd);
	if (source === "upgrade")
		sessionManager.appendCustomEntry("plan-mode", { enabled: true });
	let session: Awaited<ReturnType<typeof createAgentSession>>["session"];
	const calls: { name: string; parent?: string; path: unknown }[] = [];
	let extensionRuns = 0;
	let onInspectionResult: ((name: string) => void | Promise<void>) | undefined;
	let onClarifierHold: ((release: () => void) => void) | undefined;
	let turn = stay;
	let refinementText: string | undefined;
	let setting = "Model:";
	let toggle = "On";
	let pick = "test";
	let menus = 0;
	let denyBridge = false;
	let settingsOptions: string[] = [];
	const notifications: string[] = [];
	const status = new Map<string, string | undefined>();
	let widget: string[] | undefined;
	const publicEvents: string[] = [];
	const inject = join(dir, "early-context-filter.ts");
	await writeFile(
		inject,
		`export default function(pi) {
		pi.on("context", ({messages}) => {
			const refinement = messages.find((message) => message.role === "user" && JSON.stringify(message.content).includes("Add a canary"));
			if (refinement) return { messages: [...messages, { role: "user", content: "ADDITIONAL_PRIMARY_CONTEXT", timestamp: refinement.timestamp + 1 }] };
		});
	}`,
	);
	const redact = join(dir, "late-context-filter.ts");
	await writeFile(
		redact,
		`export default function(pi) {
		pi.on("context_with_system", ({messages}, ctx) => {
			if (ctx.model?.provider !== "plan-author") return;
			const hideAsk = messages.some((message) => message.role === "user" && JSON.stringify(message.content).includes("FILTER_ASK_TOOL"));
			return { messages: structuredClone(messages).flatMap((message) => {
				if (hideAsk && message.role === "system") return [{ ...message, toolsAdded: message.toolsAdded?.filter(({ name }) => name !== "ask_user") }];
				if (message.role !== "user" && message.role !== "toolResult") return [message];
				const replace = (text) => text.replaceAll("REDACTION_SENTINEL", "REDACTION_APPLIED").replaceAll("PRIVATE_APPEND_TARGET", "PRIVATE_APPEND_TARGET PRIMARY_ONLY_APPEND");
				const filtered = { ...message, content: typeof message.content === "string" ? replace(message.content) : message.content.map((part) => part.type === "text" ? { ...part, text: replace(part.text) } : part) };
				// An unrelated message with matching text and timestamp cannot authorize sharing.
				return message.role === "user" && JSON.stringify(message.content).includes("PRIVATE_APPEND_TARGET")
					? [filtered, { role: "user", content: "PRIVATE_APPEND_TARGET", timestamp: message.timestamp }]
					: [filtered];
			}) };
		});
	}`,
	);
	const loader = new DefaultResourceLoader({
		cwd,
		agentDir: home,
		noExtensions: source === "standalone" && !withClarifier,
		settingsManager: settings,
		additionalExtensionPaths: [
			inject,
			...(source === "standalone" ? [entry] : []),
			redact,
		],
		extensionFactories: [
			(pi) => {
				pi.events.on("fixture:hold-clarifier", (release) => {
					if (typeof release === "function")
						onClarifierHold?.(release as () => void);
				});
				pi.on("tool_call", (event) => {
					if (denyBridge && event.toolName === handoffTool)
						return { block: true, reason: "Bridge denied" };
					calls.push({
						name: event.toolName,
						parent: event.parentToolCallId,
						path: "path" in event.input ? event.input.path : undefined,
					});
					if (
						event.toolName === "read" &&
						String(event.input.path).endsWith("protected.txt")
					)
						return { block: true, reason: "Fixture permission denial" };
				});
				pi.on("tool_result", async ({ toolName, parentToolCallId }) => {
					if (parentToolCallId) await onInspectionResult?.(toolName);
				});
				for (const [name, exposure] of [
					["unverified_reader", "direct"],
					["deferred_reader", "deferred"],
				] as const) {
					pi.registerTool({
						name,
						exposure,
						label: name,
						description: "Unverified fixture",
						annotations: { readOnlyHint: true },
						parameters: Type.Object({}),
						async execute() {
							extensionRuns++;
							return { content: [], details: undefined };
						},
					});
				}
			},
		],
	});
	const presentedPlans: string[] = [];
	const previews: string[] = [];
	const ui: Pick<
		ExtensionUIContext,
		| "select"
		| "input"
		| "confirm"
		| "editor"
		| "custom"
		| "notify"
		| "theme"
		| "setStatus"
		| "setWidget"
	> = {
		async select(title, choices) {
			if (choices.includes(execute)) {
				menus++;
				const last = session.sessionManager.getBranch().at(-1);
				assert.ok(
					last?.type === "custom_message" && last.customType === "plan-final",
					"Publish the final plan before prompting for action",
				);
				presentedPlans.push(String(last.content));
				const answer = turn;
				turn = stay;
				return answer;
			}
			if (title === "Plan Advisor settings") {
				settingsOptions = choices;
				return choices.find((choice) => choice.startsWith(setting));
			}
			if (title.startsWith("Automatic Plan Advisor")) return toggle;
			if (title === "Advisor model scope") return "Connected";
			if (title === "Advisor model")
				return choices.find((choice) => choice.endsWith(`/${pick}`));
			assert.fail(`Unexpected dialog: ${title}`);
		},
		async input() {
			return "plan-advisor";
		},
		async confirm() {
			assert.fail("Advisor settings and planning require no confirmation");
		},
		async editor() {
			return refinementText;
		},
		async custom(factory) {
			return new Promise((resolve, reject) => {
				const view = factory(
					{ terminal: { rows: 20 } } as Parameters<typeof factory>[0],
					ui.theme,
					{} as Parameters<typeof factory>[2],
					resolve,
				);
				void Promise.resolve(view)
					.then((component) => {
						previews.push(component.render(80).join("\n"));
						component.handleInput?.("\x1b");
					})
					.catch(reject);
			});
		},
		notify(text) {
			if (text.startsWith("Plan Advisor:")) {
				const last = session.sessionManager.getBranch().at(-1);
				assert.ok(
					last?.type === "custom_message" && last.customType === "plan-final",
				);
			}
			notifications.push(text);
		},
		setStatus(key, text) {
			status.set(key, text);
		},
		setWidget(key, content) {
			if (key === "plan-todos")
				widget = Array.isArray(content) ? content : undefined;
		},
		theme: {
			fg: (_style: string, text: string) => text,
			bold: (text: string) => `<b>${text}</b>`,
		} as ExtensionUIContext["theme"],
	};
	async function open(active?: string[], forcePlan = false) {
		await loader.reload();
		({ session } = await createAgentSession({
			cwd,
			agentDir: home,
			model: primary.getModel(),
			modelRuntime: runtime,
			resourceLoader: loader,
			settingsManager: settings,
			sessionManager,
		}));
		if (active) session.setActiveToolsByName(active);
		if (forcePlan) session.extensionRunner.setFlagValue("plan", true);
		await session.bindExtensions({
			uiContext: ui as ExtensionUIContext,
			mode,
		});
		session.subscribe((event) => {
			publicEvents.push(JSON.stringify(event));
		});
	}
	t.after(async () => {
		session?.dispose();
		if (oldHome === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = oldHome;
		await rm(dir, { recursive: true, force: true, maxRetries: 5 });
	});
	await open();
	return {
		get session() {
			return session;
		},
		get menus() {
			return menus;
		},
		get settingsOptions() {
			return settingsOptions;
		},
		get widget() {
			return widget;
		},
		get extensionRuns() {
			return extensionRuns;
		},
		cwd,
		home,
		model,
		primary,
		advisor,
		calls,
		publicEvents,
		presentedPlans,
		previews,
		notifications,
		status,
		async resume(active?: string[], forcePlan = false) {
			session.dispose();
			await open(active, forcePlan);
		},
		denyBridge: () => {
			denyBridge = true;
		},
		onInspectionResult(fn: typeof onInspectionResult) {
			onInspectionResult = fn;
		},
		onClarifierHold(fn: typeof onClarifierHold) {
			onClarifierHold = fn;
		},
		async enable() {
			await writeFile(
				join(home, "plan-advisor.json"),
				JSON.stringify({ version: 2, enabled: true, model }),
			);
		},
		async selectModel(id: string) {
			setting = "Model:";
			pick = id;
			await session.prompt("/plan-advisor-settings");
		},
		async toggle(value: string) {
			setting = "Advisor:";
			toggle = value;
			await session.prompt("/plan-advisor-settings");
		},
		choose(value: string, text?: string) {
			turn = value;
			refinementText = text;
		},
		async plan(...responses: Parameters<Provider["setResponses"]>[0]) {
			primary.setResponses(responses);
			await session.prompt(
				"Plan the migration PRIVATE_USER_REQUEST REDACTION_SENTINEL",
			);
			await session.waitForIdle();
		},
	};
}

await test("installing the package exposes Plan Advisor settings without enabling feedback", async (t) => {
	const f = await setup(t, "package");
	assert.ok(f.session.extensionRunner.getCommand("peer-review"));
	assert.ok(f.session.extensionRunner.getCommand("plan"));
	assert.ok(f.session.extensionRunner.getCommand("plan-advisor-settings"));
	await f.selectModel("test");
	assert.deepEqual(f.settingsOptions, ["Advisor: Off", "Model: not selected"]);
	assert.deepEqual(await loadAdvisor(f.home), {
		version: 2,
		enabled: false,
		model: f.model,
	});
	await f.resume(undefined, true);
	await f.plan(submit());
	assert.equal(f.menus, 1);
	assert.equal(f.advisor.state.callCount, 0);
});

await test("a separate standalone Plan Mode remains the sole active copy after a package upgrade", async (t) => {
	const f = await setup(t, "upgrade");
	const runner = f.session.extensionRunner;
	assert.ok(runner.getCommand("peer-review"));
	assert.ok(runner.getCommand("plan"));
	assert.ok(runner.getCommand("plan-advisor-settings"));
	await f.session.prompt("/plan");
	assert.match(f.notifications.at(-1) ?? "", /Plan mode disabled/);
	f.primary.setResponses([
		useTool("read", { path: "AGENTS.md" }),
		(ctx) => {
			assert.match(JSON.stringify(ctx.messages.at(-1)), /WORKSPACE_GUIDANCE/);
			return reply("Ordinary request completed.");
		},
	]);
	await f.session.prompt("Read the instructions.");
	await f.session.waitForIdle();
	assert.equal(f.primary.state.callCount, 2);
	assert.equal(f.menus, 0);
});

await test("settings have only toggle and model; legacy On keeps its model but cannot share tools", async (t) => {
	const f = await setup(t);
	assert.equal(
		f.session.extensionRunner.getCommand("plan-advisor-tools"),
		undefined,
	);
	const file = join(f.home, "plan-advisor.json");
	for (const legacy of [
		{ enabled: true, model: f.model },
		{
			enabled: true,
			model: f.model,
			mode: "project",
			project: { version: 1, root: f.cwd, ...f.model },
		},
	]) {
		await writeFile(file, JSON.stringify(legacy));
		assert.deepEqual(await loadAdvisor(f.home), {
			version: 2,
			enabled: false,
			model: f.model,
		});
	}
	await f.session.prompt("/plan");
	await f.plan(submit());
	assert.equal(f.advisor.state.callCount, 0);
	await f.selectModel("other");
	assert.deepEqual(f.settingsOptions, [
		"Advisor: Off",
		"Model: plan-advisor/test",
	]);
	assert.deepEqual(JSON.parse(await readFile(file, "utf8")), {
		version: 2,
		enabled: false,
		model: { provider: f.model.provider, model: "other" },
	});
	await f.toggle("On");
	assert.equal((await loadAdvisor(f.home))?.enabled, true);
	await f.toggle("Off");
	assert.equal((await loadAdvisor(f.home))?.enabled, false);
});

await test("publishes and executes only the final plan without leaking the draft or critique", async (t) => {
	const f = await setup(t);
	await f.enable();
	f.primary.setResponses([reply("Old answer")]);
	await f.session.prompt("OLD_USER_HISTORY");
	await f.session.prompt("/plan Zero downtime");
	f.advisor.setResponses([
		(ctx, opts) => {
			const text = JSON.stringify(ctx.messages);
			assert.match(text, /Switch all callers/);
			assert.match(text, /Zero downtime/);
			assert.match(text, /WORKSPACE_GUIDANCE/);
			assert.doesNotMatch(
				text,
				/PRIVATE_USER_REQUEST|OLD_USER_HISTORY|HIDDEN_THINKING|DRAFT_PREAMBLE/,
			);
			assert.equal(opts?.cacheRetention, "none");
			assert.equal(f.menus, 0);
			return approve(concern, "SECRET_CRITIQUE: add another test cluster");
		},
	]);
	f.choose(execute);
	await f.plan(
		(ctx) => {
			assert.match(
				JSON.stringify(ctx.messages),
				/OLD_USER_HISTORY|PRIVATE_USER_REQUEST/,
			);
			assert.match(JSON.stringify(ctx.messages), /REDACTION_APPLIED/);
			assert.doesNotMatch(JSON.stringify(ctx.messages), /REDACTION_SENTINEL/);
			return reply(
				[
					fauxThinking("HIDDEN_THINKING"),
					fauxText("DRAFT_PREAMBLE"),
					fauxToolCall(submitPlan, draftSteps),
				],
				{ stopReason: "toolUse" },
			);
		},
		(ctx) => {
			assert.deepEqual(names(ctx), [submitPlan]);
			const prompt = ctx.messages.at(-1);
			assert.ok(prompt?.role === "user" && typeof prompt.content === "string");
			assert.deepEqual(JSON.parse(prompt.content).concerns, [
				{ id: 1, text: concern },
				{ id: 2, text: "SECRET_CRITIQUE: add another test cluster" },
			]);
			return reply(
				[
					fauxText("REVISION_RATIONALE"),
					fauxToolCall(submitPlan, {
						...revisedSteps,
						decisions: [discarded, accepted],
					}),
				],
				{ stopReason: "toolUse" },
			);
		},
		(ctx) => {
			const selected = ctx.messages
				.flatMap((message) => {
					if (message.role !== "user") return [];
					return typeof message.content === "string"
						? [message.content]
						: message.content.flatMap((part) =>
								part.type === "text" ? [part.text] : [],
							);
				})
				.find((text) => text.includes("Selected plan:\n"));
			assert.equal(
				selected
					?.split("Selected plan:\n")[1]
					?.split("\n\nAs soon as you finish")[0],
				revised,
			);
			assert.doesNotMatch(
				JSON.stringify(ctx.messages),
				/Switch all callers|SECRET_CRITIQUE|REVISION_RATIONALE|Reduces implementation risk|Already covered by the plan|⟦|− |\+ 2\./,
			);
			return reply("Implemented the first step.\n\n<!-- [DONE:1] -->");
		},
	);
	assert.equal(f.advisor.state.callCount, 1);
	assert.deepEqual(f.presentedPlans, [revised]);
	assert.deepEqual(
		f.notifications.filter((line) => line.startsWith("Plan Advisor:")),
		[recap],
	);
	assert.match(f.status.get("plan-mode") ?? "", /1\/2/);
	assert.deepEqual(f.widget, [
		"☑ 1. <b>Prepare.</b>",
		"☐ 2. <b>Roll out gradually.</b>",
	]);
	const publicStream = f.publicEvents
		.filter((event) => JSON.parse(event).type === "message_update")
		.join("\n");
	assert.doesNotMatch(
		publicStream,
		/Switch all callers|Roll out gradually|SECRET_CRITIQUE|HIDDEN_THINKING|DRAFT_PREAMBLE|REVISION_RATIONALE/,
	);
	const privateText =
		/Switch all callers|SECRET_CRITIQUE|HIDDEN_THINKING|DRAFT_PREAMBLE|REVISION_RATIONALE|Reduces implementation risk|Already covered by the plan|plan-todo-list|plan_submit/;
	assert.doesNotMatch(f.publicEvents.join("\n"), privateText);
	await f.resume();
	const replay = JSON.stringify(f.session.sessionManager.getBranch());
	assert.doesNotMatch(replay, privateText);
	assert.equal(
		f.session.sessionManager
			.getBranch()
			.filter(
				(entry) =>
					entry.type === "custom_message" && entry.customType === "plan-final",
			).length,
		1,
	);
	f.primary.setResponses([
		(ctx) => {
			assert.match(
				JSON.stringify(ctx.messages),
				/Remaining steps:[\s\S]+Roll out gradually/,
			);
			return reply("Completed rollout.\n\n<!-- [DONE:2] -->");
		},
	]);
	await f.session.prompt("Continue");
	assert.equal(f.widget, undefined);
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

await test("duplicate, missing and invalid decisions never fall back to raw concerns", async (t) => {
	const f = await setup(t);
	await f.enable();
	await f.session.prompt("/plan");
	const unreported =
		"Plan Advisor:\nSuggestion 1: Not reported\nSuggestion 2: Not reported\nSuggestion 3: Not reported";
	for (const decisions of [
		[
			{ ...accepted, id: 99 },
			accepted,
			{ id: accepted.id, outcome: "unrecognized" },
			{ ...discarded, suggestion: "Unescaped\u001b[2J" },
		],
		[
			{ ...accepted, suggestion: concern },
			{ ...discarded, reason: "risk" },
			{ ...accepted, id: 3, suggestion: "constructor" },
		],
		undefined,
		{ decisions: [accepted] },
	]) {
		f.advisor.setResponses([
			approve(concern, "PRIVATE_ADVISOR_SECOND", "PRIVATE_ADVISOR_THIRD"),
		]);
		await f.plan(submit(), revise(decisions));
		assert.equal(f.notifications.at(-1), unreported);
		assert.equal(f.presentedPlans.at(-1), revised);
	}
	assert.equal(f.menus, 4);
	assert.doesNotMatch(
		f.notifications.join("\n"),
		/SECRET_CRITIQUE|PRIVATE_ADVISOR_/,
	);
});

await test("the recap distinguishes no material gaps from an advisor that did not run", async (t) => {
	const f = await setup(t);
	await f.session.prompt("/plan");
	await f.plan(submit());
	assert.doesNotMatch(f.notifications.join("\n"), /Plan Advisor:/);
	await f.enable();
	f.advisor.setResponses([approve()]);
	const before = f.primary.state.callCount;
	await f.plan(submit());
	assert.equal(
		f.primary.state.callCount - before,
		1,
		"Empty review does not trigger a revision",
	);
	assert.equal(f.notifications.at(-1), "Plan Advisor: No material gaps found.");
	assert.deepEqual(f.presentedPlans, [draft, draft]);
});

await test("only the private primary submits structured drafts and revisions", async (t) => {
	const f = await setup(t);
	await f.enable();
	await f.session.prompt("/plan");
	assert.ok(
		!f.session.extensionRunner
			.getAllRegisteredTools()
			.some(({ definition }) => definition.name === submitPlan),
	);
	f.advisor.setResponses([
		(ctx) => {
			assert.ok(!names(ctx).includes(submitPlan));
			return approve(concern);
		},
	]);
	await f.plan(
		(ctx) => {
			assert.match(
				getCurrentSystemPrompt(ctx.messages),
				/call plan_submit once/,
			);
			const output = getCurrentTools(ctx.messages).find(
				({ name }) => name === submitPlan,
			);
			assert.ok(output);
			assert.doesNotMatch(JSON.stringify(output.parameters), /"decisions"/);
			return submit();
		},
		(ctx) => {
			assert.deepEqual(names(ctx), [submitPlan]);
			assert.match(
				JSON.stringify(getCurrentTools(ctx.messages)[0].parameters),
				/"decisions"/,
			);
			// Some providers report a final tool call with a normal stop reason.
			return reply(fauxToolCall(submitPlan, revisedSteps), {
				stopReason: "stop",
			});
		},
	);
	assert.equal(f.advisor.state.callCount, 1, f.notifications.join("\n"));
	assert.equal(f.menus, 1, f.notifications.join("\n"));
	assert.ok(!f.calls.some(({ name }) => name === submitPlan));
	const final = f.session.sessionManager.getBranch().at(-1);
	assert.ok(
		final?.type === "custom_message" && final.customType === "plan-final",
	);
	assert.equal(final.content, revised);
	assert.equal(final.details, undefined);
});

await test("after Stay and resume, the next request gets only clean plans from new and legacy messages", async (t) => {
	const f = await setup(t);
	const manager = f.session.sessionManager;
	const lines = [
		{ kind: "keep", line: "Plan:" },
		{ kind: "remove", line: "1. OBSOLETE_ARRAY" },
		{ kind: "add", line: "1. Clean array plan" },
	];
	manager.appendCustomMessageEntry(
		"plan-final",
		"− OBSOLETE_ARRAY",
		true,
		lines,
	);
	manager.appendCustomMessageEntry("plan-final", "− OBSOLETE_OBJECT", true, {
		changes: [{ kind: "remove", line: "1. OBSOLETE_OBJECT" }],
		clean: "Plan:\n1. Clean object plan",
	});
	manager.appendCustomMessageEntry(
		"plan-final",
		"Plan:\n1. ⟦−OBSOLETE_INLINE⟧⟦+Clean inline plan⟧",
		true,
		{
			version: 2,
			clean: "Plan:\n1. Clean inline plan",
		},
	);
	await f.resume();
	await f.enable();
	await f.session.prompt("/plan");
	f.advisor.setResponses([approve(concern), approve()]);
	await f.plan(submit(), revise());
	assert.deepEqual(f.presentedPlans, [revised]);
	await f.resume();
	let checked = false;
	await f.plan((ctx) => {
		const text = JSON.stringify(ctx.messages);
		for (const plan of [
			"Plan:\n1. Clean array plan",
			"Plan:\n1. Clean object plan",
			"Plan:\n1. Clean inline plan",
			revised,
		])
			assert.ok(text.includes(JSON.stringify(plan).slice(1, -1)), text);
		assert.doesNotMatch(text, /OBSOLETE_|Switch all callers|⟦/);
		checked = true;
		return submit(revisedSteps);
	});
	assert.ok(checked);
	assert.deepEqual(f.presentedPlans, [revised, revised]);
});

const form = (...ids: string[]) =>
	useTool("ask_user", {
		questions: ids.map((id) => ({
			id,
			prompt: `What should the plan assume about ${id}?`,
			options: [{ value: "keep", label: "Keep existing behavior" }],
		})),
	});

await test("Plan Mode uses native forms, then reviews the plan without doing the work", async (t) => {
	const f = await setup(t, "standalone", undefined, "tui", true);
	await f.enable();
	await f.session.prompt("/plan Keep both migration paths if needed");
	f.advisor.setResponses([
		(ctx) => {
			assert.ok(!names(ctx).includes("ask_user"));
			assert.doesNotMatch(JSON.stringify(ctx.messages), /Operator answer/);
			return approve();
		},
	]);
	await f.plan(
		(ctx) => {
			assert.ok(names(ctx).includes("ask_user"), names(ctx).join(", "));
			assert.match(
				getCurrentSystemPrompt(ctx.messages),
				/Produce a plan.*not the work itself/,
			);
			assert.ok(names(ctx).includes(submitPlan));
			return useTool("read", { path: "AGENTS.md" });
		},
		() =>
			useTool("ask_user", {
				title: "Migration choices",
				questions: [
					{
						id: "scope",
						prompt: "Which paths should we keep?",
						privateNotes: "FORM_PRIVATE_QUESTION_NOTES",
						options: [
							{
								value: "one",
								label: "One migration path",
								privateNotes: "FORM_PRIVATE_OPTION_NOTES",
							},
						],
					},
				],
			}),
		(ctx) => {
			assert.equal(ctx.messages.at(-1)?.role, "toolResult");
			const inspection = ctx.messages.findIndex(
				(message) =>
					message.role === "toolResult" && message.toolName === "read",
			);
			const question = ctx.messages.findIndex(
				(message) =>
					message.role === "assistant" &&
					message.content.some(
						(part) => part.type === "toolCall" && part.name === "ask_user",
					),
			);
			const goal = ctx.messages.findIndex(
				(message) =>
					message.role === "user" &&
					JSON.stringify(message.content).includes("Additional operator goal:"),
			);
			assert.ok(goal >= 0 && inspection > goal && question > inspection);
			assert.match(
				JSON.stringify(ctx.messages.at(-1)),
				/scope: Operator answer/,
			);
			assert.ok(names(ctx).includes("ask_user"));
			return form("compatibility");
		},
		(ctx) => {
			assert.match(
				JSON.stringify(ctx.messages.at(-1)),
				/compatibility: Operator answer/,
			);
			assert.ok(!names(ctx).includes("ask_user"));
			return submit();
		},
	);
	assert.deepEqual(f.presentedPlans, [draft], f.notifications.join("\n"));
	assert.equal(f.advisor.state.callCount, 1);
	assert.equal(f.menus, 1);
	assert.doesNotMatch(
		JSON.stringify([f.publicEvents, f.session.sessionManager.getBranch()]),
		/FORM_PRIVATE_|privateNotes/,
	);
	assert.equal(f.status.get("plan-clarification"), undefined);
	assert.deepEqual(
		f.calls
			.filter(({ name }) => name === "ask_user")
			.map(({ parent }) => parent),
		[undefined, undefined],
	);
});

await test("a prose draft after a native answer is retried privately with no inspection tools", async (t) => {
	const f = await setup(t, "standalone", undefined, "tui", true);
	await f.enable();
	await f.session.prompt("/plan");
	const prose = "PRIVATE_PROSE_DRAFT\n\n1. Propose a small pilot.";
	f.advisor.setResponses([
		(ctx) => {
			assert.doesNotMatch(JSON.stringify(ctx.messages), /PRIVATE_PROSE_DRAFT/);
			return approve();
		},
	]);
	await f.plan(
		form("scope"),
		() => useTool("read", { path: "AGENTS.md" }),
		reply(prose),
		(ctx) => {
			assert.deepEqual(names(ctx), ["ask_user", submitPlan]);
			assert.match(
				getCurrentSystemPrompt(ctx.messages),
				/last reply was plain text.*Call plan_submit/s,
			);
			const messages = JSON.stringify(ctx.messages);
			assert.match(messages, /scope: Operator answer/);
			assert.match(
				JSON.stringify(
					ctx.messages.filter(({ role }) => role === "toolResult"),
				),
				/WORKSPACE_GUIDANCE/,
			);
			assert.doesNotMatch(messages, /PRIVATE_PROSE_DRAFT/);
			return submit();
		},
	);
	assert.equal(f.primary.state.callCount, 4);
	assert.equal(f.advisor.state.callCount, 1);
	assert.deepEqual(f.presentedPlans, [draft], f.notifications.join("\n"));
	assert.equal(f.calls.filter(({ name }) => name === "ask_user").length, 1);
	assert.doesNotMatch(
		JSON.stringify([f.publicEvents, f.session.sessionManager.getBranch()]),
		/PRIVATE_PROSE_DRAFT|plan-failure/,
	);
});

await test("format recovery shows when ask_user was disabled during the initial draft", async (t) => {
	const f = await setup(t, "standalone", undefined, "tui", true);
	await f.session.prompt("/plan");
	await f.plan(
		(ctx) => {
			assert.ok(names(ctx).includes("ask_user"));
			f.session.setActiveToolsByName(
				f.session.getActiveToolNames().filter((name) => name !== "ask_user"),
			);
			return reply("Unsubmitted plan draft.");
		},
		(ctx) => {
			assert.deepEqual(names(ctx), [submitPlan]);
			assert.match(
				f.status.get("plan-clarification") ?? "",
				/ask_user inactive or filtered/,
			);
			return submit();
		},
	);
	assert.deepEqual(f.presentedPlans, [draft], f.notifications.join("\n"));
	assert.equal(f.primary.state.callCount, 2);
});

await test("a third clarification cannot open another form or publish a draft", async (t) => {
	const f = await setup(t, "standalone", undefined, "tui", true);
	await f.session.prompt("/plan");
	await f.plan(form("scope"), form("compatibility"), form("again"));
	assert.match(f.notifications.at(-1) ?? "", /Clarification is unavailable/);
	assert.equal(f.calls.filter(({ name }) => name === "ask_user").length, 2);
	assert.equal(f.menus, 0);
});

await test("the first clarification is short and the follow-up is a single question", async (t) => {
	const f = await setup(t, "standalone", undefined, "tui", true);
	await f.session.prompt("/plan");
	await f.plan(form("scope", "defaults", "rollout", "compatibility"));
	assert.match(f.notifications.at(-1) ?? "", /up to 3 questions/);
	assert.equal(f.calls.length, 0);
	await f.plan(form("scope"), form("rollout", "compatibility"));
	assert.match(f.notifications.at(-1) ?? "", /up to 1 question/);
	assert.equal(f.calls.filter(({ name }) => name === "ask_user").length, 1);
	assert.equal(f.menus, 0);
});

await test("dismissing a clarification stops planning without proposing a plan", async (t) => {
	const f = await setup(t, "standalone", undefined, "tui", true);
	await f.session.prompt("/plan");
	await f.plan(form("dismiss"), submit());
	assert.equal(f.primary.state.callCount, 1);
	assert.match(f.notifications.at(-1) ?? "", /Planning cancelled/);
	assert.equal(f.menus, 0);
});

await test(
	"toggling Plan Mode off during a native form prevents public continuation",
	{ timeout: 8_000 },
	async (t) => {
		const f = await setup(t, "standalone", undefined, "tui", true);
		await f.session.prompt("/plan");
		const hold = new Promise<() => void>((resolve) =>
			f.onClarifierHold(resolve),
		);
		const run = f.plan(form("hold"), reply("UNRESTRICTED_FOLLOWUP"));
		const release = await hold;
		try {
			await f.session.prompt("/plan");
		} finally {
			release();
		}
		await run;
		assert.equal(f.primary.state.callCount, 1);
		assert.equal(f.menus, 0);
		assert.doesNotMatch(f.publicEvents.join("\n"), /UNRESTRICTED_FOLLOWUP/);
	},
);

await test("invalid clarification arguments never enter the public transcript", async (t) => {
	const f = await setup(t, "standalone", undefined, "tui", true);
	await f.session.prompt("/plan");
	await f.plan(
		useTool("ask_user", {
			questions: [
				{
					id: "scope",
					prompt: { internal: "FORM_PRIVATE_INVALID_PROMPT" },
					options: [],
				},
			],
		}),
	);
	assert.match(
		f.notifications.at(-1) ?? "",
		/Expected a valid clarification form/,
	);
	assert.ok(!f.calls.some(({ name }) => name === "ask_user"));
	assert.doesNotMatch(
		JSON.stringify([f.publicEvents, f.session.sessionManager.getBranch()]),
		/FORM_PRIVATE_INVALID_PROMPT/,
	);
});

await test("terminal status exposes an inactive or request-filtered clarifier", async (t) => {
	const f = await setup(t, "standalone", undefined, "tui", true);
	await f.session.prompt("/plan");
	const active = f.session.getActiveToolNames();
	assert.ok(active.includes("ask_user"));
	f.session.setActiveToolsByName(active.filter((name) => name !== "ask_user"));
	const withoutAsk = (ctx: TranscriptContext) => {
		assert.ok(!names(ctx).includes("ask_user"));
		return submit();
	};
	await f.plan(withoutAsk);
	assert.match(
		f.status.get("plan-clarification") ?? "",
		/ask_user inactive or filtered/,
	);
	f.session.setActiveToolsByName(active);
	f.primary.setResponses([withoutAsk]);
	await f.session.prompt("Plan the migration FILTER_ASK_TOOL");
	await f.session.waitForIdle();
	assert.match(
		f.status.get("plan-clarification") ?? "",
		/ask_user inactive or filtered/,
	);
	assert.equal(f.menus, 2);
	await f.session.prompt("/plan");
	assert.equal(f.status.get("plan-clarification"), undefined);
});

await test("a non-TUI request drafts without exposing the installed TUI clarifier", async (t) => {
	const f = await setup(t, "standalone", undefined, "rpc", true);
	await f.session.prompt("/plan");
	await f.plan((ctx) => {
		assert.ok(!names(ctx).includes("ask_user"));
		return submit();
	});
	assert.deepEqual(f.presentedPlans, [draft]);
});

await test("refining uses only the preceding clean plan and the refinement; no second checklist", async (t) => {
	const f = await setup(t);
	await f.enable();
	// The real refinement and the request-only goal can get the same timestamp.
	const timestamp = Date.now();
	t.mock.method(Date, "now", () => timestamp);
	await f.session.prompt("/plan Migrate the schema");
	f.advisor.setResponses([
		approve(concern),
		(ctx) => {
			const message = ctx.messages.at(-1);
			assert.ok(message?.role === "user");
			assert.doesNotMatch(
				JSON.stringify(message),
				/ADDITIONAL_PRIMARY_CONTEXT/,
			);
			const content = message.content;
			const text =
				typeof content === "string"
					? content
					: content
							.map((part) => (part.type === "text" ? part.text : ""))
							.join("");
			const prompt = JSON.parse(text) as {
				draft: string;
				refinement: string;
				goal: string;
			};
			assert.deepEqual(
				{
					draft: prompt.draft,
					refinement: prompt.refinement,
					goal: prompt.goal,
				},
				{
					draft: revised,
					refinement: "Add a canary",
					goal: "Migrate the schema",
				},
			);
			return approve();
		},
	]);
	f.choose(refine, "Add a canary");
	await f.plan(submit(), revise([accepted]), (ctx) => {
		const text = JSON.stringify(ctx.messages);
		assert.match(text, /Roll out gradually/);
		assert.match(text, /Add a canary/);
		assert.match(text, /ADDITIONAL_PRIMARY_CONTEXT/);
		assert.doesNotMatch(
			text,
			/Switch all callers|SECRET_CRITIQUE|Reduces implementation risk|pi-peer-review-refinement-source/,
		);
		return submit(revisedSteps);
	});
	assert.deepEqual(
		f.presentedPlans,
		[revised, revised],
		f.notifications.join("\n"),
	);
});

await test("provider-context additions to a refinement are never authorized for advisor sharing", async (t) => {
	const f = await setup(t);
	await f.enable();
	await f.session.prompt("/plan");
	let audited = false;
	f.advisor.setResponses([
		approve(),
		(ctx) => {
			const text = JSON.stringify(
				ctx.messages.filter(({ role }) => role === "user"),
			);
			assert.doesNotMatch(
				text,
				/PRIMARY_ONLY_APPEND|PRIVATE_APPEND_TARGET|refinement/,
			);
			audited = true;
			return approve();
		},
	]);
	f.choose(refine, "PRIVATE_APPEND_TARGET");
	await f.plan(submit(), (ctx) => {
		assert.match(JSON.stringify(ctx.messages), /PRIMARY_ONLY_APPEND/);
		return submit(revisedSteps);
	});
	assert.equal(audited, true);
	assert.deepEqual(f.presentedPlans, [draft, revised]);
});

await test("native inspection is automatic with or without review, and batch subcalls obey Pi permissions and workspace scope", async (t) => {
	const f = await setup(t);
	await localGit(f.cwd, ["init", "-b", "fixture"]);
	await f.session.prompt("/plan KEEP_THE_EXPLICIT_GOAL");
	const active = f.session.getActiveToolNames();
	await f.plan(
		(ctx) => {
			assert.ok(names(ctx).includes("read"));
			assert.ok(names(ctx).includes(gitTool));
			assert.ok(names(ctx).includes(batchTool));
			assert.ok(
				!names(ctx).some((name) =>
					[
						"powershell",
						"write",
						"edit",
						"unverified_reader",
						"deferred_reader",
					].includes(name),
				),
			);
			return reply(
				[
					fauxThinking("PRIVATE_REASONING_FOR_CONTINUATION"),
					fauxToolCall("read", { path: "AGENTS.md" }),
				],
				{ stopReason: "toolUse" },
			);
		},
		(ctx) => {
			assert.match(
				JSON.stringify(ctx.messages),
				/PRIVATE_REASONING_FOR_CONTINUATION/,
			);
			assert.match(JSON.stringify(ctx.messages), /KEEP_THE_EXPLICIT_GOAL/);
			assert.match(JSON.stringify(ctx.messages.at(-1)), /WORKSPACE_GUIDANCE/);
			return submit();
		},
	);
	assert.equal(f.advisor.state.callCount, 0);
	await f.enable();
	f.advisor.setResponses([
		(ctx) => {
			assert.ok(names(ctx).includes(batchTool));
			assert.ok(!names(ctx).includes("unverified_reader"));
			return useTool(batchTool, {
				calls: [
					{ name: "read", args: { path: "protected.txt" } },
					{ name: "read", args: { path: "../outside.txt" } },
					{ name: "unverified_reader", args: {} },
					{ name: gitTool, args: { operation: "status" } },
				],
			});
		},
		(ctx) => {
			const text = JSON.stringify(ctx.messages.at(-1));
			assert.match(text, /blocked by Pi permissions/);
			assert.match(text, /unverified_reader: unavailable/);
			assert.match(text, /fixture/);
			assert.doesNotMatch(text, /PROTECTED_FILE|OUTSIDE_FILE/);
			return approve();
		},
	]);
	await f.plan(submit());
	assert.equal(f.extensionRuns, 0);
	assert.deepEqual(f.presentedPlans, [draft, draft]);
	assert.doesNotMatch(
		f.publicEvents.join("\n"),
		/PRIVATE_REASONING_FOR_CONTINUATION/,
	);
	assert.deepEqual(f.session.getActiveToolNames(), active);
	assert.ok(
		f.calls.some(
			({ name, parent, path }) =>
				name === "read" &&
				parent?.includes("/") &&
				String(path).endsWith("protected.txt"),
		),
	);
	await f.resume([handoffTool, gitTool, batchTool]);
	f.advisor.setResponses([
		(ctx) => {
			assert.ok(!names(ctx).includes("read"));
			assert.doesNotMatch(JSON.stringify(ctx.messages), /WORKSPACE_GUIDANCE/);
			return approve();
		},
	]);
	await f.plan((ctx) => {
		assert.ok(!names(ctx).includes("read"));
		assert.ok(!names(ctx).includes("bash"));
		return submit();
	});
	assert.match(
		f.status.get("plan-inspection") ?? "",
		/Inspection limited: read, grep, find, ls inactive or unavailable/,
	);
});

await test("a shell is unavailable to both planners, including through batches", async (t) => {
	const f = await setup(t);
	await f.enable();
	await f.session.prompt("/plan");
	const bash = {
		name: "bash",
		args: { command: "echo work > prohibited.txt" },
	};
	await f.plan((ctx) => {
		assert.ok(!names(ctx).includes("bash"));
		return useTool(bash.name, bash.args);
	});
	assert.match(f.notifications.at(-1) ?? "", /unavailable inspection tool/);
	f.advisor.setResponses([
		(ctx) => {
			assert.ok(!names(ctx).includes("bash"));
			return useTool(batchTool, { calls: [bash] });
		},
		(ctx) => {
			assert.match(JSON.stringify(ctx.messages.at(-1)), /bash: unavailable/);
			return approve();
		},
	]);
	await f.plan(
		(ctx) => {
			assert.ok(!names(ctx).includes("bash"));
			return useTool(batchTool, { calls: [bash] });
		},
		(ctx) => {
			assert.match(JSON.stringify(ctx.messages.at(-1)), /bash: unavailable/);
			return submit();
		},
	);
	assert.ok(!f.calls.some(({ name }) => name === "bash"));
	await assert.rejects(readFile(join(f.cwd, "prohibited.txt")), {
		code: "ENOENT",
	});
	assert.deepEqual(f.presentedPlans, [draft]);
});

await test("the planner and advisor can inspect more than twelve times and still publish a plan", async (t) => {
	const f = await setup(t);
	await f.enable();
	await f.session.prompt("/plan");
	await writeFile(join(f.cwd, "batch.txt"), "LATE_BATCH_EVIDENCE");
	const readThirteen = () =>
		reply(
			Array.from({ length: 13 }, () =>
				fauxToolCall("read", { path: "AGENTS.md" }),
			),
			{ stopReason: "toolUse" },
		);
	const assertReadResults = (ctx: TranscriptContext) => {
		const reads = ctx.messages.filter(
			(message) => message.role === "toolResult" && message.toolName === "read",
		);
		assert.equal(reads.length, 13);
		for (const result of reads)
			assert.match(JSON.stringify(result), /WORKSPACE_GUIDANCE/);
	};
	f.advisor.setResponses([
		readThirteen(),
		(ctx) => {
			assertReadResults(ctx);
			return approve();
		},
	]);
	await f.plan(
		readThirteen(),
		(ctx) => {
			assertReadResults(ctx);
			return useTool(batchTool, {
				calls: [
					...Array.from({ length: 4 }, () => ({
						name: "ls",
						args: { path: "." },
					})),
					{ name: "read", args: { path: "batch.txt" } },
				],
			});
		},
		(ctx) => {
			assert.match(JSON.stringify(ctx.messages.at(-1)), /LATE_BATCH_EVIDENCE/);
			return submit();
		},
	);
	assert.deepEqual(f.presentedPlans, [draft], f.notifications.join("\n"));
});

await test("the planner and advisor can each make more than nine requests with accumulated evidence", async (t) => {
	const f = await setup(t);
	await f.enable();
	await f.session.prompt("/plan");
	await writeFile(
		join(f.cwd, "evidence.txt"),
		`${"evidence line\n".repeat(750)}END_OF_EVIDENCE`,
	);
	const read = () => useTool("read", { path: "evidence.txt" });
	const readCount = 12;
	const assertEvidence = (ctx: TranscriptContext) => {
		const reads = ctx.messages.filter(
			(message) => message.role === "toolResult" && message.toolName === "read",
		);
		assert.equal(reads.length, readCount);
		for (const result of reads)
			assert.match(JSON.stringify(result), /END_OF_EVIDENCE/);
	};
	f.advisor.setResponses([
		...Array.from({ length: readCount }, read),
		(ctx) => {
			assertEvidence(ctx);
			return approve(concern);
		},
	]);
	await f.plan(
		...Array.from({ length: readCount }, read),
		(ctx) => {
			assertEvidence(ctx);
			return submit();
		},
		revise(),
	);
	assert.equal(f.primary.state.callCount, readCount + 2);
	assert.equal(f.advisor.state.callCount, readCount + 1);
	assert.deepEqual(f.presentedPlans, [revised], f.notifications.join("\n"));
});

await test("invalid, failed, interrupted and truncated drafts warn without exposing private content", async (t) => {
	const f = await setup(t);
	await f.enable();
	await f.session.prompt("/plan");
	const privatePlan = "Plan:\n1. PRIVATE_DRAFT_TEXT";
	const invalid = "The planner returned an invalid plan draft.";
	const cases = [
		[
			reply("PRIVATE_DRAFT_TEXT\n\nPlan:\n1. Not a submission."),
			`${invalid} Expected a plan_submit call.`,
			true,
		],
		[
			submit({ steps: [] }),
			`${invalid} The plan submission must include at least one step.`,
		],
		[
			submit({ steps: [{ title: "PRIVATE_DRAFT_TEXT\n2. Fake step" }] }),
			`${invalid} Each step needs a nonempty single-line title and, if supplied, detail.`,
		],
		[
			reply(
				{
					...fauxToolCall(submitPlan, draftSteps),
					argumentsError: "PRIVATE_DRAFT_TEXT",
				},
				{ stopReason: "toolUse" },
			),
			`${invalid} The plan submission arguments were not valid JSON.`,
		],
		[
			reply(
				[
					fauxToolCall(submitPlan, draftSteps),
					fauxToolCall("read", { path: "PRIVATE_DRAFT_TEXT" }),
				],
				{ stopReason: "toolUse" },
			),
			`${invalid} Submit the plan in a single call without other tool calls.`,
		],
		[
			reply(
				[
					fauxToolCall(submitPlan, draftSteps),
					fauxToolCall(submitPlan, revisedSteps),
				],
				{ stopReason: "toolUse" },
			),
			`${invalid} Submit the plan in a single call without other tool calls.`,
		],
		[
			reply("Question: PRIVATE_DRAFT_TEXT\nWhat now?"),
			`${invalid} Expected a plan_submit call.`,
			true,
		],
		[
			reply(fauxThinking("PRIVATE_DRAFT_THINKING")),
			`${invalid} The reply contained no visible text.`,
		],
		[
			reply(`${privatePlan}\u001b[0m`),
			`${invalid} The reply contained unsupported control characters.`,
		],
		[
			reply(privatePlan, { stopReason: "toolUse" }),
			`${invalid} The provider reported tool use without a tool call.`,
		],
		[
			reply(privatePlan, {
				stopReason: "error",
				errorMessage: "PRIVATE_PROVIDER_ERROR",
			}),
			"Plan draft request failed.",
		],
		[
			reply(privatePlan, { stopReason: "aborted" }),
			"Plan draft request was interrupted.",
		],
		[
			reply(
				fauxToolCall(submitPlan, { steps: [{ title: "PRIVATE_DRAFT_TEXT" }] }),
				{
					stopReason: "length",
				},
			),
			"Plan draft request reached the output limit.",
		],
	] as const;
	for (const [response, warning, retry] of cases) {
		const before = f.primary.state.callCount;
		await f.plan(response, ...(retry ? [response] : []));
		assert.equal(f.primary.state.callCount - before, retry ? 2 : 1);
		assert.equal(f.notifications.at(-1), `${warning} No plan was published.`);
	}
	const failures = f.session.sessionManager
		.getBranch()
		.flatMap((entry) =>
			entry.type === "custom" && entry.customType === "plan-failure"
				? [entry.data]
				: [],
		);
	assert.deepEqual(
		failures,
		cases.map(([, warning]) => ({
			reason: `${warning} No plan was published.`,
		})),
	);
	assert.deepEqual(f.calls, [], "Invalid submissions must not dispatch tools");
	assert.equal(f.menus, 0);
	assert.equal(f.advisor.state.callCount, 0);
	assert.doesNotMatch(
		JSON.stringify([
			f.notifications,
			f.publicEvents,
			f.session.sessionManager.getBranch(),
		]),
		/PRIVATE_DRAFT_TEXT|PRIVATE_DRAFT_THINKING|PRIVATE_PROVIDER_ERROR|plan-final/,
	);
});

await test("plan debug only previews opt-in rejected draft text in local memory", async (t) => {
	const f = await setup(t, "standalone", undefined, "tui");
	await f.enable();
	await f.session.prompt("/plan");
	await f.plan(reply("PRIVATE_BEFORE_OPT_IN"));
	await f.session.prompt("/plan-debug on");
	await f.session.prompt("/plan-debug");
	assert.equal(f.previews.length, 0);
	await f.plan(
		reply(
			[
				fauxThinking("PRIVATE_DEBUG_REASONING"),
				fauxText("\u001b[31mPRIVATE_DEBUG_TEXT\u001b[0m"),
				fauxToolCall(submitPlan, {
					steps: [],
					private: "PRIVATE_DEBUG_ARGUMENTS",
				}),
			],
			{ stopReason: "toolUse" },
		),
	);
	await f.session.prompt("/plan-debug");
	assert.equal(f.previews.length, 1);
	assert.match(f.previews[0], /^PRIVATE_DEBUG_TEXT *$/m);
	assert.doesNotMatch(
		f.previews[0],
		/PRIVATE_DEBUG_REASONING|PRIVATE_DEBUG_ARGUMENTS/,
	);
	assert.ok(!f.previews[0].includes("\x1b"));
	f.advisor.setResponses([approve(concern)]);
	await f.plan(submit(), reply("Discussion: PRIVATE_DEBUG_REVISION"));
	await f.session.prompt("/plan-debug");
	assert.equal(f.previews.length, 1);
	await f.plan(reply("PRIVATE_CLEARED_TEXT"));
	await f.session.prompt("/plan-debug off");
	await f.session.prompt("/plan-debug");
	assert.equal(f.previews.length, 1);
	assert.doesNotMatch(
		JSON.stringify([
			f.notifications,
			f.publicEvents,
			f.session.sessionManager.getBranch(),
		]),
		/PRIVATE_BEFORE_OPT_IN|PRIVATE_DEBUG_|PRIVATE_CLEARED_TEXT/,
	);
	assert.equal(f.menus, 0);
});

await test("plan debug explains advisor recap validation without exposing revision data", async (t) => {
	const f = await setup(t, "standalone", undefined, "tui");
	await f.enable();
	await f.session.prompt("/plan");
	const advisor = () =>
		f.advisor.setResponses([
			approve(concern, "PRIVATE_SECOND_CONCERN", "PRIVATE_THIRD_CONCERN"),
		]);
	advisor();
	await f.plan(submit(), revise());
	await f.session.prompt("/plan-debug on");
	await f.session.prompt("/plan-debug");
	assert.equal(
		f.previews.length,
		0,
		"Do not recover a report from before opt-in",
	);

	const cases = [
		{
			decisions: undefined,
			expected: [
				"Valid decisions: 0/3",
				"decisions field: missing",
				"Suggestion 3: No matching entry",
			],
		},
		{
			decisions: "PRIVATE_INVALID_DECISIONS",
			expected: ["decisions field: not an array"],
		},
		{
			decisions: [
				accepted,
				{ ...discarded, outcome: "PRIVATE_INVALID_OUTCOME" },
				{ ...discarded, id: 3, reason: "risk" },
				{ ...accepted, id: "PRIVATE_INVALID_ID" },
				null,
			],
			expected: [
				"Valid decisions: 1/3",
				"decisions field: array with 5 entries",
				"Entries that were not objects: 1",
				"Entries with missing or invalid IDs: 1",
				"Suggestion 1: Valid",
				"Suggestion 2: Missing or invalid outcome",
				"Suggestion 3: Missing or invalid reason code for this outcome",
			],
		},
		{
			decisions: [
				accepted,
				accepted,
				{ ...discarded, suggestion: "PRIVATE_INVALID_CODE" },
			],
			expected: [
				"Suggestion 1: Duplicate ID",
				"Suggestion 2: Missing or invalid suggestion code",
			],
		},
	];
	for (const { decisions, expected } of cases) {
		advisor();
		const calls = f.primary.state.callCount;
		await f.plan(submit(), revise(decisions));
		assert.equal(
			f.primary.state.callCount - calls,
			2,
			"Debug never retries the revision",
		);
		assert.equal(f.presentedPlans.at(-1), revised);
		await f.session.prompt("/plan-debug");
		const preview = f.previews.at(-1) ?? "";
		assert.match(preview, /Plan Advisor diagnostics/);
		for (const line of expected) assert.ok(preview.includes(line), preview);
		assert.doesNotMatch(preview, /SECRET_CRITIQUE|PRIVATE_|Roll out gradually/);
	}
	assert.equal(f.previews.length, cases.length);
	assert.doesNotMatch(
		JSON.stringify([
			f.notifications,
			f.publicEvents,
			f.session.sessionManager.getBranch(),
		]),
		/decisions field:|Duplicate ID|SECRET_CRITIQUE|PRIVATE_INVALID_/,
	);

	f.advisor.setResponses([approve()]);
	await f.plan(submit());
	await f.session.prompt("/plan-debug");
	assert.equal(
		f.previews.length,
		cases.length,
		"The next plan clears the report",
	);
	advisor();
	await f.plan(submit(), revise());
	await f.session.prompt("/plan-debug off");
	await f.session.prompt("/plan-debug");
	assert.equal(f.previews.length, cases.length, "Opting out clears the report");
});

await test(
	"disabling plan debug clears rejected prose even during a pending retry",
	{ timeout: 8_000 },
	async (t) => {
		const f = await setup(t, "standalone", undefined, "tui");
		await f.session.prompt("/plan");
		await f.session.prompt("/plan-debug on");
		let retryStarted = () => {};
		const started = new Promise<void>((resolve) => {
			retryStarted = resolve;
		});
		let release = () => {};
		const wait = new Promise<void>((resolve) => {
			release = resolve;
		});
		const run = f.plan(reply("PRIVATE_CLEARED_IN_FLIGHT"), async () => {
			retryStarted();
			await wait;
			return reply(fauxThinking("No visible retry text"));
		});
		try {
			await started;
			await f.session.prompt("/plan-debug off");
			await f.session.prompt("/plan-debug on");
		} finally {
			release();
		}
		await run;
		assert.match(f.notifications.at(-1) ?? "", /no visible text/);
		await f.session.prompt("/plan-debug");
		assert.equal(f.previews.length, 0);
		assert.match(
			f.notifications.at(-1) ?? "",
			/No rejected draft or advisor diagnostics to preview/,
		);
	},
);

await test("plan debug preview cannot be enabled through RPC", async (t) => {
	const f = await setup(t);
	await f.session.prompt("/plan-debug on");
	assert.match(f.notifications.at(-1) ?? "", /local terminal only/);
});

await test("failed advisor or invalid revision leaves nothing to execute or replay", async (t) => {
	const f = await setup(t);
	await f.enable();
	await f.session.prompt("/plan");
	f.advisor.setResponses([reply("MALFORMED_SECRET_FEEDBACK")]);
	await f.plan(submit());
	assert.match(f.notifications.at(-1) ?? "", /Advisor unavailable/);
	f.advisor.setResponses([approve(concern)]);
	await f.plan(
		submit(),
		reply("INVALID_PRIVATE_REVISION"),
		reply("INVALID_PRIVATE_REVISION"),
	);
	assert.equal(
		f.notifications.at(-1),
		"No valid revision after advisor feedback. Expected a plan_submit call. No plan was published.",
	);
	f.advisor.setResponses([approve(concern)]);
	await f.plan(
		submit(),
		submit({
			steps: [{ title: "INVALID_PRIVATE_REVISION", detail: "\u001b[0m" }],
		}),
	);
	assert.equal(
		f.notifications.at(-1),
		"No valid revision after advisor feedback. Each step needs a nonempty single-line title and, if supplied, detail. No plan was published.",
	);
	f.advisor.setResponses([approve(concern)]);
	await f.plan(
		submit(),
		reply(revised, {
			stopReason: "error",
			errorMessage: "PRIVATE_REVISION_ERROR",
		}),
	);
	assert.equal(
		f.notifications.at(-1),
		"Plan revision request failed. No plan was published.",
	);
	assert.equal(f.menus, 0);
	assert.doesNotMatch(
		JSON.stringify([
			f.notifications,
			f.publicEvents,
			f.session.sessionManager.getBranch(),
		]),
		/Plan Advisor:|SECRET_CRITIQUE|MALFORMED_SECRET_FEEDBACK|INVALID_PRIVATE_REVISION|PRIVATE_REVISION_ERROR|Switch all callers|Roll out gradually/,
	);
});

await test("cancelling a private review never falls back to its draft", async (t) => {
	const f = await setup(t);
	await f.enable();
	await f.session.prompt("/plan");
	let start: () => void = () => {};
	const started = new Promise<void>((resolve) => {
		start = resolve;
	});
	let release: () => void = () => {};
	const blocked = new Promise<void>((resolve) => {
		release = resolve;
	});
	try {
		f.advisor.setResponses([
			async () => {
				start();
				await blocked;
				return approve(concern);
			},
		]);
		const turn = f.plan(submit());
		await started;
		await f.session.abort();
		await turn;
		assert.equal(f.menus, 0);
		assert.equal(f.status.get("plan-advisor"), undefined);
		assert.match(f.notifications.at(-1) ?? "", /cancelled/);
		assert.doesNotMatch(f.notifications.join("\n"), /Plan Advisor:/);
		assert.doesNotMatch(
			f.publicEvents.join("\n"),
			/Switch all callers|SECRET_CRITIQUE/,
		);
	} finally {
		release();
	}
});

await test("advisor settings are checked after guidance and before subsequent requests", async (t) => {
	const f = await setup(t);
	const file = join(f.home, "plan-advisor.json");
	const disable = () =>
		writeFile(
			file,
			JSON.stringify({ version: 2, enabled: false, model: f.model }),
		);
	await f.enable();
	await f.session.prompt("/plan");
	f.onInspectionResult((name) => (name === "read" ? disable() : undefined));
	await f.plan(submit());
	assert.equal(f.advisor.state.callCount, 0);
	assert.equal(f.menus, 0);
	await f.enable();
	f.onInspectionResult(undefined);
	f.advisor.setResponses([
		async () => {
			await writeFile(
				file,
				JSON.stringify({
					version: 2,
					enabled: true,
					model: { ...f.model, model: "other" },
				}),
			);
			return useTool("read", { path: "AGENTS.md" });
		},
	]);
	await f.plan(submit());
	assert.equal(f.advisor.state.callCount, 1);
	assert.equal(f.calls.filter(({ name }) => name === "read").length, 2);
	assert.equal(f.menus, 0);
	await f.enable();
	f.advisor.setResponses([
		async () => {
			await disable();
			return approve(concern);
		},
	]);
	await f.plan(submit());
	assert.equal(f.menus, 0);
});

await test("toggling Plan Mode off aborts a draft before it can reach the advisor", async (t) => {
	const f = await setup(t);
	await f.enable();
	await f.session.prompt("/plan");
	let started = () => {};
	const ready = new Promise<void>((resolve) => {
		started = resolve;
	});
	let release = () => {};
	const wait = new Promise<void>((resolve) => {
		release = resolve;
	});
	try {
		const run = f.plan(async () => {
			started();
			await wait;
			return submit();
		});
		await ready;
		const runner = f.session.extensionRunner;
		const toggle = runner.getShortcuts({}).get("ctrl+alt+p");
		assert.ok(toggle);
		await toggle.handler(runner.createContext());
		await run;
		assert.equal(f.advisor.state.callCount, 0);
		assert.equal(f.menus, 0);
	} finally {
		release();
	}
});

await test("revoked inspection evidence stays out of advisor requests, including earlier batch entries", async (t) => {
	const f = await setup(t);
	await f.enable();
	await localGit(f.cwd, ["init", "-b", "fixture"]);
	await f.session.prompt("/plan");
	const original = f.session.getActiveToolNames();
	const disableRead = () =>
		f.session.setActiveToolsByName(original.filter((name) => name !== "read"));
	f.onInspectionResult((name) => {
		if (name === "read") disableRead();
	});
	await f.plan(submit());
	assert.equal(f.advisor.state.callCount, 0);
	f.session.setActiveToolsByName(original);
	f.onInspectionResult((name) => {
		if (name === gitTool) disableRead();
	});
	f.advisor.setResponses([
		useTool(batchTool, {
			calls: [
				{ name: "read", args: { path: "AGENTS.md" } },
				{ name: gitTool, args: { operation: "status" } },
			],
		}),
	]);
	await f.plan(submit());
	assert.equal(f.advisor.state.callCount, 1);
	assert.equal(f.menus, 0);
});

await test("ordinary and custom follow-ups keep clean plan context and do not start an empty handoff", async (t) => {
	const f = await setup(t);
	await f.enable();
	await f.session.prompt("/plan");
	f.advisor.setResponses([approve(concern)]);
	await f.plan(submit(), revise());
	f.primary.setResponses([
		(ctx) => {
			assert.deepEqual(names(ctx), []);
			assert.match(
				JSON.stringify(ctx.messages),
				/BACKGROUND_FIXTURE|Roll out gradually/,
			);
			assert.doesNotMatch(
				JSON.stringify(ctx.messages),
				/Switch all callers|SECRET_CRITIQUE/,
			);
			return reply("Background acknowledged");
		},
	]);
	await f.session.sendCustomMessage(
		{ customType: "fixture", content: "BACKGROUND_FIXTURE", display: false },
		{ triggerTurn: true },
	);
	assert.match(f.publicEvents.join("\n"), /Background acknowledged/);
	await f.session.prompt("/plan");
	f.primary.setResponses([
		(ctx) => {
			assert.match(JSON.stringify(ctx.messages), /Roll out gradually/);
			assert.doesNotMatch(
				JSON.stringify(ctx.messages),
				/Switch all callers|− |\+ 2\./,
			);
			return reply("That is why.");
		},
	]);
	await f.session.prompt("Why step two?");
	assert.match(f.publicEvents.join("\n"), /That is why/);
});

await test("only the primary gets native images and private evidence survives into revision", async (t) => {
	const f = await setup(t);
	await f.enable();
	await f.session.prompt("/plan");
	await writeFile(
		join(f.cwd, "evidence.txt"),
		"Workspace fixture has dummy value PRIMARY_EVIDENCE_FIXTURE followed by REDACTION_SENTINEL",
	);
	await writeFile(
		join(f.cwd, "image.png"),
		Buffer.from(
			"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC",
			"base64",
		),
	);
	f.advisor.setResponses([
		useTool("read", { path: "image.png" }),
		(ctx) => {
			assert.doesNotMatch(
				JSON.stringify(ctx.messages),
				/PRIMARY_EVIDENCE_FIXTURE|"type":"image"/,
			);
			return approve(concern);
		},
	]);
	let authorEvidence = "";
	await f.plan(
		useTool("read", { path: "evidence.txt" }),
		useTool("read", { path: "image.png" }),
		(ctx) => {
			authorEvidence = JSON.stringify(
				ctx.messages.filter((msg) => msg.role === "toolResult"),
			);
			return submit();
		},
		(ctx) => {
			assert.match(JSON.stringify(ctx.messages), /PRIMARY_EVIDENCE_FIXTURE/);
			assert.match(JSON.stringify(ctx.messages), /evidence\.txt/);
			assert.match(JSON.stringify(ctx.messages), /REDACTION_APPLIED/);
			assert.doesNotMatch(JSON.stringify(ctx.messages), /REDACTION_SENTINEL/);
			assert.deepEqual(names(ctx), [submitPlan]);
			return revise([
				{ ...accepted, reason: "Reduces risk around PRIMARY_EVIDENCE_FIXTURE" },
			]);
		},
	);
	assert.deepEqual(f.presentedPlans, [revised]);
	assert.equal(
		f.notifications.at(-1),
		"Plan Advisor:\nSuggestion 1: Not reported",
	);
	assert.doesNotMatch(
		f.notifications.join("\n"),
		/PRIMARY_EVIDENCE_FIXTURE|REDACTION_APPLIED/,
	);
	assert.match(authorEvidence, /"type":"image"/);
	assert.match(authorEvidence, /REDACTION_APPLIED/);
	assert.doesNotMatch(authorEvidence, /REDACTION_SENTINEL/);
	assert.doesNotMatch(
		JSON.stringify(f.session.sessionManager.getBranch()),
		/PRIMARY_EVIDENCE_FIXTURE/,
	);
});

await test("advisor-directed revision cannot dispatch tools", async (t) => {
	const f = await setup(t);
	await f.enable();
	await f.session.prompt("/plan");
	f.advisor.setResponses([approve(concern)]);
	await f.plan(
		submit(),
		useTool("write", { path: "never.txt", content: "blocked" }),
	);
	assert.equal(f.menus, 0);
	assert.equal(
		f.calls.some(({ name }) => name === "write"),
		false,
	);
	assert.match(f.notifications.at(-1) ?? "", /No valid revision/);
});

await test("large plans reach the advisor without a local context estimate and can be published", async (t) => {
	const f = await setup(t, "standalone", 1500);
	await f.enable();
	await f.session.prompt("/plan");
	const detail = "Check this fixture. ".repeat(3500).trimEnd();
	const longDraft = `Plan:\n1. **Verify.** ${detail}`;
	f.advisor.setResponses([
		(ctx) => {
			assert.match(JSON.stringify(ctx.messages), /Check this fixture/);
			return approve();
		},
	]);
	await f.plan(submit({ steps: [{ title: "Verify.", detail }] }));
	assert.equal(f.advisor.state.callCount, 1);
	assert.deepEqual(f.presentedPlans, [longDraft], f.notifications.join("\n"));
});

await test(
	"inspections cannot continue drafting after a model switch or cancellation",
	{ timeout: 5000 },
	async (t) => {
		const f = await setup(t);
		await f.session.prompt("/plan");
		const read = useTool("read", { path: "AGENTS.md" });
		f.onInspectionResult(async () => {
			await f.session.setModel(f.advisor.getModel());
		});
		await f.plan(read);
		assert.equal(f.session.model?.provider, f.advisor.getModel().provider);
		assert.match(f.notifications.at(-1) ?? "", /Primary model changed/);
		await f.session.setModel(f.primary.getModel());
		let start = () => {};
		const started = new Promise<void>((resolve) => {
			start = resolve;
		});
		let release = () => {};
		const blocked = new Promise<void>((resolve) => {
			release = resolve;
		});
		try {
			f.onInspectionResult(() => {
				start();
				return blocked;
			});
			const turn = f.plan(read, submit());
			await started;
			await f.session.abort();
			await turn;
			assert.equal(f.primary.state.callCount, 2);
			assert.match(f.notifications.at(-1) ?? "", /Planning cancelled/);
			assert.equal(f.menus, 0);
		} finally {
			release();
		}
	},
);

await test("a permission-denied bridge cannot continue drafting in public", async (t) => {
	const f = await setup(t);
	await f.session.prompt("/plan");
	f.denyBridge();
	await f.plan(
		useTool("read", { path: "AGENTS.md" }),
		reply("SHOULD_NOT_STREAM"),
	);
	assert.equal(f.primary.state.callCount, 1);
	assert.match(f.notifications.at(-1) ?? "", /blocked by a tool permission/);
	assert.doesNotMatch(f.publicEvents.join("\n"), /SHOULD_NOT_STREAM/);
});

await test("an inactive dispatch tool never sends the request to the public model or permits Execute", async (t) => {
	const f = await setup(t);
	await f.session.prompt("/plan");
	await f.resume(["read"]);
	await f.session.prompt("PRIVATE_USER_REQUEST");
	assert.equal(f.primary.state.callCount, 0);
	assert.equal(f.menus, 0);
	assert.match(f.notifications.at(-1) ?? "", /could not start/);
});

await test("replay restores selection, keeps clean printed text and preserves non-bridge tool pairing", async (t) => {
	const f = await setup(t);
	f.primary.setResponses([reply("Initial response")]);
	await f.session.prompt("Initial request");
	const assistant = f.session.state.messages.findLast(
		(message) => message.role === "assistant",
	);
	assert.ok(assistant);
	const sm = f.session.sessionManager;
	const timestamp = Date.now();
	const calls = [
		fauxToolCall(handoffTool, {}, { id: "legacy-bridge" }),
		fauxToolCall("read", { path: "file.txt" }, { id: "legacy-read" }),
	];
	sm.appendMessage({ ...assistant, stopReason: "toolUse", content: calls });
	for (const { id, name } of calls)
		sm.appendMessage({
			role: "toolResult",
			toolCallId: id,
			toolName: name,
			content: [{ type: "text", text: "Fixture result" }],
			isError: false,
			timestamp,
		});
	sm.appendCustomEntry("plan-printed-clean", { timestamp, text: revised });
	sm.appendMessage({
		...assistant,
		provider: "pi-private-plan-prior",
		timestamp,
		content: [{ type: "text", text: legacyDiff }],
	});
	const model = f.advisor.getModel();
	sm.appendCustomEntry("plan-primary-selection", {
		provider: model.provider,
		modelId: model.id,
		thinking: "off",
	});
	sm.appendModelChange("pi-private-plan", "local-dispatch");
	await f.resume();
	assert.equal(f.session.model?.provider, model.provider);
	let sent = "";
	f.advisor.setResponses([
		(ctx) => {
			sent = JSON.stringify(ctx.messages);
			return reply("Acknowledged");
		},
	]);
	await f.session.prompt("Why gradual rollout?");
	assert.match(sent, /Roll out gradually/);
	assert.doesNotMatch(sent, /legacy-bridge|Switch all callers|− |\+ 2\./);
	assert.match(sent, /"type":"toolCall","id":"legacy-read"/);
	assert.match(sent, /"toolCallId":"legacy-read"/);
});

await test("Plan Mode still prevents starting a peer review without intercepting operator pushes", async (t) => {
	const f = await setup(t, "package");
	await f.session.prompt("/plan");
	await f.session.prompt("/peer-review");
	assert.match(f.notifications.at(-1) ?? "", /Exit Plan Mode/);
	const intercepted = await f.session.extensionRunner.emitUserBash({
		type: "user_bash",
		cwd: f.cwd,
		command: "git push",
		excludeFromContext: false,
	});
	assert.equal(intercepted, undefined);
	assert.equal(f.primary.state.callCount, 0);
});

async function processFixture(t: TestContext) {
	const cwd = await mkdtemp(join(tmpdir(), "plan-output-"));
	t.after(() => rm(cwd, { recursive: true, force: true, maxRetries: 5 }));
	const home = join(cwd, "agent");
	await mkdir(home);
	await writeFile(
		join(home, "plan-advisor.json"),
		JSON.stringify({
			version: 2,
			enabled: true,
			model: { provider: "rpc-advisor", model: "test" },
		}),
	);
	return [
		"--experimental-strip-types",
		fileURLToPath(new URL("../fixtures/plan-rpc.mjs", import.meta.url)),
		cwd,
		home,
	];
}
await test(
	"real Pi print emits only the final plan and exits nonzero on advisor or draft failure",
	{ timeout: 15_000 },
	async (t) => {
		const args = await processFixture(t);
		const run = (mode: string) =>
			promisify(execFile)(process.execPath, [...args, mode], {
				timeout: 12_000,
				windowsHide: true,
			});
		const { stdout, stderr } = await run("print");
		assert.equal(stdout.trim().replace(/\r\n/g, "\n"), processFinalPlan);
		const recovered = await run("print-recover");
		assert.equal(
			recovered.stdout.trim().replace(/\r\n/g, "\n"),
			processFinalPlan,
		);
		assert.equal(recovered.stderr.trim(), "");
		assert.doesNotMatch(
			stderr,
			/Plan Advisor:|Reduce rollout or migration risk/,
		);
		for (const [mode, warning] of [
			["print-fail", "Plan Advisor unavailable. No plan was published."],
			["print-draft-fail", "Plan draft request failed. No plan was published."],
			[
				"print-draft-invalid",
				"The planner returned an invalid plan draft. Expected a plan_submit call. No plan was published.",
			],
		]) {
			await assert.rejects(run(mode), (error: unknown) => {
				const failed = error as {
					code: number;
					stdout: string;
					stderr: string;
				};
				assert.equal(failed.code, 1);
				assert.equal(failed.stdout.trim(), "");
				assert.equal(failed.stderr.trim(), warning);
				return true;
			});
		}
	},
);

await test(
	"real Pi RPC shows the recap before the menu but replays only the final plan",
	{ timeout: 15_000 },
	async (t) => {
		const child = spawn(process.execPath, await processFixture(t), {
			windowsHide: true,
			stdio: ["pipe", "pipe", "pipe"],
		});
		const exited = once(child, "close");
		t.after(async () => {
			if (child.exitCode === null && !child.signalCode) child.kill();
			await exited;
		});
		const send = (command: object) =>
			child.stdin.write(`${JSON.stringify(command)}\n`);
		let stderr = "";
		child.stderr.setEncoding("utf8").on("data", (text: string) => {
			stderr += text;
		});
		const lines = createInterface({ input: child.stdout });
		let entries: string | undefined;
		const output: string[] = [];
		let menuIndex = -1;
		let recapIndex = -1;
		let lastFinal = -1;
		send({ type: "prompt", id: "prompt", message: "Plan my migration" });
		for await (const line of lines) {
			const event = JSON.parse(line) as {
				type: string;
				method?: string;
				options?: string[];
				id?: string;
				success?: boolean;
				message?: { customType?: string } | string;
			};
			output.push(line);
			if (
				event.type === "extension_ui_request" &&
				event.method === "notify" &&
				typeof event.message === "string" &&
				event.message.startsWith("Plan Advisor:")
			) {
				recapIndex = output.length - 1;
				assert.equal(
					event.message,
					"Plan Advisor:\nSuggestion 1: Accepted — Reduce rollout or migration risk — Reduces implementation risk",
				);
			}
			if (
				event.type === "message_end" &&
				typeof event.message === "object" &&
				event.message.customType === "plan-final"
			)
				lastFinal = output.length - 1;
			if (
				event.type === "extension_ui_request" &&
				event.method === "select" &&
				event.options?.includes(execute)
			) {
				menuIndex = output.length - 1;
				send({ type: "extension_ui_response", id: event.id, value: stay });
			}
			if (event.type === "agent_settled")
				send({ type: "get_entries", id: "replay" });
			if (event.type === "response" && event.id === "replay") {
				entries = line;
				child.stdin.end();
			}
		}
		assert.ok(entries, stderr);
		assert.ok(
			lastFinal >= 0 && recapIndex > lastFinal && menuIndex > recapIndex,
		);
		assert.doesNotMatch(
			entries,
			/Plan Advisor:|Reduce rollout or migration risk|Reduces implementation risk/,
		);
		assert.doesNotMatch(
			output.join("\n"),
			/PRIVATE_RPC_|extension_error|Remove this line|⟦/,
		);
		assert.doesNotMatch(
			output
				.filter((line) => line.includes('"type":"message_update"'))
				.join("\n"),
			/Remove this line|Keep this line instead/,
		);
		assert.equal(
			JSON.parse(output[lastFinal]).message.content,
			processFinalPlan,
		);
		const replay = JSON.parse(entries).data.entries as {
			customType?: string;
			content?: string;
		}[];
		assert.deepEqual(
			replay
				.filter(({ customType }) => customType === "plan-final")
				.map(({ content }) => content),
			[processFinalPlan],
		);
	},
);

await test("structured titles preserve literal globs in the plan, execution input and checklist", async (t) => {
	const f = await setup(t);
	await f.session.prompt("/plan");
	f.choose(execute);
	const titles = [
		"Inspect `src/**/*.ts`",
		"Verify a trailing *",
		"Compare `__tests__/**/*.ts`",
	];
	let executionInput = "";
	await f.plan(submit({ steps: titles.map((title) => ({ title })) }), (ctx) => {
		executionInput = JSON.stringify(ctx.messages);
		return reply("Inspected the matching files.");
	});
	const [plan] = f.presentedPlans;
	assert.ok(plan);
	for (const title of titles) {
		assert.ok(plan.includes(title), plan);
		assert.ok(executionInput.includes(title), executionInput);
	}
	assert.deepEqual(
		f.widget,
		titles.map((title, i) => `☐ ${i + 1}. <b>${title}</b>`),
	);
	initTheme("dark", false);
	const rendered = stripVTControlCharacters(
		new Markdown(plan, 0, 0, getMarkdownTheme()).render(80).join("\n"),
	);
	assert.match(rendered, /Inspect src\/\*\*\/\*\.ts/);
	assert.match(rendered, /Verify a trailing \*\s*$/m);
	assert.match(rendered, /Compare __tests__\/\*\*\/\*\.ts/);
});

await test("structured steps supply one canonical plan and checklist with application-owned numbering", () => {
	assert.deepEqual(
		parsePlanSubmission(
			{
				goal: " Cut over ",
				constraints: "No downtime",
				steps: [
					{
						title: "Switch traffic.",
						detail: "Only after `replica` is healthy.",
					},
					{ title: "Verify." },
				],
			},
			false,
		),
		{
			plan: {
				text: "Plan:\nGoal: Cut over\nConstraints: No downtime\n1. **Switch traffic.** Only after `replica` is healthy.\n2. **Verify.**",
				steps: [
					{
						step: 1,
						title: "Switch traffic.",
						text: "**Switch traffic.** Only after `replica` is healthy.",
						completed: false,
					},
					{ step: 2, title: "Verify.", text: "**Verify.**", completed: false },
				],
			},
			decisions: undefined,
		},
	);
});

await test("structured plan validation does not trust provider schema enforcement", () => {
	for (const args of [
		"Plan:\n1. Verify",
		{ steps: [{ title: " " }] },
		{ steps: [{ title: "Verify.", step: 0 }] },
		{ steps: [{ title: "Verify.", detail: 1 }] },
		{ steps: [{ title: "Verify.", detail: "\u2028another line" }] },
		{ steps: [{ title: "Verify." }], goal: "Hidden\n1. extra step" },
		{ steps: [{ title: "Verify." }], decisions: [] },
	])
		assert.ok("error" in parsePlanSubmission(args, false));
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
