import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { installPlanMode, registerPlanFlag } from "./index.ts";

export default function bundledPlanMode(pi: ExtensionAPI) {
	// Pi parses extension flags before the command inventory is available.
	registerPlanFlag(pi);
	let start: ReturnType<typeof installPlanMode> | undefined;
	pi.on("session_start", async (_event, ctx) => {
		if (!start) {
			const commands = pi
				.getCommands()
				.filter(({ source }) => source === "extension");
			const planPaths = new Set(
				commands
					.filter(({ name }) => /^plan(?::\d+)?$/.test(name))
					.map(({ sourceInfo }) => sourceInfo.path),
			);
			// Match our standalone command pair from one source, not an unrelated /plan.
			if (
				commands.some(
					({ name, sourceInfo }) =>
						/^plan-advisor-settings(?::\d+)?$/.test(name) &&
						planPaths.has(sourceInfo.path),
				)
			) {
				ctx.ui.notify(
					"Using the existing Plan Advisor extension. Remove its manual entry to switch to the bundled copy.",
					"info",
				);
				return;
			}
			start = installPlanMode(pi);
		}
		await start(ctx);
	});
}
