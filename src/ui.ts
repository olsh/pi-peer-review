import { getSupportedThinkingLevels } from "@earendil-works/pi-ai";
import {
	getAgentDir,
	type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { defaults, load, save, validate, modelFor } from "./config.ts";
import { pickReviewerModel } from "./model-picker.ts";
import { priorities, check } from "./protocol.ts";
export async function settings(ctx: ExtensionContext) {
	check(ctx.hasUI, "Settings picker requires interactive Pi");
	const ui = ctx.ui,
		dir = getAgentDir();
	let old: Awaited<ReturnType<typeof load>>;
	try {
		old = await load(dir);
	} catch {
		check(
			await ui.confirm(
				"Invalid peer-review.json",
				"Replace the invalid settings? New settings automatically share eligible read-only tools.",
			),
			"Settings unchanged",
		);
	}
	const pick = async (label: string, values: string[], current?: string) => {
		const choices = Array.from(
			new Set([
				...(current && values.includes(current) ? [current] : []),
				...values,
			]),
		);
		check(choices.length, `No available ${label}`);
		const v = await ui.select(label, choices);
		check(v, "Settings unchanged");
		return v;
	};
	const model = await pickReviewerModel(ctx, old?.reviewer);
	check(model, "Settings unchanged");
	const { provider, id } = model;
	const thinkingLevel = await pick(
		"Reviewer thinking level",
		getSupportedThinkingLevels(model),
		old?.reviewer.thinkingLevel,
	);
	const review = old?.review ?? defaults.review;
	const n = Array.from({ length: 10 }, (_, i) => String(i + 1));
	const maxRounds = Number(
		await pick("Maximum rounds", n, String(review.maxRounds)),
	);
	const maxDebateTurns = Number(
		await pick(
			"Maximum debate turns per round",
			n,
			String(review.maxDebateTurns),
		),
	);
	const continueThreshold = await pick(
		"Repeat after confirmed severity at least",
		[...priorities],
		review.continueThreshold,
	);
	const beforePush =
		(await pick(
			"Automatic pre-push review",
			["enabled", "disabled"],
			old?.triggers.beforePush === false ? "disabled" : "enabled",
		)) === "enabled";
	const autoShowTranscript =
		(await pick(
			"Auto-show live transcript (terminal)",
			["disabled", "enabled"],
			old?.ui?.autoShowTranscript ? "enabled" : "disabled",
		)) === "enabled";
	const logLevel = await pick(
		"Transcript log level",
		["info", "debug"],
		old?.ui?.logLevel ?? defaults.ui.logLevel,
	);
	if (old && old.version !== defaults.version)
		check(
			await ui.confirm(
				"Enable automatic read-only tool sharing?",
				"Replace the old allowlist. The reviewer can access all eligible read-only tools; tool results may be sent to the reviewer model provider.",
			),
			"Settings unchanged",
		);
	const cfg = validate({
		version: defaults.version,
		reviewer: { provider, model: id, thinkingLevel },
		review: { maxRounds, maxDebateTurns, continueThreshold },
		triggers: { beforePush },
		ui: { autoShowTranscript, logLevel },
	});
	if (beforePush) await modelFor(ctx, cfg);
	await save(dir, cfg);
	ui.notify("Peer review settings saved", "info");
}
