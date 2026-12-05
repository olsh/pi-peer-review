import { getSupportedThinkingLevels } from "@earendil-works/pi-ai";
import {
	getAgentDir,
	type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import {
	SelectList,
	truncateToWidth,
	wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import { type Config, defaults, load, modelFor, save } from "./config.ts";
import { pickModel } from "./model-picker.ts";
import { check, priorities } from "./protocol.ts";

const title = "Peer review settings";
const range = Array.from({ length: 10 }, (_, i) => i + 1);
const enabled = (value: boolean) => (value ? "enabled" : "disabled");

type SettingRow = { label: string; value: string; edit: () => Promise<void> };
type PageRow = { label: string; value?: string };

async function selectRow(
	ctx: ExtensionContext,
	rows: PageRow[],
	selected: number,
	message?: string,
) {
	if (ctx.mode !== "tui") {
		const labels = rows.map(({ label, value }) =>
			value === undefined ? label : `${label}: ${value}`,
		);
		const choice = await ctx.ui.select(
			message ? `${title} — ${message}` : title,
			labels,
		);
		const index = choice === undefined ? -1 : labels.indexOf(choice);
		return index < 0 ? undefined : index;
	}

	return ctx.ui.custom<number | undefined>(
		(tui, theme, kb, done) => {
			const accent = (line: string) => theme.fg("accent", line);
			const dim = (line: string) => theme.fg("dim", line);
			const items = rows.map(({ label, value }, index) => ({
				label,
				value: String(index),
				description: value,
			}));
			const listHeight = () =>
				Math.max(1, Math.min(rows.length, tui.terminal.rows - 8));
			const createList = (height: number, index: number) => {
				const list = new SelectList(items, height, {
					selectedPrefix: accent,
					selectedText: accent,
					description: dim,
					scrollInfo: dim,
					noMatch: dim,
				});
				list.setSelectedIndex(index);
				list.onSelect = (item) => done(Number(item.value));
				list.onCancel = () => done(undefined);
				return list;
			};
			let height = listHeight();
			let list = createList(height, selected);
			const resizedList = () => {
				const nextHeight = listHeight();
				if (nextHeight !== height) {
					list = createList(
						nextHeight,
						Number(list.getSelectedItem()?.value ?? selected),
					);
					height = nextHeight;
				}
				return list;
			};
			return {
				capturesViewportInput: list.capturesViewportInput,
				invalidate: () => list.invalidate(),
				render(width: number) {
					const list = resizedList();
					const value = list.getSelectedItem()?.description;
					const wrap = (line: string) =>
						wrapTextWithAnsi(line, Math.max(1, width));
					return [
						accent(title),
						...list.render(width),
						...(value ? wrap(`Value: ${value}`).map(dim) : []),
						...(message
							? wrap(message).map((line) => theme.fg("warning", line))
							: []),
						dim(
							`${kb.getKeys("tui.select.confirm").join("/")} to select · ${kb.getKeys("tui.select.cancel").join("/")} to discard draft`,
						),
					].map((line) => truncateToWidth(line, width, ""));
				},
				handleInput(data: string) {
					resizedList().handleInput(data);
					tui.requestRender();
				},
			};
		},
		{ blocked: { kind: "question", message: title } },
	);
}

export async function settings(ctx: ExtensionContext, dir = getAgentDir()) {
	check(ctx.hasUI, "Settings picker requires interactive Pi");
	const { ui } = ctx;
	let old: Awaited<ReturnType<typeof load>>;
	try {
		old = await load(dir);
	} catch {
		if (
			!(await ui.confirm(
				"Invalid peer-review.json",
				"Replace the invalid settings? New settings automatically share eligible read-only tools.",
			))
		)
			return;
	}

	let reviewer = old?.reviewer;
	const review: Config["review"] = { ...defaults.review, ...old?.review };
	const triggers = { ...defaults.triggers, ...old?.triggers };
	const transcript: Required<NonNullable<Config["ui"]>> = {
		...defaults.ui,
		...old?.ui,
	};
	let allowlist = old?.readOnlyTools;

	async function pick<T>(
		label: string,
		values: readonly T[],
		current?: T,
		format: (value: T) => string = String,
	) {
		check(values.length, `No available choices for ${label}`);
		const choices =
			current !== undefined && values.includes(current)
				? [current, ...values.filter((value) => value !== current)]
				: values;
		const labels = choices.map(format);
		const choice = await ui.select(label, labels);
		return choice === undefined ? undefined : choices[labels.indexOf(choice)];
	}
	function option<T>(
		label: string,
		current: T,
		values: readonly T[],
		apply: (value: T) => void,
		format: (value: T) => string = String,
	): SettingRow {
		return {
			label,
			value: format(current),
			async edit() {
				const choice = await pick(label, values, current, format);
				if (choice !== undefined) apply(choice);
			},
		};
	}

	const thinkingLabel = "Reviewer thinking level";
	let selected = 0;
	let message: string | undefined;
	for (;;) {
		const rows: SettingRow[] = [
			{
				label: "Reviewer model",
				value: reviewer ? `${reviewer.provider}/${reviewer.model}` : "Not set",
				async edit() {
					const model = await pickModel(ctx, reviewer);
					if (!model) return;
					const levels = getSupportedThinkingLevels(model);
					const current = reviewer?.thinkingLevel;
					const thinkingLevel =
						current && levels.includes(current)
							? current
							: await pick(thinkingLabel, levels);
					if (thinkingLevel !== undefined)
						reviewer = {
							provider: model.provider,
							model: model.id,
							thinkingLevel,
						};
				},
			},
			{
				label: thinkingLabel,
				value: reviewer?.thinkingLevel ?? "Select a reviewer first",
				async edit() {
					check(reviewer, "Select a reviewer model first");
					const { provider, model: id, thinkingLevel: current } = reviewer;
					const model = ctx.modelRegistry.find(provider, id);
					check(
						model?.provider === provider && model.id === id,
						`Reviewer unavailable: ${provider}/${id}`,
					);
					const thinkingLevel = await pick(
						thinkingLabel,
						getSupportedThinkingLevels(model),
						current,
					);
					if (thinkingLevel !== undefined)
						reviewer = { provider, model: id, thinkingLevel };
				},
			},
			option("Maximum rounds", review.maxRounds, range, (v) => {
				review.maxRounds = v;
			}),
			option("Maximum debate turns", review.maxDebateTurns, range, (v) => {
				review.maxDebateTurns = v;
			}),
			option(
				"Continuation threshold",
				review.continueThreshold,
				priorities,
				(v) => {
					review.continueThreshold = v;
				},
			),
			option(
				"Automatic pre-push review",
				triggers.beforePush,
				[true, false],
				(v) => {
					triggers.beforePush = v;
				},
				enabled,
			),
			option(
				"Auto-show live transcript",
				transcript.autoShowTranscript,
				[false, true],
				(v) => {
					transcript.autoShowTranscript = v;
				},
				enabled,
			),
			option(
				"Transcript log level",
				transcript.logLevel,
				["info", "debug"] as const,
				(v) => {
					transcript.logLevel = v;
				},
			),
		];
		if (allowlist !== undefined)
			rows.push({
				label: "Read-only tool sharing",
				value: "Legacy allowlist",
				async edit() {
					if (
						await ui.confirm(
							"Enable automatic read-only tool sharing?",
							"Saving will replace the old allowlist. The reviewer can access all eligible read-only tools; tool results may be sent to the reviewer model provider.",
						)
					) {
						allowlist = undefined;
						message = "Automatic tool sharing will take effect when you save.";
					}
				},
			});
		const index = await selectRow(
			ctx,
			[...rows, { label: "Save" }],
			selected,
			message,
		);
		if (index === undefined) return;
		selected = index;
		message = undefined;
		try {
			const row = rows[index];
			if (row) {
				await row.edit();
				continue;
			}
			check(reviewer, "Select a reviewer model before saving");
			const cfg: Config = {
				...(allowlist === undefined
					? { version: defaults.version }
					: { readOnlyTools: allowlist }),
				reviewer,
				review,
				triggers,
				ui: transcript,
			};
			if (
				triggers.beforePush &&
				(!old?.triggers.beforePush ||
					reviewer.provider !== old.reviewer.provider ||
					reviewer.model !== old.reviewer.model ||
					reviewer.thinkingLevel !== old.reviewer.thinkingLevel)
			)
				await modelFor(ctx, cfg);
			await save(dir, cfg);
		} catch (error) {
			message =
				error instanceof Error ? error.message : "Could not update settings";
			continue;
		}
		ui.notify("Peer review settings saved", "info");
		return;
	}
}
