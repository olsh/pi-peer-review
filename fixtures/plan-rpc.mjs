// Scripted providers, real Pi JSON-RPC serialization. No credentials required.
import { fileURLToPath } from "node:url";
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
	runRpcMode,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";

const [cwd, agentDir] = process.argv.slice(2);
process.env.PI_CODING_AGENT_DIR = agentDir;
const primary = fauxProvider({
	provider: "rpc-author",
	models: [{ id: "test" }],
});
const advisor = fauxProvider({
	provider: "rpc-advisor",
	models: [{ id: "test" }],
});
primary.setResponses([
	fauxAssistantMessage(fauxToolCall("plan_advisor_inspect", {}), {
		stopReason: "toolUse",
	}),
	fauxAssistantMessage([
		fauxThinking("PRIVATE_RPC_THINKING"),
		fauxText("PRIVATE_RPC_DRAFT_PREAMBLE\n\nPlan:\n1. Remove this line."),
	]),
	fauxAssistantMessage(
		"PRIVATE_RPC_REVISION_RATIONALE\n\nPlan:\n1. Keep this line instead.",
	),
]);
advisor.setResponses([
	fauxAssistantMessage('{"concerns":["PRIVATE_RPC_CRITIQUE"]}'),
]);
const modelRuntime = await ModelRuntime.create({ refreshOnCreate: false });
modelRuntime.registerNativeProvider(primary.provider);
modelRuntime.registerNativeProvider(advisor.provider);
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
await runRpcMode({
	session,
	setRebindSession() {},
	takeUnreportedDiagnostics: () => [],
	async dispose() {
		session.dispose();
	},
});
