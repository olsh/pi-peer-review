import { getSupportedThinkingLevels } from "@earendil-works/pi-ai";
import {
	getAgentDir,
	type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { defaults, load, save, validate, modelFor } from "./config.ts";
import { priorities, check } from "./protocol.ts";
export async function settings(ctx: ExtensionContext, toolNames: string[]) {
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
				"Replace the invalid settings?",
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
	const all = ctx.modelRegistry.getAll();
	const provider = await pick(
		"Reviewer provider",
		all.map((m) => m.provider),
		old?.reviewer.provider,
	);
	const id = await pick(
		"Reviewer model",
		all.filter((m) => m.provider === provider).map((m) => m.id),
		old?.reviewer.model,
	);
	const model = ctx.modelRegistry.find(provider, id);
	check(model, "Model disappeared");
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
	const allow = await ui.input(
		"Trusted read-only tool names, comma separated (blank = none)",
		old?.readOnlyTools.join(", "),
	);
	check(allow !== undefined, "Settings unchanged");
	const readOnlyTools = allow
		.split(",")
		.map((x) => x.trim())
		.filter(Boolean);
	check(
		readOnlyTools.every((n) => toolNames.includes(n)),
		"Unknown tool name; inspect Pi tool inventory",
	);
	const cfg = validate({
		reviewer: { provider, model: id, thinkingLevel },
		review: { maxRounds, maxDebateTurns, continueThreshold },
		triggers: { beforePush },
		readOnlyTools,
	});
	if (beforePush) await modelFor(ctx, cfg);
	await save(dir, cfg);
	ui.notify("Peer review settings saved", "info");
}
