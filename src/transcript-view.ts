import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
	matchesKey,
	truncateToWidth,
	visibleWidth,
	wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import {
	type Transcript,
	transcriptTitle,
	type TranscriptEntry,
} from "./transcript.ts";

export const transcriptShortcut = "alt+r";
type ViewContext = Pick<ExtensionContext, "mode"> & {
	ui: Pick<ExtensionContext["ui"], "custom" | "notify" | "editor">;
};

export function transcriptView(transcript: Transcript) {
	type View = { dismiss?: () => void };
	let open: View | undefined;
	const close = () => {
		const previous = open;
		open = undefined;
		try {
			previous?.dismiss?.();
		} catch {
			/* UI already gone */
		}
	};
	const show = (ctx: ViewContext) => {
		if (ctx.mode !== "tui" || open) return;
		const view: View = {};
		open = view;
		void (async () => {
			let unsubscribe: (() => void) | undefined;
			try {
				await ctx.ui.custom<void>(
					(tui, theme, kb, done) => {
						view.dismiss = () => done(undefined);
						if (open !== view) view.dismiss();
						else unsubscribe = transcript.subscribe(() => tui.requestRender());
						let width = 0;
						let cache = new WeakMap<TranscriptEntry, string[]>();
						let run = transcript.runId;
						let top = 0,
							rows = 1,
							follow = true,
							scroll = 0;
						let anchor: { entry: TranscriptEntry; offset: number } | undefined;
						return {
							capturesViewportInput: true,
							invalidate() {
								cache = new WeakMap();
							},
							dispose() {
								unsubscribe?.();
							},
							handleInput(data: string) {
								if (
									matchesKey(data, transcriptShortcut) ||
									matchesKey(data, "escape") ||
									kb.matches(data, "tui.select.cancel")
								) {
									close();
									return;
								}
								if (matchesKey(data, "end")) {
									anchor = undefined;
									scroll = 0;
									follow = true;
								} else if (matchesKey(data, "home")) {
									anchor = undefined;
									scroll = 0;
									top = 0;
									follow = false;
								} else {
									const delta =
										matchesKey(data, "up") || kb.matches(data, "tui.select.up")
											? -1
											: matchesKey(data, "down") ||
													kb.matches(data, "tui.select.down")
												? 1
												: matchesKey(data, "pageUp") ||
														kb.matches(data, "tui.select.pageUp")
													? -rows
													: matchesKey(data, "pageDown") ||
															kb.matches(data, "tui.select.pageDown")
														? rows
														: 0;
									if (!delta) return;
									scroll += delta;
									follow = false;
								}
								tui.requestRender();
							},
							render(availableWidth: number) {
								try {
									if (run !== transcript.runId) {
										run = transcript.runId;
										anchor = undefined;
										scroll = 0;
										top = 0;
										follow = true;
									}
									const screen = tui.terminal.rows;
									const framed = availableWidth >= 8 && screen >= 5;
									const showFooter = screen >= 3;
									rows = Math.max(
										1,
										screen - 1 - Number(showFooter) - (framed ? 2 : 0),
									);
									const inner = Math.max(1, availableWidth - (framed ? 4 : 0));
									if (width !== inner) {
										width = inner;
										cache = new WeakMap();
									}
									const dim = (s: string) => theme.fg("dim", s);
									const accent = (s: string) => theme.fg("accent", s);
									const wrap = (s: string) => wrapTextWithAnsi(s, inner);
									const entryLines = (entry: TranscriptEntry) => {
										let lines = cache.get(entry);
										if (!lines) {
											lines = [
												...wrap(entry.label).map((line) =>
													theme.fg(
														entry.role === "author"
															? "success"
															: entry.role === "reviewer"
																? "accent"
																: "muted",
														line,
													),
												),
												...(entry.heading
													? wrap(entry.heading.title).map(accent)
													: []),
												...(entry.heading?.reference
													? wrap(entry.heading.reference).map(dim)
													: []),
												...wrap(entry.text.trimEnd()),
											];
											cache.set(entry, lines);
										}
										return lines;
									};
									const preview = transcript.preview;
									const header = () =>
										accent(
											`Peer review transcript · ${follow ? "Following" : "Paused"}${preview ? " · Unvalidated reply" : ""}`,
										);
									const footer = dim(
										"↑↓ PgUp/PgDn · End: live · Esc/Alt+R: close",
									);
									if (screen <= 1)
										return [truncateToWidth(header(), availableWidth, "")];
									const blocks: { entry?: TranscriptEntry; lines: string[] }[] =
										transcript.history.map((entry) => ({
											entry,
											lines: entryLines(entry),
										}));
									if (preview) blocks.push({ lines: entryLines(preview) });
									if (transcript.dropped)
										blocks.unshift({
											lines: wrap(
												`${transcript.dropped} older entries omitted.`,
											).map(dim),
										});
									if (!blocks.length)
										blocks.push({
											lines: wrap(transcript.emptyMessage).map(dim),
										});
									let total = 0;
									const layout = blocks.map(({ entry, lines }, index) => {
										const start = total;
										const separator = index < blocks.length - 1;
										total += lines.length + Number(separator);
										return { entry, lines, start, end: total, separator };
									});
									const last = Math.max(0, total - rows);
									if (anchor && !follow) {
										const block = layout.find(
											({ entry }) => entry === anchor?.entry,
										);
										top = block
											? block.start +
												Math.min(anchor.offset, block.end - block.start - 1)
											: 0;
									}
									top = follow
										? last
										: Math.max(0, Math.min(last, top + scroll));
									if (scroll > 0 && top === last) follow = true;
									scroll = 0;
									anchor = undefined;
									const visible: string[] = [];
									for (const {
										entry,
										lines,
										start,
										end,
										separator,
									} of layout) {
										if (end <= top) continue;
										const skip = Math.max(0, top - start);
										if (!follow && entry && top >= start)
											anchor = { entry, offset: skip };
										visible.push(
											...lines.slice(skip, skip + rows - visible.length),
										);
										if (separator && visible.length < rows) visible.push("");
										if (visible.length === rows) break;
									}
									const padding = Array<string>(rows - visible.length).fill("");
									const body = [
										header(),
										...visible,
										...padding,
										...(showFooter ? [footer] : []),
									].map((line) => {
										const text = truncateToWidth(line, inner, "");
										return framed
											? `${dim("│")} ${text}${" ".repeat(inner - visibleWidth(text))} ${dim("│")}`
											: text;
									});
									return framed
										? [
												dim(`╭${"─".repeat(inner + 2)}╮`),
												...body,
												dim(`╰${"─".repeat(inner + 2)}╯`),
											]
										: body;
								} catch {
									return [
										truncateToWidth(
											"Peer review transcript unavailable · Esc to close",
											availableWidth,
											"",
										),
									];
								}
							},
						};
					},
					{
						overlay: true,
						overlayOptions: { width: "90%", anchor: "top-center" },
					},
				);
			} catch {
				// A presentation failure must not reject a review operation.
				try {
					ctx.ui.notify(
						"Could not open live peer review transcript",
						"warning",
					);
				} catch {
					/* UI already gone */
				}
			} finally {
				unsubscribe?.();
				if (open === view) open = undefined;
			}
		})();
	};
	return {
		show,
		close,
		async toggle(ctx: ViewContext) {
			if (ctx.mode === "tui") {
				if (open) close();
				else show(ctx);
			} else if (ctx.mode === "rpc") {
				await ctx.ui.editor(transcriptTitle, transcript.snapshot());
			}
		},
	};
}
