// Scripted providers, real Pi JSON-RPC serialization. No credentials required.
import { fileURLToPath } from "node:url";
import { getCurrentTools } from "@earendil-works/pi-ai";
import {
	fauxAssistantMessage,
	fauxProvider,
	fauxText,
	fauxThinking,
	fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import {
	createAgentSession,
	DefaultResourceLoader,
	initTheme,
	ModelRuntime,
	runPrintMode,
	runRpcMode,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { submitPlan } from "../src/plan-mode/plan-submission.ts";

const [cwd, agentDir, mode] = process.argv.slice(2);
process.env.PI_CODING_AGENT_DIR = agentDir;
const primary = fauxProvider({
	provider: "rpc-author",
	models: [{ id: "test" }],
});
const advisor = fauxProvider({
	provider: "rpc-advisor",
	models: [{ id: "test" }],
});
const draft = fauxAssistantMessage(
	[
		fauxThinking("PRIVATE_RPC_THINKING"),
		fauxText("PRIVATE_RPC_DRAFT_PREAMBLE"),
		fauxToolCall(submitPlan, { steps: [{ title: "Remove this line." }] }),
	],
	{ stopReason: "toolUse" },
);
if (mode === "print-draft-fail") {
	primary.setResponses([
		fauxAssistantMessage("PRIVATE_RPC_INVALID_DRAFT", {
			stopReason: "error",
			errorMessage: "PRIVATE_RPC_PROVIDER_ERROR",
		}),
	]);
} else if (mode === "print-draft-invalid") {
	primary.setResponses([fauxAssistantMessage("PRIVATE_RPC_INVALID_DRAFT")]);
} else if (mode === "print-discussion") {
	primary.setResponses([
		fauxAssistantMessage(
			"Start with a keyword baseline. Which errors matter most?",
		),
	]);
} else {
	primary.setResponses([
		draft,
		(ctx) => {
			const askedForRecap = getCurrentTools(ctx.messages).some(
				({ name, parameters }) =>
					name === submitPlan && "decisions" in parameters.properties,
			);
			const steps = [{ title: "Keep this line instead." }];
			const decisions = [
				{ id: 1, outcome: "accepted", suggestion: "rollout", reason: "risk" },
			];
			return fauxAssistantMessage(
				[
					fauxText("PRIVATE_RPC_REVISION_RATIONALE"),
					fauxToolCall(
						submitPlan,
						askedForRecap ? { steps, decisions } : { steps },
					),
				],
				// Model a budget with room for the plan steps, but not the recap.
				{
					stopReason: mode === "print" && askedForRecap ? "length" : "toolUse",
				},
			);
		},
	]);
}
advisor.setResponses([
	fauxAssistantMessage(
		mode === "print-fail"
			? "PRIVATE_RPC_INVALID"
			: '{"concerns":["PRIVATE_RPC_CRITIQUE"]}',
	),
]);
const modelRuntime = await ModelRuntime.create({ refreshOnCreate: false });
modelRuntime.registerNativeProvider(primary.provider);
modelRuntime.registerNativeProvider(advisor.provider);
await Promise.all(
	[primary.getModel().provider, advisor.getModel().provider].map((provider) =>
		modelRuntime.refreshProviderAvailability(
			provider,
			new AbortController().signal,
		),
	),
);
const settingsManager = SettingsManager.inMemory({ retry: { enabled: false } });
const resourceLoader = new DefaultResourceLoader({
	cwd,
	agentDir,
	settingsManager,
	noExtensions: true,
	additionalExtensionPaths: [
		fileURLToPath(new URL("../src/plan-mode/index.ts", import.meta.url)),
	],
});
await resourceLoader.reload();
const { session } = await createAgentSession({
	cwd,
	agentDir,
	model: primary.getModel(),
	modelRuntime,
	resourceLoader,
	settingsManager,
	sessionManager: SessionManager.inMemory(cwd),
});
initTheme("dark", false);
session.extensionRunner.setFlagValue("plan", true);
const host = {
	session,
	setRebindSession() {},
	takeUnreportedDiagnostics: () => [],
	async dispose() {
		session.dispose();
	},
};
if (mode?.startsWith("print"))
	process.exitCode = await runPrintMode(host, {
		mode: "text",
		initialMessage:
			mode === "print-discussion" ? "Let's brainstorm" : "Plan my migration",
	});
else await runRpcMode(host);
