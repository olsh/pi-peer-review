import type { Api, Model } from "@earendil-works/pi-ai";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
	Input,
	SelectList,
	type SelectItem,
	truncateToWidth,
} from "@earendil-works/pi-tui";
import { check } from "./protocol.ts";

type Scope = "Connected" | "All";
type Choice = SelectItem & { model: Model<Api>; searchText: string };
type PickerContext = Pick<ExtensionContext, "mode"> & {
	ui: Pick<ExtensionContext["ui"], "custom" | "input" | "select">;
	modelRegistry: Pick<
		ExtensionContext["modelRegistry"],
		"getAvailable" | "getAll"
	>;
};
const title = "Reviewer model";
const modelKey = (provider: string, id: string) =>
	JSON.stringify([provider, id]);
const nextScope = (scope: Scope) =>
	scope === "Connected" ? "All" : "Connected";

export async function pickReviewerModel(
	ctx: PickerContext,
	current?: { provider: string; model: string },
) {
	const connected = ctx.modelRegistry.getAvailable();
	const availableKeys = new Set(
		connected.map((m) => modelKey(m.provider, m.id)),
	);
	const toChoice = (model: Model<Api>): Choice => {
		const qualified = `${model.provider}/${model.id}`;
		const value = modelKey(model.provider, model.id);
		return {
			model,
			value,
			label: `${availableKeys.has(value) ? "" : "[Unavailable] "}${qualified}`,
			description: model.name === model.id ? undefined : model.name,
			searchText: `${qualified} ${model.name}`.toLowerCase(),
		};
	};
	const catalog = {
		Connected: connected.map(toChoice),
		All: ctx.modelRegistry.getAll().map(toChoice),
	};
	const savedKey = current && modelKey(current.provider, current.model);
	const matching = (scope: Scope, query: string) => {
		const terms = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
		return catalog[scope].filter(({ searchText }) =>
			terms.every((term) => searchText.includes(term)),
		);
	};
	const emptyMessage = (scope: Scope) =>
		catalog[scope].length
			? "No matching models"
			: scope === "Connected"
				? "No models. Use /login."
				: "No models in Pi's catalog";

	if (ctx.mode !== "tui") {
		// RPC clients support standard dialogs, not custom terminal components.
		const scope = await ctx.ui.select(
			catalog.Connected.length
				? "Reviewer model scope"
				: emptyMessage("Connected"),
			["Connected", "All"],
		);
		if (scope !== "Connected" && scope !== "All") return;
		check(catalog[scope].length, emptyMessage(scope));
		const query = await ctx.ui.input(
			"Filter by provider, ID, or name (optional)",
		);
		if (query === undefined) return;
		const choices = matching(scope, query);
		check(choices.length, emptyMessage(scope));
		const savedIndex = choices.findIndex((choice) => choice.value === savedKey);
		if (savedIndex > 0) choices.unshift(...choices.splice(savedIndex, 1));
		const labels = choices.map(
			({ label, description }, index) =>
				`${index + 1}. ${label}${description ? ` · ${description}` : ""}`,
		);
		const selected = await ctx.ui.select(title, labels);
		return selected === undefined
			? undefined
			: choices[labels.indexOf(selected)]?.model;
	}

	return ctx.ui.custom<Model<Api> | undefined>(
		(tui, theme, kb, done) => {
			let scope: Scope = "Connected";
			const search = new Input({
				placeholder: "Filter by provider, ID, or name",
			});
			const accent = (line: string) => theme.fg("accent", line);
			const dim = (line: string) => theme.fg("dim", line);
			const listTheme = {
				selectedPrefix: accent,
				selectedText: accent,
				description: dim,
				scrollInfo: dim,
				noMatch: () => dim(emptyMessage(scope)),
			};
			const buildList = (preferred = savedKey) => {
				const choices = matching(scope, search.getValue());
				const list = new SelectList(choices, 8, listTheme, {
					minPrimaryColumnWidth: 18,
					maxPrimaryColumnWidth: 56,
				});
				const preferredIndex = choices.findIndex(
					(choice) => choice.value === preferred,
				);
				list.setSelectedIndex(
					preferredIndex >= 0
						? preferredIndex
						: choices.findIndex((choice) => choice.value === savedKey),
				);
				list.onSelect = ({ value }) =>
					done(choices.find((choice) => choice.value === value)?.model);
				list.onCancel = () => done(undefined);
				return list;
			};
			let list = buildList();
			return {
				capturesViewportInput: true,
				get focused() {
					return search.focused;
				},
				set focused(value: boolean) {
					search.focused = value;
				},
				invalidate() {
					search.invalidate();
					list.invalidate();
				},
				render(width: number) {
					const scopeKey = kb.getKeys("tui.input.tab").join("/");
					return [
						accent(title),
						dim(`${scope} · ${scopeKey}: ${nextScope(scope)}`),
						...search.render(width),
						...list.render(width),
						dim(
							`${kb.getKeys("tui.select.confirm")[0]}: select · ${kb.getKeys("tui.select.cancel")[0]}: cancel`,
						),
					].map((line) => truncateToWidth(line, width, ""));
				},
				handleInput(data: string) {
					if (kb.matches(data, "tui.input.tab")) {
						scope = nextScope(scope);
						list = buildList(list.getSelectedItem()?.value);
					} else if (
						kb.matches(data, "tui.select.up") ||
						kb.matches(data, "tui.select.down") ||
						kb.matches(data, "tui.select.pageUp") ||
						kb.matches(data, "tui.select.pageDown") ||
						kb.matches(data, "tui.select.confirm") ||
						kb.matches(data, "tui.select.cancel")
					) {
						list.handleInput(data);
					} else {
						const previous = search.getValue();
						search.handleInput(data);
						if (search.getValue() !== previous) list = buildList();
					}
					tui.requestRender();
				},
			};
		},
		{ blocked: { kind: "question", message: title } },
	);
}
