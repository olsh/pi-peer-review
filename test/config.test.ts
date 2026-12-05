import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { defaults, load, modelFor, save, validate } from "../src/config.ts";
import type {
	ExtensionContext,
	ExtensionToolContext,
} from "@earendil-works/pi-coding-agent";
import { inherited } from "../src/reviewer.ts";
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
await test("delegates allowlisted nested tools only; shell and recursive workflows always excluded", async () => {
	const names = [
		"mcp__docs__search",
		"schema_lookup",
		"powershell",
		"bash",
		"edit",
		"write",
		"codemode",
		"peer_review_exchange",
		"untrusted",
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
	const { tools, excluded } = inherited(ctx, names.slice(0, -1), () => ctx);
	assert.deepEqual(
		tools.map((t) => t.name),
		names.slice(0, 2),
	);
	assert.deepEqual(excluded, names.slice(2));
	await tools[0].execute("id", {});
	assert.deepEqual(calls, names.slice(0, 1));
});
