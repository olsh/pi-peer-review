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
							last = 0,
							rows = 1,
							follow = true;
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
									top = last;
									follow = true;
								} else if (matchesKey(data, "home")) {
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
									top = Math.max(0, Math.min(last, top + delta));
									follow = delta > 0 && top === last;
								}
								tui.requestRender();
							},
							render(availableWidth: number) {
								try {
									if (run !== transcript.runId) {
										run = transcript.runId;
										top = 0;
										follow = true;
									}
									const framed = availableWidth >= 8;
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
												...wrap(entry.label).map(accent),
												...wrap(entry.text),
												"",
											];
											cache.set(entry, lines);
										}
										return lines;
									};
									const preview = transcript.preview;
									const header = accent(
										`Peer review transcript · ${follow ? "Following" : "Paused"}${preview ? " · Unvalidated reply" : ""}`,
									);
									const footer = dim(
										"↑↓ PgUp/PgDn · End: live · Esc/Alt+R: close",
									);
									const screen = tui.terminal.rows;
									if (screen < 6)
										return [truncateToWidth(header, availableWidth, "")];
									rows = Math.max(
										1,
										Math.min(22, Math.floor(screen * 0.68) - 4),
									);
									const blocks = transcript.history.map(entryLines);
									if (preview) blocks.push(entryLines(preview));
									if (transcript.dropped)
										blocks.unshift(
											wrap(`${transcript.dropped} older entries omitted.`).map(
												dim,
											),
										);
									if (blocks.length === 0) blocks.push([dim("No review")]);
									last = Math.max(
										0,
										blocks.reduce((sum, lines) => sum + lines.length, 0) - rows,
									);
									top = follow ? last : Math.min(last, top);
									const visible: string[] = [];
									let skip = top;
									for (const lines of blocks) {
										if (skip >= lines.length) {
											skip -= lines.length;
											continue;
										}
										visible.push(
											...lines.slice(skip, skip + rows - visible.length),
										);
										skip = 0;
										if (visible.length === rows) break;
									}
									const body = [header, ...visible, footer].map((line) => {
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
