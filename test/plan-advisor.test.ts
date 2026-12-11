import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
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
import { CompletionScanner, extractPlan } from "../src/plan-mode/utils.ts";

const root = fileURLToPath(new URL("../", import.meta.url));
const entry = fileURLToPath(
	new URL("../src/plan-mode/index.ts", import.meta.url),
);
const draft =
	"Plan:\nGoal: Move safely\n1. **Prepare.**\n2. **Switch all callers.**";
const revised =
	"## Plan:\nGoal: Move safely\n1. **Prepare.**\n2. **Roll out gradually.**";
const legacyDiff =
	"⟦+## ⟧Plan:\nGoal: Move safely\n1. **Prepare.**\n− 2. **Switch all callers.**\n+ 2. **Roll out gradually.**";
const processFinalPlan = "Plan:\n1. Keep this line instead.";
const concern = "SECRET_CRITIQUE: rollback is missing";
const deniedBash = "printf '%s\\n' DENIED_BASH_OUTPUT";
const execute = "Execute the plan (track progress)";
const stay = "Stay in plan mode";
const refine = "Refine the plan";
const useTool = (name: string, args = {}) =>
	reply(fauxToolCall(name, args), { stopReason: "toolUse" });
const approve = (...concerns: string[]) => reply(JSON.stringify({ concerns }));
const revise = (plan: string, decisions?: unknown) =>
	reply(JSON.stringify({ plan, decisions }));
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
	const settings = SettingsManager.inMemory({
		retry: { enabled: false },
		packages: source === "standalone" ? [] : [root],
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
			const hideBash = messages.some((message) => message.role === "toolResult" && JSON.stringify(message.content).includes("HIDE_BASH_FROM_NEXT_PLAN_REQUEST"));
			return { messages: structuredClone(messages).flatMap((message) => {
				if (hideBash && message.role === "system") return [{ ...message, toolsAdded: message.toolsAdded?.filter(({ name }) => name !== "bash") }];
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
		noExtensions: source === "standalone",
		settingsManager: settings,
		additionalExtensionPaths: [
			inject,
			...(source === "standalone" ? [entry] : []),
			redact,
		],
		extensionFactories: [
			(pi) => {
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
					if (event.toolName === "bash" && event.input.command === deniedBash)
						return { block: true, reason: "Fixture Bash denial" };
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
	const ui: Pick<
		ExtensionUIContext,
		| "select"
		| "input"
		| "confirm"
		| "editor"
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
			mode: "rpc",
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
	await f.plan(reply(draft));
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
	await f.plan(reply(draft));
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
			return reply([
				fauxThinking("HIDDEN_THINKING"),
				fauxText(`DRAFT_PREAMBLE\n\n${draft}`),
			]);
		},
		(ctx) => {
			assert.deepEqual(names(ctx), []);
			const prompt = ctx.messages.at(-1);
			assert.ok(prompt?.role === "user" && typeof prompt.content === "string");
			assert.deepEqual(JSON.parse(prompt.content).concerns, [
				{ id: 1, text: concern },
				{ id: 2, text: "SECRET_CRITIQUE: add another test cluster" },
			]);
			return revise(`REVISION_RATIONALE\n\n${revised}`, [discarded, accepted]);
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
		/Switch all callers|SECRET_CRITIQUE|HIDDEN_THINKING|DRAFT_PREAMBLE|REVISION_RATIONALE|Reduces implementation risk|Already covered by the plan|plan-todo-list/;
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
		await f.plan(reply(draft), revise(revised, decisions));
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
	await f.plan(reply(draft));
	assert.doesNotMatch(f.notifications.join("\n"), /Plan Advisor:/);
	await f.enable();
	f.advisor.setResponses([approve()]);
	const before = f.primary.state.callCount;
	await f.plan(reply(draft));
	assert.equal(
		f.primary.state.callCount - before,
		1,
		"Empty review does not trigger a revision",
	);
	assert.equal(f.notifications.at(-1), "Plan Advisor: No material gaps found.");
	assert.deepEqual(f.presentedPlans, [draft, draft]);
});

await test("the primary receives an unfenced plan example and Markdown headings work in both draft and revision", async (t) => {
	const f = await setup(t);
	await f.enable();
	await f.session.prompt("/plan");
	const markdownDraft = draft.replace("Plan:", "## Plan");
	const markdownRevision = revised.replace("## Plan:", "**Plan**:");
	const author =
		(response: ReturnType<typeof reply>) => (ctx: TranscriptContext) => {
			assert.match(getCurrentSystemPrompt(ctx.messages), /^Plan:\n1\. \*\*/m);
			return response;
		};
	f.advisor.setResponses([approve(concern)]);
	await f.plan(author(reply(markdownDraft)), author(revise(markdownRevision)));
	assert.equal(f.advisor.state.callCount, 1, f.notifications.join("\n"));
	assert.equal(f.menus, 1, f.notifications.join("\n"));
	const final = f.session.sessionManager.getBranch().at(-1);
	assert.ok(
		final?.type === "custom_message" && final.customType === "plan-final",
	);
	assert.equal(final.content, markdownRevision);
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
	await f.plan(reply(draft), revise(revised));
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
		return reply(revised);
	});
	assert.ok(checked);
	assert.deepEqual(f.presentedPlans, [revised, revised]);
});

await test("clarifying questions are published without review or an execution prompt", async (t) => {
	const f = await setup(t);
	await f.enable();
	await f.session.prompt("/plan");
	const question = `Given ${"the migration constraints, ".repeat(40)}what is the downtime limit?`;
	await f.plan(reply(`Question:\t ${question}`));
	await f.plan(reply("Question: What is the downtime limit"));
	assert.match(f.notifications.at(-1) ?? "", /invalid plan draft/);
	assert.equal(f.advisor.state.callCount, 0);
	assert.equal(f.menus, 0);
	assert.ok(f.publicEvents.join("\n").includes(question));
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
	await f.plan(reply(draft), revise(revised, [accepted]), (ctx) => {
		const text = JSON.stringify(ctx.messages);
		assert.match(text, /Roll out gradually/);
		assert.match(text, /Add a canary/);
		assert.match(text, /ADDITIONAL_PRIMARY_CONTEXT/);
		assert.doesNotMatch(
			text,
			/Switch all callers|SECRET_CRITIQUE|Reduces implementation risk|pi-peer-review-refinement-source/,
		);
		return reply(revised);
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
	await f.plan(reply(draft), (ctx) => {
		assert.match(JSON.stringify(ctx.messages), /PRIMARY_ONLY_APPEND/);
		return reply(revised);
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
			return reply(draft);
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
	await f.plan(reply(draft));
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
		return reply(draft);
	});
	assert.match(
		f.status.get("plan-inspection") ?? "",
		/Inspection limited: read, grep, find, ls inactive or unavailable/,
	);
});

await test("the planner can use active Bash, but the advisor cannot", async (t) => {
	const f = await setup(t);
	await f.enable();
	await f.session.prompt("/plan");
	const command = "printf '%s\\n' PRIVATE_BASH_RESULT";
	f.advisor.setResponses([
		(ctx) => {
			assert.ok(!names(ctx).includes("bash"));
			assert.doesNotMatch(JSON.stringify(ctx.messages), /PRIVATE_BASH_RESULT/);
			assert.equal(f.status.get("plan-inspection"), undefined);
			assert.match(
				f.status.get("plan-advisor-inspection") ?? "",
				/Advisor inspection limited: grep, find, ls inactive or unavailable/,
			);
			return useTool(batchTool, {
				calls: [{ name: "bash", args: { command } }],
			});
		},
		(ctx) => {
			assert.match(JSON.stringify(ctx.messages.at(-1)), /bash: unavailable/);
			return approve();
		},
	]);
	await f.plan(
		(ctx) => {
			assert.ok(names(ctx).includes("bash"));
			return reply(
				[
					fauxToolCall("bash", { command }),
					fauxToolCall("bash", { command: deniedBash }),
				],
				{ stopReason: "toolUse" },
			);
		},
		(ctx) => {
			const results = ctx.messages.filter(
				(message) =>
					message.role === "toolResult" && message.toolName === "bash",
			);
			assert.equal(results.length, 2);
			assert.ok(
				results[0].role === "toolResult" && results[1].role === "toolResult",
			);
			assert.equal(results[0].isError, false);
			assert.match(JSON.stringify(results[0].content), /PRIVATE_BASH_RESULT/);
			assert.equal(results[1].isError, true);
			assert.match(
				JSON.stringify(results[1].content),
				/blocked by Pi permissions/,
			);
			return reply(draft);
		},
	);
	assert.deepEqual(f.presentedPlans, [draft]);
	assert.equal(f.status.get("plan-inspection"), undefined);
	assert.equal(f.status.get("plan-advisor-inspection"), undefined);
	const calls = f.calls.filter(({ name }) => name === "bash");
	assert.equal(calls.length, 2);
	assert.ok(calls.every(({ parent }) => parent));
});

await test("a request filter removing Bash updates planner status and blocks it in the batch", async (t) => {
	const f = await setup(t);
	await f.resume([
		"bash",
		"read",
		"grep",
		"find",
		"ls",
		gitTool,
		batchTool,
		handoffTool,
	]);
	await f.session.prompt("/plan");
	await f.plan(
		(ctx) => {
			assert.ok(names(ctx).includes("bash"));
			return useTool("bash", {
				command: "echo HIDE_BASH_FROM_NEXT_PLAN_REQUEST",
			});
		},
		(ctx) => {
			assert.ok(!names(ctx).includes("bash"));
			assert.ok(names(ctx).includes(batchTool));
			assert.match(
				f.status.get("plan-inspection") ?? "",
				/Inspection limited: bash inactive or unavailable/,
			);
			return useTool(batchTool);
		},
		(ctx) => {
			const listing = JSON.stringify(ctx.messages.at(-1));
			assert.match(listing, /read/);
			assert.doesNotMatch(listing, /bash/);
			return useTool(batchTool, {
				calls: [{ name: "bash", args: { command: "echo UNDECLARED_BASH" } }],
			});
		},
		(ctx) => {
			assert.match(JSON.stringify(ctx.messages.at(-1)), /bash: unavailable/);
			return reply(draft);
		},
	);
	assert.deepEqual(f.presentedPlans, [draft]);
	assert.equal(f.calls.filter(({ name }) => name === "bash").length, 1);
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
			return reply(draft);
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
			return reply(draft);
		},
		revise(revised),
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
			reply("PRIVATE_DRAFT_TEXT (not a plan)"),
			`${invalid} Expected a standalone Plan: heading outside a code block.`,
		],
		[
			reply("Plan:\n- PRIVATE_DRAFT_TEXT"),
			`${invalid} Expected a top-level numbered step after the plan heading and optional metadata.`,
		],
		[
			reply(`${privatePlan}\n1. PRIVATE_DRAFT_TEXT`),
			`${invalid} Two steps have the same number.`,
		],
		[
			reply("Plan:\n0. PRIVATE_DRAFT_TEXT"),
			`${invalid} A step is numbered zero.`,
		],
		[
			reply(`${privatePlan}\n\n- PRIVATE_DRAFT_TEXT\n2. PRIVATE_DRAFT_TEXT`),
			`${invalid} The numbered list has an ambiguous break between steps.`,
		],
		[
			reply("Question: PRIVATE_DRAFT_TEXT\nWhat now?"),
			`${invalid} Expected one line in the form Question: …?`,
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
			reply(privatePlan, { stopReason: "length" }),
			"Plan draft request reached the output limit.",
		],
	] as const;
	for (const [response, warning] of cases) {
		await f.plan(response);
		assert.equal(f.notifications.at(-1), `${warning} No plan was published.`);
	}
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

await test("failed advisor or invalid revision leaves nothing to execute or replay", async (t) => {
	const f = await setup(t);
	await f.enable();
	await f.session.prompt("/plan");
	f.advisor.setResponses([reply("MALFORMED_SECRET_FEEDBACK")]);
	await f.plan(reply(draft));
	assert.match(f.notifications.at(-1) ?? "", /Advisor unavailable/);
	f.advisor.setResponses([approve(concern)]);
	await f.plan(reply(draft), reply("INVALID_PRIVATE_REVISION"));
	assert.equal(
		f.notifications.at(-1),
		"No valid revision after advisor feedback. Expected a JSON object with a valid plan string. No plan was published.",
	);
	f.advisor.setResponses([approve(concern)]);
	await f.plan(reply(draft), revise("INVALID_PRIVATE_REVISION", [accepted]));
	assert.equal(
		f.notifications.at(-1),
		"No valid revision after advisor feedback. Expected a standalone Plan: heading outside a code block. No plan was published.",
	);
	f.advisor.setResponses([approve(concern)]);
	await f.plan(
		reply(draft),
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
		const turn = f.plan(reply(draft));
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
	await f.plan(reply(draft));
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
	await f.plan(reply(draft));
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
	await f.plan(reply(draft));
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
			return reply(draft);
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
	await f.plan(reply(draft));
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
	await f.plan(reply(draft));
	assert.equal(f.advisor.state.callCount, 1);
	assert.equal(f.menus, 0);
});

await test("ordinary and custom follow-ups keep clean plan context and do not start an empty handoff", async (t) => {
	const f = await setup(t);
	await f.enable();
	await f.session.prompt("/plan");
	f.advisor.setResponses([approve(concern)]);
	await f.plan(reply(draft), revise(revised));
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
			return reply(draft);
		},
		(ctx) => {
			assert.match(JSON.stringify(ctx.messages), /PRIMARY_EVIDENCE_FIXTURE/);
			assert.match(JSON.stringify(ctx.messages), /evidence\.txt/);
			assert.match(JSON.stringify(ctx.messages), /REDACTION_APPLIED/);
			assert.doesNotMatch(JSON.stringify(ctx.messages), /REDACTION_SENTINEL/);
			assert.deepEqual(names(ctx), []);
			return revise(revised, [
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
		reply(draft),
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
	const longDraft = `Plan:\n1. **Verify.**\n${"   Check this fixture.\n".repeat(3500).trimEnd()}`;
	f.advisor.setResponses([
		(ctx) => {
			assert.match(JSON.stringify(ctx.messages), /Check this fixture/);
			return approve();
		},
	]);
	await f.plan(reply(longDraft));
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
			const turn = f.plan(read, reply(draft));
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
		assert.doesNotMatch(
			stderr,
			/Plan Advisor:|Reduce rollout or migration risk/,
		);
		for (const [mode, warning] of [
			["print-fail", "Plan Advisor unavailable. No plan was published."],
			["print-draft-fail", "Plan draft request failed. No plan was published."],
			[
				"print-draft-invalid",
				"The planner returned an invalid plan draft. Expected a standalone Plan: heading outside a code block. No plan was published.",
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

await test("plan heading variants preserve source Markdown without accepting fenced examples or unrelated headings", () => {
	for (const heading of [
		"Plan:",
		"**Plan:**",
		"**Plan**:",
		"__Plan__:",
		"## Plan",
		"## **Plan:** ##",
		"### Plan: ###",
	]) {
		const text = `${heading}\n\n1. Build`;
		assert.deepEqual(extractPlan(text), {
			text,
			steps: [{ step: 1, text: "Build", completed: false }],
		});
		assert.equal(extractPlan(`\`\`\`markdown\n${text}\n\`\`\``), undefined);
		assert.equal(extractPlan(`${heading}\n- Not a numbered step`), undefined);
	}
	for (const heading of [
		"Plan",
		"## Rollout Plan",
		"## Plan: draft",
		"> ## Plan",
	]) {
		assert.equal(extractPlan(`${heading}\n1. Build`), undefined);
	}
});

await test("nested plan headings do not replace a standalone plan or promote its substeps", () => {
	const nested =
		"\n\n   ## Plan\n\n   1. Replay updates.\n   2. Verify the replica.";
	const text = `Plan:\n1. Back up the data.\n2. Migrate the data.${nested}`;
	assert.deepEqual(extractPlan(text), {
		text,
		steps: [
			{ step: 1, text: "Back up the data.", completed: false },
			{ step: 2, text: "Migrate the data.", completed: false },
		],
	});
	assert.deepEqual(
		extractPlan(text.replace("## Plan", "**Plan**:"))?.steps,
		extractPlan(text)?.steps,
	);
	assert.equal(extractPlan(`1. Example only.${nested}`), undefined);
	assert.equal(
		extractPlan("- Example only.\n  ## Plan\n  1. Substep"),
		undefined,
	);

	const final = "## Plan\n1. Verify the migration.";
	assert.equal(extractPlan(`${text}\n\n  ${final}`)?.text, final);
});

await test("wrapped steps and fence-led list items keep their nested headings", () => {
	const text =
		"Plan:\n1. Back up the data\nbefore migrating.\n\n   ## Plan\n   1. Example substep";
	assert.deepEqual(extractPlan(text), {
		text,
		steps: [
			{ step: 1, text: "Back up the data before migrating.", completed: false },
		],
	});
	const fenceLed =
		"- ~~~text\n  example\n  ~~~\n\n  ## Plan\n  1. Example substep";
	assert.equal(extractPlan(fenceLed), undefined);
	assert.equal(
		extractPlan(`${fenceLed}\n\n## Plan\n1. Build`)?.text,
		"## Plan\n1. Build",
	);
});

await test("commented plan headings are ignored and rules do not open lists", () => {
	const text = "Plan:\n1. Build";
	const comment = "<!--\n## Plan\n1. Example only\n-->";
	assert.equal(extractPlan(comment), undefined);
	assert.equal(extractPlan(`${text}\n\n${comment}`)?.text, text);
	assert.equal(
		extractPlan("- - -\n\n  Plan:\n  1. Build")?.text,
		"Plan:\n  1. Build",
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
