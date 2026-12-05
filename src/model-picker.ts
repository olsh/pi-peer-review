import type { Api, Model } from "@earendil-works/pi-ai";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
	decodePrintableKey,
	Input,
	type Keybinding,
	type KeyId,
	matchesKey,
	SelectList,
	type SelectItem,
	truncateToWidth,
	wrapTextWithAnsi,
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
const pageSize = 8;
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
			let choices: Choice[];
			const buildList = (preferred = savedKey) => {
				choices = matching(scope, search.getValue());
				const list = new SelectList(choices, pageSize, listTheme, {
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
				return list;
			};
			let list = buildList();
			const move = (offset: number, wrap: boolean) => {
				const count = choices.length;
				if (!count) return;
				const selected = list.getSelectedItem();
				const index =
					choices.findIndex((choice) => choice.value === selected?.value) +
					offset;
				list.setSelectedIndex(wrap ? (index + count) % count : index);
			};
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
					const selected = list.getSelectedItem();
					return [
						accent(title),
						dim(`${scope} · tab: ${nextScope(scope)}`),
						...search.render(width),
						...list.render(width),
						...(selected
							? wrapTextWithAnsi(
									`Selected: ${selected.label}`,
									Math.max(1, width),
								).map(dim)
							: []),
						dim("enter: select · escape: cancel"),
					].map((line) => truncateToWidth(line, width, ""));
				},
				handleInput(data: string) {
					// Printable list bindings (e.g. j/k) must remain searchable text.
					const typing =
						decodePrintableKey(data) !== undefined || !/\p{Cc}/u.test(data);
					const key = (binding: Keybinding, fallback: KeyId) =>
						!typing &&
						(matchesKey(data, fallback) || kb.matches(data, binding));
					if (key("tui.input.tab", "tab")) {
						scope = nextScope(scope);
						list = buildList(list.getSelectedItem()?.value);
					} else if (key("tui.select.up", "up")) {
						move(-1, true);
					} else if (key("tui.select.down", "down")) {
						move(1, true);
					} else if (key("tui.select.pageUp", "pageUp")) {
						move(-pageSize, false);
					} else if (key("tui.select.pageDown", "pageDown")) {
						move(pageSize, false);
					} else if (key("tui.select.confirm", "enter")) {
						const selected = list.getSelectedItem();
						const model = choices.find(
							(choice) => choice.value === selected?.value,
						)?.model;
						if (model) done(model);
						return;
					} else if (key("tui.select.cancel", "escape")) {
						done(undefined);
						return;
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
