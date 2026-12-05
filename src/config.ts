import { mkdir, readFile, rename, writeFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import {
	getSupportedThinkingLevels,
	type ModelThinkingLevel,
} from "@earendil-works/pi-ai";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
	check,
	obj,
	integer,
	priority,
	string,
	type Priority,
} from "./protocol.ts";
export interface Config {
	reviewer: {
		provider: string;
		model: string;
		thinkingLevel: ModelThinkingLevel;
	};
	review: {
		maxRounds: number;
		maxDebateTurns: number;
		continueThreshold: Priority;
	};
	triggers: { beforePush: boolean };
	readOnlyTools: string[];
}
export const defaults = {
	review: { maxRounds: 3, maxDebateTurns: 3, continueThreshold: "P1" as const },
	triggers: { beforePush: true },
	readOnlyTools: [] as string[],
};
export function validate(value: unknown): Config {
	const v = obj(value),
		m = obj(v.reviewer),
		r = obj(v.review),
		t = obj(v.triggers);
	const level = string(m.thinkingLevel);
	check(
		["off", "minimal", "low", "medium", "high", "xhigh", "max"].includes(level),
		"Invalid thinking level",
	);
	check(typeof t.beforePush === "boolean", "Invalid trigger");
	const tools = v.readOnlyTools ?? [];
	check(
		Array.isArray(tools) &&
			tools.every((t) => typeof t === "string" && /^[\w.-]+$/.test(t)),
		"Expected exact read-only tool names",
	);
	return {
		reviewer: {
			provider: string(m.provider),
			model: string(m.model),
			thinkingLevel: level as ModelThinkingLevel,
		},
		review: {
			maxRounds: integer(r.maxRounds, 1, 10),
			maxDebateTurns: integer(r.maxDebateTurns, 1, 10),
			continueThreshold: priority(r.continueThreshold),
		},
		triggers: { beforePush: t.beforePush },
		readOnlyTools: tools,
	};
}
export async function load(dir: string) {
	try {
		return validate(
			JSON.parse(await readFile(join(dir, "peer-review.json"), "utf8")),
		);
	} catch (e) {
		if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw e;
	}
}
export async function save(dir: string, config: Config) {
	const data = JSON.stringify(validate(config), null, 2);
	await mkdir(dir, { recursive: true });
	const dest = join(dir, "peer-review.json"),
		tmp = dest + randomUUID();
	try {
		await writeFile(tmp, `${data}\n`, { mode: 0o600 });
		await rename(tmp, dest);
	} finally {
		await rm(tmp, { force: true });
	}
}
export async function modelFor(
	ctx: Pick<ExtensionContext, "modelRegistry">,
	cfg: Config,
) {
	const { provider, model, thinkingLevel } = cfg.reviewer;
	const m = ctx.modelRegistry.find(provider, model);
	check(
		m && m.provider === provider && m.id === model,
		`Reviewer unavailable: ${provider}/${model}`,
	);
	check(
		getSupportedThinkingLevels(m).includes(thinkingLevel),
		"Unsupported reviewer thinking level",
	);
	check(
		(await ctx.modelRegistry.getApiKeyAndHeaders(m)).ok,
		"Reviewer authentication unavailable",
	);
	return m;
}
