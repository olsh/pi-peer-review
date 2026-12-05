import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
	type Component,
	CURSOR_MARKER,
	getKeybindings,
	isFocusable,
	KeybindingsManager,
	stripTerminalSequences,
	TUI_KEYBINDINGS,
	visibleWidth,
} from "@earendil-works/pi-tui";
import { defaults, load } from "../src/config.ts";
import { pickReviewerModel } from "../src/model-picker.ts";
import { settings } from "../src/ui.ts";

const [alpha] = fauxProvider({
	provider: "alpha",
	models: [{ id: "shared", name: "Alpha Main" }],
}).models;
const [beta, spare] = fauxProvider({
	provider: "beta",
	models: [
		{ id: "shared", name: "Beta Main" },
		{ id: "spare", name: "備用 Model" },
	],
}).models;
const [offline] = fauxProvider({
	provider: "offline",
	models: [{ id: "shared", name: "Offline Main" }],
}).models;
const registry = {
	getAvailable: () => [alpha, beta, spare],
	getAll: () => [alpha, beta, spare, offline],
};
const saved = { provider: "beta", model: "shared" };
const unexpected = async () => assert.fail("Unexpected UI call");

async function openPicker(models = registry, bindings = getKeybindings()) {
	let dialog: Component | undefined;
	let settled = false;
	const ui: Pick<ExtensionContext["ui"], "custom" | "input" | "select"> = {
		async custom(factory) {
			return new Promise((resolve, reject) => {
				Promise.resolve(
					factory(
						{ requestRender() {} } as Parameters<typeof factory>[0],
						{ fg: (_color: string, value: string) => value } as Parameters<
							typeof factory
						>[1],
						bindings as Parameters<typeof factory>[2],
						(result) => {
							settled = true;
							resolve(result);
						},
					),
				).then((component) => {
					dialog = component;
				}, reject);
			});
		},
		input: unexpected,
		select: unexpected,
	};
	const picked = pickReviewerModel(
		{ mode: "tui", ui, modelRegistry: models },
		saved,
	);
	await Promise.resolve();
	const component = dialog;
	assert.ok(component && isFocusable(component));
	component.focused = true;
	const render = (width = 80) => component.render(width);
	return {
		picked,
		key: (key: string) => component.handleInput?.(key),
		render,
		screen: (width?: number) =>
			stripTerminalSequences(render(width).join("\n")),
		settled: () => settled,
	};
}

await test("Connected is the default and the saved provider/model pair is selected", async () => {
	const picker = await openPicker();
	assert.match(picker.screen(), /Connected · tab: All/);
	assert.match(picker.screen(), /alpha\/shared/);
	assert.match(picker.screen(), /→ beta\/shared/);
	assert.doesNotMatch(picker.screen(), /offline\/shared/);
	picker.key("\x1b[B");
	assert.match(picker.screen(), /→ beta\/spare/);
	picker.key("\x1b[A");
	picker.key("\r");
	assert.equal(await picker.picked, beta);
});

await test("search matches provider, model ID and display name; Tab preserves the query", async () => {
	const picker = await openPicker();
	picker.key("SHARED main");
	assert.match(picker.screen(), /alpha\/shared/);
	assert.match(picker.screen(), /beta\/shared/);
	assert.doesNotMatch(picker.screen(), /beta\/spare/);
	picker.key("\t");
	assert.match(picker.screen(), /All · tab: Connected/);
	assert.match(picker.screen(), /\[Unavailable\] offline\/shared/);
	assert.doesNotMatch(picker.screen(), /beta\/spare/);
	picker.key("\t");
	assert.doesNotMatch(picker.screen(), /offline\/shared|beta\/spare/);
	picker.key("\x15"); // Ctrl+U clears the search.
	picker.key("alp");
	assert.match(picker.screen(), /→ alpha\/shared/);
	assert.doesNotMatch(picker.screen(), /beta\/shared/);
	picker.key("\r");
	assert.equal(await picker.picked, alpha);
});

await test("with no connected models, All remains usable and empty results cannot be selected", async () => {
	const picker = await openPicker({ ...registry, getAvailable: () => [] });
	assert.match(picker.screen(24), /\/login/);
	picker.key("nonsense");
	picker.key("\t");
	assert.match(picker.screen(24), /No matching models/);
	picker.key("\r");
	assert.equal(picker.settled(), false);
	picker.key("\x15");
	picker.key("備用");
	assert.match(picker.screen(), /→ \[Unavailable\] beta\/spare/);
	for (const width of [1, 12, 24, 48, 80]) {
		assert.ok(
			picker.render(width).every((line) => visibleWidth(line) <= width),
		);
	}
	assert.ok(picker.render(24).some((line) => line.includes(CURSOR_MARKER)));
	picker.key("\x1b");
	assert.equal(await picker.picked, undefined);
});

await test("long highlighted reviewer IDs are shown and printable list bindings remain searchable", async () => {
	const prefix = `model-${"x".repeat(80)}`;
	const models = [
		...fauxProvider({
			provider: "paired",
			models: [
				{ id: `${prefix}-j`, name: "Same model" },
				{ id: `${prefix}-k`, name: "Same model" },
			],
		}).models,
	];
	const keys = new KeybindingsManager(TUI_KEYBINDINGS, {
		"tui.select.up": "k",
		"tui.select.down": "j",
	});
	const picker = await openPicker(
		{ getAvailable: () => models, getAll: () => models },
		keys,
	);
	const selected = (width: number) =>
		picker.screen(width).split("Selected:")[1]?.replace(/\s/g, "");
	assert.ok(selected(120)?.startsWith(`paired/${prefix}-j`));
	picker.key("\x1b[B");
	assert.ok(selected(32)?.startsWith(`paired/${prefix}-k`));
	picker.key("j");
	assert.match(picker.screen(32), /> j/);
	assert.ok(selected(32)?.startsWith(`paired/${prefix}-j`));
	picker.key("\r");
	assert.equal(await picker.picked, models[0]);
});

await test("RPC uses standard dialogs and returns the exact selected model", async () => {
	const ui: Pick<ExtensionContext["ui"], "custom" | "input" | "select"> = {
		custom: unexpected,
		input: async () => "shared MAIN",
		select: async (title, choices) => {
			if (title === "Reviewer model scope") {
				assert.deepEqual(choices, ["Connected", "All"]);
				return "All";
			}
			assert.equal(choices.length, 3);
			assert.match(choices[0], /beta\/shared/);
			assert.match(choices[1], /alpha\/shared/);
			assert.match(choices[2], /\[Unavailable\] offline\/shared/);
			return choices[2];
		},
	};
	assert.equal(
		await pickReviewerModel(
			{ mode: "rpc", ui, modelRegistry: registry },
			saved,
		),
		offline,
	);
});

await test("legacy permission caps remain until confirmed; settings no longer prompt for tool names", async (t) => {
	const home = await mkdtemp(join(tmpdir(), "model-picker-"));
	t.after(() => rm(home, { recursive: true, force: true }));
	const oldHome = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = home;
	t.after(() => {
		if (oldHome === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = oldHome;
	});
	const file = join(home, "peer-review.json");
	const original = JSON.stringify({
		review: defaults.review,
		triggers: defaults.triggers,
		reviewer: { ...saved, thinkingLevel: "off" },
		readOnlyTools: [],
	});
	await writeFile(file, original);
	let cancel = true;
	let approve = false;
	let confirmations = 0;
	let expectedLevel = "info";
	const ctx = {
		hasUI: true,
		mode: "rpc",
		modelRegistry: registry,
		ui: {
			confirm: async (title: string) => {
				assert.equal(title, "Enable automatic read-only tool sharing?");
				confirmations++;
				return approve;
			},
			input: async (title: string) => {
				assert.match(title, /Filter by provider/);
				return "";
			},
			select: async (title: string, choices: string[]) => {
				if (title === "Reviewer model" && cancel) return undefined;
				if (title === "Automatic pre-push review") return "disabled";
				if (title === "Auto-show live transcript (terminal)") return "enabled";
				if (title === "Transcript log level") {
					assert.equal(choices[0], expectedLevel);
					assert.equal(choices.length, 2);
					return "debug";
				}
				return choices[0];
			},
			notify: (message: string) =>
				assert.equal(message, "Peer review settings saved"),
		},
	} as unknown as ExtensionContext;
	await assert.rejects(settings(ctx), /Settings unchanged/);
	assert.equal(await readFile(file, "utf8"), original);
	assert.equal(confirmations, 0);
	cancel = false;
	await assert.rejects(settings(ctx), /Settings unchanged/);
	assert.equal(await readFile(file, "utf8"), original);
	assert.equal(confirmations, 1);
	approve = true;
	await settings(ctx);
	const current = await load(home);
	assert.equal(current?.version, 2);
	assert.equal(current?.readOnlyTools, undefined);
	assert.equal(current?.triggers.beforePush, false);
	assert.equal(current?.ui?.autoShowTranscript, true);
	assert.equal(current?.ui?.logLevel, "debug");
	expectedLevel = "debug";
	await settings(ctx);
	assert.equal(confirmations, 2);
});
