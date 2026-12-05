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
export type TranscriptLogLevel = "info" | "debug";
export type Config = {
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
	ui?: { autoShowTranscript?: boolean; logLevel?: TranscriptLogLevel };
} & (
	| { version: 2; readOnlyTools?: never }
	| { version?: never; readOnlyTools: string[] }
);
export const defaults = {
	version: 2 as const,
	review: { maxRounds: 3, maxDebateTurns: 3, continueThreshold: "P1" as const },
	triggers: { beforePush: true },
	ui: { autoShowTranscript: false, logLevel: "info" as const },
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
	const ui = v.ui === undefined ? defaults.ui : obj(v.ui);
	const {
		autoShowTranscript = defaults.ui.autoShowTranscript,
		logLevel = defaults.ui.logLevel,
	} = ui;
	check(
		typeof autoShowTranscript === "boolean",
		"Invalid auto-show transcript setting",
	);
	check(
		logLevel === "info" || logLevel === "debug",
		"Invalid transcript log level",
	);
	check(v.version === undefined || v.version === 2, "Unknown settings version");
	const toolPolicy = (() => {
		if (v.version === 2) {
			check(v.readOnlyTools === undefined, "Unexpected legacy tool allowlist");
			return { version: 2 as const };
		}
		// Unversioned files used an empty allowlist when the field was omitted.
		const tools = v.readOnlyTools ?? [];
		check(
			Array.isArray(tools) &&
				tools.every(
					(t): t is string => typeof t === "string" && /^[\w.-]+$/.test(t),
				),
			"Expected exact read-only tool names",
		);
		return { readOnlyTools: tools };
	})();
	return {
		...toolPolicy,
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
		ui: { autoShowTranscript, logLevel },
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
