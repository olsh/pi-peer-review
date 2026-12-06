import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { defaults, load, modelFor, save, validate } from "../src/config.ts";
import type {
	ExtensionContext,
	ExtensionToolContext,
	ToolInfo,
} from "@earendil-works/pi-coding-agent";
import { fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { inherited, reviewer } from "../src/reviewer.ts";
const cfg = validate({
	...defaults,
	reviewer: { provider: "custom", model: "same-id", thinkingLevel: "off" },
});
await test("config is atomic and validated; no model or thinking fallback", async (t) => {
	const dir = await mkdtemp(join(tmpdir(), "settings"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	assert.equal(await load(dir), undefined);
	await save(dir, cfg);
	assert.deepEqual(await load(dir), cfg);
	const legacy = {
		reviewer: cfg.reviewer,
		review: cfg.review,
		triggers: cfg.triggers,
	};
	const file = join(dir, "peer-review.json");
	await writeFile(file, JSON.stringify(legacy));
	assert.deepEqual(await load(dir), {
		...legacy,
		ui: defaults.ui,
		readOnlyTools: [],
	});
	await writeFile(
		file,
		JSON.stringify({ ...legacy, readOnlyTools: ["old_allowlist_entry"] }),
	);
	assert.deepEqual(await load(dir), {
		...legacy,
		ui: defaults.ui,
		readOnlyTools: ["old_allowlist_entry"],
	});
	assert.deepEqual(validate({ ...legacy, version: 2 }).ui, defaults.ui);
	assert.deepEqual(validate({ ...cfg, ui: { autoShowTranscript: true } }).ui, {
		...defaults.ui,
		autoShowTranscript: true,
	});
	assert.deepEqual(validate({ ...cfg, ui: { logLevel: "debug" } }).ui, {
		autoShowTranscript: false,
		logLevel: "debug",
	});
	const debug = {
		...cfg,
		ui: { autoShowTranscript: true, logLevel: "debug" as const },
	};
	await save(dir, debug);
	assert.deepEqual(await load(dir), debug);
	for (const logLevel of ["verbose", false, null])
		assert.throws(
			() => validate({ ...cfg, ui: { ...defaults.ui, logLevel } }),
			/Invalid transcript log level/,
		);
	assert.throws(
		() => validate({ ...cfg, ui: { autoShowTranscript: "yes" } }),
		/Invalid auto-show/,
	);
	assert.throws(() => validate({ ...cfg, readOnlyTools: [] }));
	await writeFile(join(dir, "peer-review.json"), "null");
	await assert.rejects(load(dir));
	let auth = true;
	const m = { id: "same-id", provider: "custom", reasoning: false };
	const ctx = {
		modelRegistry: {
			getApiKeyAndHeaders: async () => ({ ok: auth }),
			find: (p: string, id: string) =>
				p === "custom" && id === m.id ? m : undefined,
		},
	} as unknown as ExtensionContext;
	assert.equal(await modelFor(ctx, cfg), m);
	await assert.rejects(
		modelFor(ctx, { ...cfg, reviewer: { ...cfg.reviewer, provider: "other" } }),
	);
	await assert.rejects(
		modelFor(ctx, {
			...cfg,
			reviewer: { ...cfg.reviewer, thinkingLevel: "high" },
		}),
	);
	auth = false;
	await assert.rejects(modelFor(ctx, cfg));
	assert.throws(() =>
		validate({ ...cfg, review: { ...cfg.review, maxRounds: 0 } }),
	);
});
await test("inherits only callable read-only tools and rechecks permissions at execution", async () => {
	const annotated = [
		"mcp__docs__search",
		"schema_lookup",
		"powershell",
		"bash",
		"edit",
		"write",
		"read",
		"codemode",
		"plan_git",
		"peer_review_exchange",
	];
	const readOnly = { readOnlyHint: true };
	const catalog: Pick<
		ToolInfo,
		"name" | "annotations" | "exposure" | "reachesTools"
	>[] = [
		...annotated.map((name) => ({
			name,
			exposure: "direct" as const,
			annotations: readOnly,
		})),
		{
			name: "orchestrator",
			exposure: "direct",
			annotations: readOnly,
			reachesTools: () => "all",
		},
		{
			name: "contradictory",
			exposure: "direct",
			annotations: { ...readOnly, destructiveHint: true },
		},
		{ name: "unannotated", exposure: "direct" },
		{
			name: "mutating",
			exposure: "direct",
			annotations: { readOnlyHint: false },
		},
		{ name: "not_callable", exposure: "model-only", annotations: readOnly },
	];
	const names = [
		...annotated,
		"orchestrator",
		"contradictory",
		"unannotated",
		"mutating",
		"unknown",
	];
	const calls: string[] = [];
	const ctx = {
		tools: names.map((name) => ({
			name,
			parameters: { type: "object" },
			description: name,
		})),
		executeTool: async (n: string) => {
			calls.push(n);
			return { result: { content: [] }, isError: false };
		},
	} as unknown as ExtensionToolContext;
	const { tools, excluded } = inherited(
		ctx,
		() => catalog,
		() => ctx,
	);
	assert.deepEqual(
		tools.map((t) => t.name),
		annotated.slice(0, 2),
	);
	assert.deepEqual(excluded, names.slice(2));
	const capped = (allow: string[]) =>
		inherited(
			ctx,
			() => catalog,
			() => ctx,
			allow,
		);
	assert.deepEqual(capped([]).excluded, names);
	assert.deepEqual(capped(["schema_lookup", "missing", "bash"]).unavailable, [
		"missing",
		"bash",
	]);
	const notices: string[] = [];
	assert.throws(
		() =>
			reviewer(
				ctx,
				{},
				fauxProvider().getModel(),
				validate({
					reviewer: cfg.reviewer,
					review: cfg.review,
					triggers: cfg.triggers,
					readOnlyTools: ["missing"],
				}),
				{
					root: "",
					base: "",
					historyBase: "",
					tip: "",
					source: "",
					remote: "",
					dest: "",
					old: "",
					endpoint: "",
					upstream: false,
				},
				"correctness",
				new AbortController().signal,
				(message) => notices.push(message),
				() => catalog,
			),
		/Configured read-only tools unavailable or forbidden: missing/,
	);
	assert.match(
		notices.join("\n"),
		/Unavailable or forbidden legacy tools: missing/,
	);
	assert.deepEqual(
		capped(["schema_lookup", "bash", "unannotated"]).tools.map((t) => t.name),
		["schema_lookup"],
	);
	await tools[0].execute("id", {});
	catalog[0].annotations = { readOnlyHint: false };
	await assert.rejects(tools[0].execute("id", {}), /no longer eligible/);
	assert.deepEqual(calls, [annotated[0]]);
});
