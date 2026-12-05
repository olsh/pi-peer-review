import { createHash } from "node:crypto";
import { readFileSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import {
	getAgentDir,
	type ExtensionAPI,
	type ExtensionContext,
	type ToolInfo,
} from "@earendil-works/pi-coding-agent";
import {
	batchTool,
	fromPlanMode,
	gitTool,
	handoffTool,
} from "./project-tools.ts";

export type ToolGrant = { name: string; fingerprint: string };
export type ToolCandidate = ToolGrant & {
	description: string;
	destination: string;
};
export const disabledTools = new Set(["bash", "powershell", "edit", "write"]);
const reserved = new Set([
	gitTool,
	handoffTool,
	"read",
	"grep",
	"find",
	"ls",
	"codemode",
	"tool_search",
	"list_mcp_resources",
	"list_mcp_resource_templates",
	"read_mcp_resource",
]);

function stable(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(stable);
	if (value && typeof value === "object")
		return Object.fromEntries(
			Object.entries(value)
				.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
				.map(([key, item]) => [key, stable(item)]),
		);
	return value;
}

function digest(value: unknown) {
	return createHash("sha256")
		.update(JSON.stringify(stable(value)))
		.digest("hex");
}

function smallFile(path: string) {
	const entry = statSync(path);
	if (!entry.isFile() || entry.size > 2_000_000)
		throw new Error("Unverifiable source");
	return readFileSync(path, "utf8");
}

function servers(path: string): Record<string, unknown> {
	let text: string;
	try {
		text = smallFile(path);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
		throw error;
	}
	const value: unknown = JSON.parse(text.replace(/^\uFEFF/, ""));
	if (
		!record(value) ||
		(value.mcpServers !== undefined && !record(value.mcpServers))
	)
		throw new Error("Invalid MCP configuration");
	return value.mcpServers ?? {};
}

function record(value: unknown): value is Record<string, unknown> {
	return !!value && typeof value === "object" && !Array.isArray(value);
}

const normalize = (name: string) => name.replace(/-/g, "_");

type Servers = {
	global: Record<string, unknown>;
	project: Record<string, unknown>;
};
function configuredServers(ctx: ExtensionContext): Servers {
	return {
		global: servers(join(getAgentDir(), "mcp.json")),
		project: ctx.isProjectTrusted()
			? servers(join(ctx.cwd, ".pi", "mcp.json"))
			: {},
	};
}

// Compare the on-disk entry with the configuration Pi loaded at session start.
// A new on-disk endpoint cannot stand in for an old, still connected endpoint.
function serverEntry(config: Servers, alias: string) {
	const matching = (items: Record<string, unknown>) =>
		Object.entries(items).filter(
			([name]) => normalize(name) === normalize(alias),
		);
	const global = matching(config.global);
	const project = matching(config.project);
	if (
		global.length > 1 ||
		project.length > 1 ||
		[...global, ...project].some(
			([name, value]) => name !== alias || !record(value),
		)
	)
		throw new Error("Ambiguous MCP server identity");
	return [global[0], project[0]];
}

export function approvalCatalog(pi: ExtensionAPI) {
	let initial: Servers | undefined;
	const sources = new Map<string, string>();
	function start(ctx: ExtensionContext) {
		sources.clear();
		const known = [
			...pi.getAllTools(),
			...pi.getCommands().filter(({ source }) => source === "extension"),
		];
		for (const { sourceInfo } of known) {
			if (!isAbsolute(sourceInfo.path) || sources.has(sourceInfo.path))
				continue;
			try {
				sources.set(
					sourceInfo.path,
					digest([realpathSync(sourceInfo.path), smallFile(sourceInfo.path)]),
				);
			} catch {
				/* Unverifiable file source. */
			}
		}
		try {
			initial = configuredServers(ctx);
		} catch {
			initial = undefined;
		}
	}
	function snapshot(ctx: ExtensionContext) {
		const sourceProofs = new Map<string, string | undefined>();
		const serverProofs = new Map<string, string | undefined>();
		let config: Servers | null | undefined;
		let registrations: ReturnType<ExtensionAPI["getMcpServers"]> | undefined;
		function sourceProof(path: string) {
			if (!sourceProofs.has(path)) {
				try {
					const proof = digest([realpathSync(path), smallFile(path)]);
					// A tool may be the first public resource Pi reports for its extension.
					if (!sources.has(path)) sources.set(path, proof);
					sourceProofs.set(
						path,
						sources.get(path) === proof ? proof : undefined,
					);
				} catch {
					sourceProofs.set(path, undefined);
				}
			}
			return sourceProofs.get(path);
		}
		function serverProof(alias: string) {
			if (!serverProofs.has(alias)) {
				if (config === undefined) {
					try {
						config = configuredServers(ctx);
					} catch {
						config = null;
					}
				}
				let proof: string | undefined;
				if (initial && config) {
					try {
						const entry = serverEntry(config, alias);
						registrations ??= pi.getMcpServers();
						const matches = registrations.filter(
							({ name }) => normalize(name) === normalize(alias),
						);
						if (digest(entry) === digest(serverEntry(initial, alias))) {
							if (entry.some(Boolean) && !matches.length) proof = digest(entry);
							else if (
								!entry.some(Boolean) &&
								matches.length === 1 &&
								matches[0].name === alias
							)
								proof = digest(matches[0]);
						}
					} catch {
						/* Ambiguous server identity. */
					}
				}
				serverProofs.set(alias, proof);
			}
			return serverProofs.get(alias);
		}
		return function candidate(tool: ToolInfo): ToolCandidate | undefined {
			const { name, description, sourceInfo } = tool;
			if (
				disabledTools.has(name) ||
				reserved.has(name) ||
				tool.exposure === "hidden" ||
				tool.annotations?.destructiveHint === true
			)
				return;
			let identity: unknown;
			let destination: string;
			try {
				if (name === batchTool) {
					if (!fromPlanMode(tool)) return;
					identity = "bounded planning runner v1";
					destination =
						"Calls only the tools you separately approve for planning.";
				} else if (tool.reachesTools) {
					return; // Only our runner's non-dispatch capabilities are known.
				} else if (
					name.startsWith("mcp__") ||
					sourceInfo.path === "builtin:mcp"
				) {
					const alias = tool.namespace?.aliases?.[0];
					if (
						sourceInfo.path !== "builtin:mcp" ||
						!initial ||
						!alias ||
						tool.namespace?.name !== `mcp__${normalize(alias)}` ||
						!name.startsWith(`${tool.namespace.name}__`)
					)
						return;
					identity = serverProof(alias);
					if (!identity) return;
					destination = `Call arguments go to the connected MCP server “${alias}”.`;
				} else {
					if (!isAbsolute(sourceInfo.path)) return;
					identity = sourceProof(sourceInfo.path);
					if (!identity) return;
					destination = `Extension: ${sourceInfo.path}. Its implementation controls where arguments go and what the call does.`;
				}
				const fingerprint = digest([
					name,
					description,
					sourceInfo,
					tool.parameters,
					tool.promptGuidelines,
					tool.namespace,
					tool.annotations,
					tool.exposure,
					identity,
				]);
				return { name, description, fingerprint, destination };
			} catch {
				return;
			}
		};
	}
	return { start, snapshot };
}
