import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
	type Component,
	getKeybindings,
	visibleWidth,
} from "@earendil-works/pi-tui";
import { type Config, defaults, load, save, validate } from "../src/config.ts";
import { settings } from "../src/ui.ts";

const { models } = fauxProvider({
	provider: "test-reviewer",
	models: [
		{ id: "quality", reasoning: true },
		{ id: "alternate", reasoning: true },
		{ id: "fast", reasoning: false },
	],
});
const registry = {
	getAvailable: () => models,
	getAll: () => models,
	find: (provider: string, id: string) =>
		models.find((model) => model.provider === provider && model.id === id),
};
const initial = validate({
	...defaults,
	reviewer: {
		provider: "test-reviewer",
		model: "quality",
		thinkingLevel: "high",
	},
});
const page = "Peer review settings";
const log = "Transcript log level";
const model = "Reviewer model";
const thinking = "Reviewer thinking level";
const tools = "Read-only tool sharing: Legacy allowlist";
const unexpected = () => assert.fail("Unexpected UI or registry call");

async function fixture(t: TestContext, config?: Config) {
	const dir = await mkdtemp(join(tmpdir(), "peer-settings-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	if (config) await save(dir, config);
	const file = join(dir, "peer-review.json");
	const read = () => readFile(file, "utf8");
	return { dir, file, read, load: () => load(dir) };
}

type Answer = string | undefined;
type Step = readonly [
	string | RegExp,
	Answer | ((choices: string[]) => Answer | Promise<Answer>),
];
async function rpc(
	dir: string,
	steps: Step[],
	{
		confirm = unexpected,
		auth = unexpected,
	}: {
		confirm?: ExtensionContext["ui"]["confirm"];
		auth?: (id: string) => boolean;
	} = {},
) {
	const notices: string[] = [];
	const ctx = {
		hasUI: true,
		mode: "rpc",
		modelRegistry: {
			...registry,
			getApiKeyAndHeaders: async ({ id }: { id: string }) => ({ ok: auth(id) }),
		},
		ui: {
			custom: unexpected,
			confirm,
			input: async (title: string) => {
				assert.match(title, /Filter by provider/);
				return "";
			},
			select: async (title: string, choices: string[]) => {
				const step = steps.shift();
				assert.ok(step, `Unexpected dialog: ${title}`);
				const [expected, answer] = step;
				if (typeof expected === "string") assert.equal(title, expected);
				else assert.match(title, expected);
				const selected =
					typeof answer === "function" ? await answer(choices) : answer;
				if (selected !== undefined)
					assert.ok(
						choices.includes(selected),
						`${title}: missing ${selected}`,
					);
				return selected;
			},
			notify: (message: string) => notices.push(message),
		},
	} as unknown as ExtensionContext;
	await settings(ctx, dir);
	assert.deepEqual(steps, []);
	return notices;
}

function chooseModel(id: string): Step[] {
	return [
		[
			page,
			(rows) =>
				rows.find((row) => row.startsWith(`${model}: `)) ?? unexpected(),
		],
		[`${model} scope`, "Connected"],
		[
			model,
			(choices) =>
				choices.find((choice) => choice.endsWith(`test-reviewer/${id}`)) ??
				unexpected(),
		],
	];
}

await test("RPC edits just the selected setting and commits the draft only on Save", async (t) => {
	const f = await fixture(t, initial);
	const before = await f.read();
	assert.deepEqual(
		await rpc(f.dir, [
			[page, `${log}: info`],
			[
				log,
				(values) => {
					assert.deepEqual(values, ["info", "debug"]);
					return "debug";
				},
			],
			[
				page,
				async (rows) => {
					assert.ok(rows.includes(`${log}: debug`));
					assert.ok(rows.includes("Automatic pre-push review: enabled"));
					assert.ok(rows.includes("Maximum debate turns: 3"));
					assert.equal(await f.read(), before);
					return "Save";
				},
			],
		]),
		["Peer review settings saved"],
	);
	assert.deepEqual(await f.load(), {
		...initial,
		ui: { ...initial.ui, logLevel: "debug" },
	});
});

await test("a cancelled field keeps its value; cancelling the settings page writes nothing", async (t) => {
	const f = await fixture(t, initial);
	const before = await f.read();
	assert.deepEqual(
		await rpc(f.dir, [
			[page, "Maximum debate turns: 3"],
			["Maximum debate turns", "5"],
			[page, `${log}: info`],
			[log, undefined],
			[
				page,
				(rows) => {
					assert.ok(rows.includes("Maximum debate turns: 5"));
					assert.ok(rows.includes(`${log}: info`));
					return undefined;
				},
			],
		]),
		[],
	);
	assert.equal(await f.read(), before);
});

await test("first setup requires a model; saving the selected model uses the other defaults", async (t) => {
	const f = await fixture(t);
	await rpc(f.dir, [
		[page, "Save"],
		[
			/Select a reviewer model before saving/,
			(rows) => {
				assert.ok(rows.includes(`${model}: Not set`));
				return undefined;
			},
		],
	]);
	await assert.rejects(f.read(), { code: "ENOENT" });
	const auth: string[] = [];
	await rpc(
		f.dir,
		[...chooseModel("quality"), [thinking, "high"], [page, "Save"]],
		{
			auth: (id) => {
				auth.push(id);
				return true;
			},
		},
	);
	assert.deepEqual(auth, ["quality"]);
	assert.deepEqual(await f.load(), initial);
});

await test("switching model keeps a compatible level and validates credentials only on Save", async (t) => {
	const f = await fixture(t, initial);
	const before = await f.read();
	const auth: string[] = [];
	await rpc(
		f.dir,
		[
			...chooseModel("alternate"),
			[
				page,
				(rows) => {
					assert.ok(rows.includes(`${model}: test-reviewer/alternate`));
					assert.ok(rows.includes(`${thinking}: high`));
					assert.deepEqual(auth, []);
					return "Save";
				},
			],
			[
				/Reviewer authentication unavailable/,
				async () => {
					assert.equal(await f.read(), before);
					return "Save";
				},
			],
		],
		{
			auth: (id) => {
				auth.push(id);
				return auth.length > 1;
			},
		},
	);
	assert.deepEqual(auth, ["alternate", "alternate"]);
	assert.deepEqual(await f.load(), {
		...initial,
		reviewer: { ...initial.reviewer, model: "alternate" },
	});
});

await test("cancelling the replacement thinking level leaves the original reviewer pair intact", async (t) => {
	const f = await fixture(t, initial);
	await rpc(f.dir, [
		...chooseModel("fast"),
		[
			thinking,
			(values) => {
				assert.deepEqual(values, ["off"]);
				return undefined;
			},
		],
		[
			page,
			(rows) => {
				assert.ok(rows.includes(`${model}: test-reviewer/quality`));
				assert.ok(rows.includes(`${thinking}: high`));
				return "Save";
			},
		],
	]);
	assert.deepEqual(await f.load(), initial);
});

await test("enabling pre-push review checks the saved model before writing", async (t) => {
	const config = { ...initial, triggers: { beforePush: false } };
	const f = await fixture(t, config);
	await rpc(
		f.dir,
		[
			[page, "Automatic pre-push review: disabled"],
			["Automatic pre-push review", "enabled"],
			[page, "Save"],
			[/Reviewer authentication unavailable/, undefined],
		],
		{
			auth: (id) => {
				assert.equal(id, "quality");
				return false;
			},
		},
	);
	assert.deepEqual(await f.load(), config);
});

await test("legacy tool sharing is preserved unless explicitly migrated and saved", async (t) => {
	const { version: _version, ...legacy } = initial;
	const f = await fixture(t, { ...legacy, readOnlyTools: ["legacy_tool"] });
	await rpc(f.dir, [
		[page, `${log}: info`],
		[log, "debug"],
		[page, "Save"],
	]);
	const before = await f.read();
	assert.deepEqual((await f.load())?.readOnlyTools, ["legacy_tool"]);
	let confirmed = false;
	const confirm = async (title: string, message: string) => {
		assert.equal(title, "Enable automatic read-only tool sharing?");
		assert.match(message, /Saving will replace the old allowlist/);
		return confirmed;
	};
	await rpc(
		f.dir,
		[
			[page, tools],
			[page, undefined],
		],
		{ confirm },
	);
	assert.equal(await f.read(), before);
	confirmed = true;
	const migrated = /Automatic tool sharing will take effect when you save/;
	await rpc(
		f.dir,
		[
			[page, tools],
			[
				migrated,
				async (rows) => {
					assert.ok(!rows.includes(tools));
					assert.equal(await f.read(), before);
					return undefined;
				},
			],
		],
		{ confirm },
	);
	assert.equal(await f.read(), before);
	await rpc(
		f.dir,
		[
			[page, tools],
			[migrated, "Save"],
		],
		{ confirm },
	);
	assert.deepEqual(await f.load(), {
		...initial,
		ui: { ...initial.ui, logLevel: "debug" },
	});
});

await test("invalid settings need confirmation and are untouched if setup is cancelled", async (t) => {
	const f = await fixture(t);
	await writeFile(f.file, "invalid settings file");
	let replace = false;
	const confirm = async (title: string) => {
		assert.equal(title, "Invalid peer-review.json");
		return replace;
	};
	await rpc(f.dir, [], { confirm });
	assert.equal(await f.read(), "invalid settings file");
	replace = true;
	await rpc(
		f.dir,
		[
			[
				page,
				(rows) => {
					assert.ok(rows.includes(`${model}: Not set`));
					return undefined;
				},
			],
		],
		{ confirm },
	);
	assert.equal(await f.read(), "invalid settings file");
});

await test(
	"TUI preserves selection after editing and fits resized terminals",
	{ timeout: 5_000 },
	async (t) => {
		const f = await fixture(t, initial);
		const before = await f.read();
		let showPage: (component: Component) => void = unexpected;
		const nextPage = () =>
			new Promise<Component>((resolve) => {
				showPage = resolve;
			});
		const terminal = { rows: 9 };
		const ui: Pick<ExtensionContext["ui"], "custom" | "select" | "notify"> = {
			async custom(factory, options) {
				assert.deepEqual(options?.blocked, { kind: "question", message: page });
				return new Promise((resolve, reject) => {
					Promise.resolve(
						factory(
							{ terminal, requestRender() {} } as Parameters<typeof factory>[0],
							{ fg: (_color: string, value: string) => value } as Parameters<
								typeof factory
							>[1],
							getKeybindings() as Parameters<typeof factory>[2],
							resolve,
						),
					).then(showPage, reject);
				});
			},
			async select(title, values) {
				assert.equal(title, log);
				assert.deepEqual(values, ["info", "debug"]);
				return "debug";
			},
			notify: unexpected,
		};
		const opening = nextPage();
		const running = settings(
			{ mode: "tui", hasUI: true, ui } as ExtensionContext,
			f.dir,
		);
		const first = await opening;
		assert.match(
			first.render(80).join("\n"),
			/→ Reviewer model +test-reviewer\/quality/,
		);
		assert.doesNotMatch(first.render(80).join("\n"), /Transcript log level/);
		first.handleInput?.("\x1b[A");
		assert.match(first.render(80).join("\n"), /→ Save/);
		terminal.rows = 24;
		assert.match(first.render(80).join("\n"), /Transcript log level +info/);
		assert.match(first.render(80).join("\n"), /→ Save/);
		first.handleInput?.("\x1b[A");
		assert.match(first.render(80).join("\n"), /→ Transcript log level +info/);
		terminal.rows = 9;
		assert.doesNotMatch(first.render(80).join("\n"), /Reviewer model/);
		assert.match(first.render(80).join("\n"), /→ Transcript log level +info/);
		const returning = nextPage();
		first.handleInput?.("\r");
		const second = await returning;
		assert.match(second.render(80).join("\n"), /→ Transcript log level +debug/);
		assert.match(second.render(26).join("\n"), /Value: debug/);
		for (const width of [16, 26, 40, 80]) {
			assert.ok(
				second.render(width).every((line) => visibleWidth(line) <= width),
			);
		}
		second.handleInput?.("\x1b");
		await running;
		assert.equal(await f.read(), before);
	},
);
