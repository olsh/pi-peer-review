import assert from "node:assert/strict";
import test from "node:test";
import { Agent } from "@earendil-works/pi-agent-core";
import {
	fauxAssistantMessage,
	fauxProvider,
} from "@earendil-works/pi-ai/providers/faux";
import {
	type ExtensionUIContext,
	ModelRuntime,
} from "@earendil-works/pi-coding-agent";
import {
	getKeybindings,
	stripTerminalSequences,
	Text,
	TuiAltScreen,
	TuiMainScreen,
	type Component,
	type Terminal,
	visibleWidth,
} from "@earendil-works/pi-tui";
import type { Finding } from "../src/protocol.ts";
import { Transcript } from "../src/transcript.ts";
import { transcriptView } from "../src/transcript-view.ts";

await test("transcript replaces provisional text with validated evidence, sanitizes, bounds, and resets", () => {
	const transcript = new Transcript();
	transcript.configure("debug", "provider/model");
	const stop = transcript.subscribe(() => {
		throw new Error("display disconnected");
	});
	transcript.activity({ type: "text", delta: "{\x1b]52;c;" });
	transcript.activity({
		type: "text",
		delta: "clipboard\x07\u009bformatted\r\npartial",
	});
	assert.match(transcript.snapshot(), /unvalidated\)\n\{ formatted\npartial/);
	assert.doesNotMatch(transcript.snapshot(), /clipboard/);
	transcript.workflow({ type: "reviewer-retry", round: 1 });
	assert.match(transcript.snapshot(), /requesting one correction/);
	assert.doesNotMatch(transcript.snapshot(), /partial/);
	transcript.activity({ type: "text", delta: "corrected provisional text" });
	transcript.workflow({
		type: "findings",
		round: 1,
		items: [],
		explanation: "Verified the patch.",
	});
	assert.match(
		transcript.snapshot(),
		/Reviewer \(provider\/model\) · Round 1\nNo findings\.\nVerified the patch/,
	);
	assert.doesNotMatch(transcript.snapshot(), /provisional/);
	transcript.activity({ type: "tool-start", name: "files" });
	transcript.activity({ type: "tool-end", name: "files", failed: true });
	assert.match(
		transcript.snapshot(),
		/Listing committed files[\s\S]+files failed/,
	);
	stop();
	transcript.setPermissions(
		`Nested tools shared: ${"shared, ".repeat(2_000)}. Excluded: write, bash.`,
	);
	for (let i = 0; i < 250; i++) transcript.add("Review status", `Entry ${i}`);
	transcript.activity({ type: "text", delta: "a".repeat(10_000) });
	assert.equal(transcript.history.length, 200);
	assert.ok(transcript.dropped > 0);
	assert.match(transcript.preview?.text ?? "", /Text truncated/);
	assert.doesNotMatch(transcript.snapshot(), /Tool permissions/);
	assert.match(transcript.permissionSnapshot(), /Excluded: write, bash\.$/);
	transcript.reset();
	assert.equal(transcript.snapshot(), "No review");
	assert.equal(
		transcript.permissionSnapshot(),
		"No reviewer tool permissions recorded.",
	);
});

await test("info keeps discussion and disputes without tool activity or raw replies", () => {
	const transcript = new Transcript();
	transcript.reset(true);
	transcript.configure("info", "provider/reviewer-model");
	assert.equal(transcript.snapshot(), "Preparing review scope…");
	transcript.add("Scope · Round 1", "3 commits, 5 files, +756/-123");
	assert.equal(transcript.setPermissions("Excluded: bash"), true);
	assert.equal(transcript.setPermissions("Excluded: write, bash"), false);
	transcript.workflow({ type: "status", text: "Preparing the round" });
	transcript.workflow({ type: "reviewer-retry", round: 1 });
	for (let i = 0; i < 250; i++) {
		transcript.activity({ type: "tool-start", name: "history" });
		transcript.activity({ type: "tool-end", name: "history", failed: true });
	}
	transcript.activity({ type: "text", delta: "RAW REVIEWER JSON" });
	assert.equal(transcript.preview, undefined);
	assert.equal(transcript.dropped, 0);
	assert.equal(transcript.permissionSnapshot(), "Excluded: write, bash");

	transcript.workflow(
		{
			type: "author",
			round: 1,
			items: [
				{
					id: "R1F1",
					decision: "needs_evidence",
					evidence: {
						checked: "Read the caller.",
						establishes: "No current caller passes the input.",
						question: "Which supported caller passes it?",
					},
				},
			],
		},
		"provider/author-model",
	);
	transcript.workflow({
		type: "reviewer",
		round: 1,
		items: [
			{ id: "R1F1", decision: "confirm", evidence: "Checked the caller." },
		],
	});
	transcript.workflow({ type: "dispute", ids: ["R1F1"] });
	assert.equal(
		transcript.snapshot(),
		[
			"Scope · Round 1\n3 commits, 5 files, +756/-123",
			"Author (provider/author-model) · Round 1\nRound 1 · Finding 1 · Evidence requested\nChecked: Read the caller.\nEstablishes: No current caller passes the input.\nOpen question: Which supported caller passes it?",
			"Reviewer (provider/reviewer-model) · Round 1\nRound 1 · Finding 1 · Confirmed\nChecked the caller.",
			"Unresolved disputes\nRound 1 · Finding 1",
		].join("\n\n"),
	);
});

const timeoutFinding: Finding = {
	id: "R2F1",
	title: "[P2] Missing timeout on retry",
	priority: "P2",
	file: "src/retry.ts",
	start: 42,
	end: 44,
	body: "The retry can wait indefinitely.",
	confidence: 1,
	state: "open",
	fix: "not required",
};

await test("finding titles follow revisions into replies and fix reports", () => {
	const transcript = new Transcript();
	transcript.workflow({
		type: "findings",
		round: 2,
		items: [timeoutFinding],
		explanation: "Retry needs a deadline.",
	});
	transcript.workflow({
		type: "reviewer",
		round: 2,
		items: [
			{
				id: timeoutFinding.id,
				decision: "revise",
				evidence: "Only the last retry has no deadline.",
				revision: {
					...timeoutFinding,
					title: "[P3] Missing timeout on final retry",
					priority: "P3",
					start: 44,
				},
			},
		],
	});
	transcript.workflow({
		type: "author",
		round: 2,
		items: [
			{
				id: timeoutFinding.id,
				decision: "accept",
				evidence: {
					checked: "Read the retry path.",
					establishes: "The final call has no deadline.",
					question: null,
				},
			},
		],
	});
	transcript.workflow({
		type: "fixes",
		round: 2,
		report: {
			items: [
				{
					id: timeoutFinding.id,
					status: "fixed",
					evidence: "Applied a deadline.",
				},
			],
			head: "0123456789abcdef0123456789abcdef01234567",
		},
	});
	const snapshot = transcript.snapshot();
	assert.match(
		snapshot,
		/Missing timeout on retry\nRound 2 · Finding 1 · P2\nsrc\/retry.ts:42–44/,
	);
	assert.match(
		snapshot,
		/Missing timeout on final retry · Revised\nRound 2 · Finding 1 · P3\nOnly the last retry has no deadline\.\nRevised finding:\nsrc\/retry.ts:44/,
	);
	assert.match(snapshot, /Missing timeout on final retry · Accepted/);
	assert.match(snapshot, /Round 2 fix report · 0123456789ab/);
	assert.match(
		snapshot,
		/Missing timeout on final retry · Fixed\nRound 2 · Finding 1 · P3\nApplied a deadline\./,
	);
	assert.doesNotMatch(snapshot, /R2F1/);
	transcript.reset();
	transcript.workflow({ type: "dispute", ids: [timeoutFinding.id] });
	assert.equal(
		transcript.snapshot(),
		"Unresolved disputes\nRound 2 · Finding 1",
	);
});

await test("long dispute lists preserve every finding reference", () => {
	const transcript = new Transcript();
	const items = Array.from({ length: 32 }, (_, i) => ({
		...timeoutFinding,
		id: `R2F${i + 1}`,
		title: `${timeoutFinding.title} ${"word ".repeat(50)}`,
	}));
	transcript.workflow({
		type: "findings",
		round: 2,
		items,
		explanation: "Review findings.",
	});
	transcript.workflow({ type: "dispute", ids: items.map(({ id }) => id) });
	const disputes = transcript.history.filter(
		({ label }) => label === "Unresolved disputes",
	);
	assert.ok(disputes.length > 1);
	const lines = disputes.flatMap(({ text }) => text.split("\n"));
	assert.equal(lines.length, items.length);
	for (const [i, line] of lines.entries()) {
		assert.ok(line.startsWith("Missing timeout on retry"));
		assert.ok(line.endsWith(`Round 2 · Finding ${i + 1} · P2`));
	}
});

for (const Tui of [TuiMainScreen, TuiAltScreen]) {
	await test(`${Tui.name}: scripted live overlay redraws, pauses, follows, and restores focus`, async () => {
		const transcript = new Transcript();
		const view = transcriptView(transcript);
		const peer = fauxProvider({
			tokensPerSecond: 200,
			tokenSize: { min: 2, max: 2 },
		});
		peer.setResponses([
			fauxAssistantMessage(`new live reply${"!".repeat(40)}`),
		]);
		const runtime = await ModelRuntime.create({ refreshOnCreate: false });
		runtime.registerNativeProvider(peer.provider);
		const agent = new Agent({
			initialState: { model: peer.getModel() },
			streamFn: (m, c, o) => runtime.streamSimple(m, c, o),
		});
		let previewReady: (() => void) | undefined;
		const preview = new Promise<void>((resolve) => {
			previewReady = resolve;
		});
		const unsubscribe = agent.subscribe((event) => {
			if (
				event.type === "message_update" &&
				event.assistantMessageEvent.type === "text_delta"
			) {
				transcript.activity({
					type: "text",
					delta: event.assistantMessageEvent.delta,
				});
				if (transcript.preview?.text.includes("new live reply"))
					previewReady?.();
			}
		});
		let output = "";
		let input: ((data: string) => void) | undefined;
		let underlyingInput: string | undefined;
		let height = 22;
		const terminal: Terminal = {
			get rows() {
				return height;
			},
			columns: 66,
			kittyProtocolActive: false,
			start(onInput) {
				input = onInput;
			},
			stop() {},
			async drainInput() {},
			write(data) {
				output += data;
			},
			moveBy() {},
			hideCursor() {},
			showCursor() {},
			clearLine() {},
			clearFromCursor() {},
			clearScreen() {},
			setTitle() {},
			setProgress() {},
			setProgramStatus() {},
		};
		const tui = new Tui(terminal);
		const primary = new Text("primary Pi conversation");
		const editor = {
			render: () => ["editor"],
			invalidate() {},
			handleInput(data: string) {
				underlyingInput = data;
			},
		};
		tui.addChild(primary);
		tui.addChild(editor);
		tui.setFocus(editor);
		tui.start();
		let component: Component | undefined;
		const ui: Pick<ExtensionUIContext, "custom" | "editor" | "notify"> = {
			async custom(factory, options) {
				return new Promise((resolve, reject) => {
					let dismiss = () => {};
					void Promise.resolve(
						factory(
							tui,
							{
								fg: (color: string, text: string) =>
									`\x1b[${color === "success" ? 32 : color === "accent" ? 36 : 90}m${text}\x1b[0m`,
							} as Parameters<typeof factory>[1],
							getKeybindings() as Parameters<typeof factory>[2],
							(value) => {
								dismiss();
								resolve(value);
							},
						),
					)
						.then((c) => {
							assert.equal(options?.overlay, true);
							component = c;
							const handle = tui.showOverlay(
								c,
								typeof options.overlayOptions === "function"
									? options.overlayOptions()
									: options.overlayOptions,
							);
							dismiss = () => {
								handle.hide();
								c.dispose?.();
							};
						})
						.catch(reject);
				});
			},
			async editor() {
				assert.fail("Unexpected snapshot dialog");
			},
			notify(message) {
				assert.fail(message);
			},
		};
		const ctx = { mode: "tui" as const, ui };
		const screen = () => {
			output = "";
			tui.renderNow(true);
			return stripTerminalSequences(output);
		};
		const key = (data: string) => {
			assert.ok(input);
			input(data);
		};
		try {
			transcript.reset(true);
			await view.toggle(ctx);
			assert.match(screen(), /Preparing review scope…/);
			assert.equal(
				component?.render(59).length,
				height,
				"short transcripts still fill the overlay",
			);
			for (let i = 0; i < 10; i++)
				transcript.add("Author (test/author)", `Word ${i} 界😀`, {
					role: "author",
				});
			transcript.configure("debug", "test/reviewer");
			assert.match(screen(), /Word 9/);
			assert.ok(output.includes("\x1b[32mAuthor (test/author)"));
			assert.doesNotMatch(output, /Word 0/);
			key("\x1b[H");
			assert.match(screen(), /Paused[\s\S]+Word 0/);
			let ended = false;
			const finished = agent.prompt("Review").then(() => {
				ended = true;
			});
			await Promise.race([preview, finished]);
			assert.equal(
				ended,
				false,
				"the renderer can show reply text before completion",
			);
			assert.doesNotMatch(screen(), /new live reply/);
			key("\x1b[F");
			assert.match(screen(), /Following[\s\S]+new live reply/);
			assert.ok(output.includes("\x1b[36mReviewer (test/reviewer)"));
			await finished;
			height = 8;
			assert.match(screen(), /Following[\s\S]+new live reply/);
			for (const rows of [1, 2, 4, 5, 8, 22]) {
				height = rows;
				const lines = component?.render(8);
				assert.equal(lines?.length, height);
				assert.ok(lines?.every((line) => visibleWidth(line) <= 8));
			}
			key("\x1br");
			assert.doesNotMatch(screen(), /Peer review transcript/);
			key("x");
			assert.equal(underlyingInput, "x");
			view.show(ctx);
			await Promise.resolve();
			assert.match(screen(), /new live reply/);
			transcript.reset();
			height = 48;
			transcript.workflow({
				type: "findings",
				round: 2,
				items: [timeoutFinding],
				explanation: "One retry issue.",
			});
			transcript.workflow({
				type: "reviewer",
				round: 2,
				items: [
					{
						id: timeoutFinding.id,
						decision: "confirm",
						evidence: "The final retry has no deadline.",
					},
				],
			});
			assert.match(
				screen(),
				/Missing timeout on retry · Confirmed[\s\S]+Round 2 · Finding 1 · P2[\s\S]+The final retry has no deadline/,
			);
			assert.doesNotMatch(output, /R2F1/);
			assert.ok(output.includes("\x1b[90mRound 2 · Finding 1 · P2"));
			transcript.reset();
			for (let i = 0; i < 200; i++) transcript.add("Author", `History ${i}`);
			screen();
			key("\x1b[H");
			assert.match(screen(), /History 14\b/);
			assert.equal(component?.render(59).length, 48);
			assert.match(component?.render(59).at(-2) ?? "", /Esc\/Alt\+R: close/);
			key("\x1b[6~");
			screen();
			assert.match(
				component?.render(59)[4] ?? "",
				/History 15\b/,
				"Page Down uses the resized viewport",
			);
			height = 22;
			key("\x1b[H");
			screen();
			for (let i = 0; i < 4; i++) key("\x1b[B");
			screen();
			assert.match(component?.render(59)[2] ?? "", /History 1\b/);
			transcript.add("Author", "History 200");
			assert.equal(transcript.dropped, 1);
			screen();
			assert.match(component?.render(59)[2] ?? "", /History 1\b/);
			key("\x1b");
			assert.doesNotMatch(screen(), /Peer review transcript/);
			assert.equal(underlyingInput, "x");
		} finally {
			unsubscribe();
			agent.abort();
			view.close();
			tui.stop();
		}
	});
}

await test("RPC uses only a snapshot and a failed TUI overlay is recoverable", async () => {
	const transcript = new Transcript();
	transcript.add("Validation", "Tests passed.");
	let snapshot = "",
		attempts = 0,
		failures = 0;
	const view = transcriptView(transcript);
	const ui: Pick<ExtensionUIContext, "custom" | "editor" | "notify"> = {
		async editor(_title, prefill) {
			snapshot = prefill ?? "";
			return "edited";
		},
		async custom() {
			attempts++;
			throw new Error("cannot show");
		},
		notify() {
			failures++;
		},
	};
	view.show({ mode: "rpc", ui });
	await view.toggle({ mode: "rpc", ui });
	assert.equal(snapshot, "Validation\nTests passed.");
	assert.equal(transcript.snapshot(), snapshot);
	assert.equal(attempts, 0);
	await view.toggle({ mode: "tui", ui });
	await view.toggle({ mode: "tui", ui });
	assert.equal(attempts, 2);
	assert.equal(failures, 2);
});
