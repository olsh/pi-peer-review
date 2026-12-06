import { execFile, spawn } from "node:child_process";
import { constants, realpathSync } from "node:fs";
import { access, realpath, stat } from "node:fs/promises";
import { delimiter, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import type {
	BuildSystemPromptOptions,
	ExtensionToolContext,
	ToolInfo,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { check } from "../protocol.ts";

export const gitTool = "plan_git";
export const handoffTool = "plan_advisor_inspect";
export const batchTool = "plan_batch";
const fileTools = new Set(["read", "grep", "find", "ls"]);
export const supportedInspection = [...fileTools, gitTool, batchTool];
const ownSource = realpathSync(
	fileURLToPath(new URL("./index.ts", import.meta.url)),
);

export function fromPlanMode(tool: ToolInfo) {
	try {
		return realpathSync(tool.sourceInfo.path) === ownSource;
	} catch {
		return false;
	}
}

export function handoffAvailability(
	catalog: readonly ToolInfo[],
	active: readonly string[],
) {
	const tool = catalog.find(({ name }) => name === handoffTool);
	if (!tool || tool.exposure !== "model-only" || !fromPlanMode(tool))
		return "missing or conflicting registration";
	return active.includes(handoffTool) ? "available" : "inactive";
}

export function eligibleTool(tool: ToolInfo, allowBash = false) {
	// An MCP annotation describes intent, not workspace confinement. Do not trust
	// name collisions with native tools, or tools that can reach arbitrary tools.
	return (
		tool.exposure === "direct" &&
		((tool.name === batchTool && fromPlanMode(tool)) ||
			(!tool.reachesTools &&
				((tool.name === gitTool && fromPlanMode(tool)) ||
					((fileTools.has(tool.name) || (allowBash && tool.name === "bash")) &&
						tool.sourceInfo.path === `builtin:${tool.name}`))))
	);
}

function relativePath(root: string, path: string) {
	const rel = relative(root, path);
	return !isAbsolute(rel) &&
		!rel.split(sep).some((p) => p === ".." || p.toLowerCase() === ".git")
		? rel || "."
		: undefined;
}

// Match the native tools' route to the target without their @, tilde, file URL,
// shell-drive and Unicode-space aliases. Only pass back a canonical native path.
const ambiguous = /[\u00a0\u2000-\u200a\u202f\u205f\u3000]/u;
function nativePath(path: string) {
	return (
		!path.includes("\0") &&
		!ambiguous.test(path) &&
		!/^(?:[@~]|file:)/i.test(path) &&
		(process.platform !== "win32" ||
			!(
				path.startsWith("/") ||
				/^\\\\[?.]\\/.test(path) ||
				path.replace(/^[a-z]:/i, "").includes(":")
			)) &&
		!path
			.split(process.platform === "win32" ? /[\\/]/ : /\//)
			.some((part) => part.toLowerCase() === ".git")
	);
}

async function resolveInspectionPath(root: string, cwd: string, path: unknown) {
	check(
		typeof path === "string" && nativePath(path),
		"Use a native workspace path",
	);
	const requested = resolve(root, path);
	// Accept Pi's known checkout alias as a lexical path, but verify where it
	// actually leads before dispatch, just as for links within the workspace.
	check(
		relativePath(root, requested) || relativePath(cwd, requested),
		"Path is outside the workspace",
	);
	let actual: string;
	try {
		actual = await realpath(requested);
	} catch {
		throw new Error("Path does not exist in the workspace");
	}
	check(
		realPathInProject(root, actual) && nativePath(actual),
		"Resolved path is outside the workspace",
	);
	return actual;
}

export async function scopePath(
	root: string,
	name: string,
	input: Record<string, unknown>,
	cwd = root,
) {
	if (!fileTools.has(name)) return;
	const path = input.path ?? (name === "read" ? undefined : ".");
	const actual = await resolveInspectionPath(root, cwd, path);
	const entry = await stat(actual);
	check(
		name === "read"
			? entry.isFile()
			: entry.isDirectory() || (name === "grep" && entry.isFile()),
		"Inspection requires a regular file or directory",
	);
	input.path = actual;
}

function realPathInProject(root: string, actual: string) {
	// Canonical casing matters for Windows directories with per-directory case sensitivity.
	return (
		(actual === root ||
			actual.startsWith(root.endsWith(sep) ? root : `${root}${sep}`)) &&
		relativePath(root, actual)
	);
}

type Resources = Pick<BuildSystemPromptOptions, "contextFiles" | "skills">;
export async function projectGuidance(
	root: string,
	cwd: string,
	resources: Resources | undefined,
	signal: AbortSignal,
	read?: AgentTool,
) {
	let remaining = 16_000;
	const instructions: { path: string; content: string }[] = [];
	for (const file of (resources?.contextFiles ?? []).slice(0, 8)) {
		if (!read || !remaining) break;
		signal.throwIfAborted();
		try {
			const path = await resolveInspectionPath(root, cwd, file.path);
			const requested = resolve(root, file.path);
			const rel = relativePath(root, requested) ?? relativePath(cwd, requested);
			// Do not silently substitute the name of a link target for the
			// guidance filename that the operator's read policy may protect.
			if (!rel || resolve(root, rel) !== path) continue;
			signal.throwIfAborted();
			// Use the same native dispatch and Pi permission hooks as model calls.
			// Never send Pi's cached content from an earlier branch/link target.
			const result = await read.execute(
				"plan-guidance",
				{ path, limit: 120 },
				signal,
			);
			signal.throwIfAborted();
			const content = result.content
				.flatMap((part) => (part.type === "text" ? [part.text] : []))
				.join("\n")
				.slice(0, remaining);
			if (content) instructions.push({ path: relative(root, path), content });
			remaining -= content.length;
		} catch {
			signal.throwIfAborted();
			// Missing, denied, or out-of-scope guidance is not shared.
		}
	}
	const skills: { name: string; path: string }[] = [];
	for (const skill of (resources?.skills ?? []).slice(0, 50)) {
		signal.throwIfAborted();
		const path = await resolveInspectionPath(root, cwd, skill.filePath).catch(
			() => undefined,
		);
		if (path) skills.push({ name: skill.name, path: relative(root, path) });
	}
	signal.throwIfAborted();
	return { instructions, skills };
}

export function clipInspection(text: string, limit: number) {
	const marker = "\n[Output clipped]";
	if (text.length <= limit) return text;
	if (limit < marker.length) return marker.trim().slice(0, limit);
	return `${text.slice(0, limit - marker.length)}${marker}`;
}

export const inspectionBudget = () => ({ text: 32_000, image: 4_000_000 });

export function inspectionTools(
	ctx: ExtensionToolContext,
	shared: ReadonlySet<string>,
	verify: (name: string) => void,
	budget: ReturnType<typeof inspectionBudget>,
	allowImages = false,
) {
	return ctx.tools
		.filter((tool) => shared.has(tool.name))
		.map(
			(tool): AgentTool => ({
				name: tool.name,
				label: tool.name,
				description: tool.description,
				parameters: tool.parameters,
				execute: async (_id, args, signal) => {
					check(budget.text > 0, "Planning evidence budget exhausted");
					signal?.throwIfAborted();
					verify(tool.name);
					const outcome = await ctx.executeTool(tool.name, args, { signal });
					signal?.throwIfAborted();
					verify(tool.name);
					// Hook rejection/details can contain unrelated data; never forward them,
					// images, metadata, or structured results to the advisor.
					check(
						!outcome.isError,
						"Inspection failed or was blocked by Pi permissions",
					);
					const full = outcome.result.content
						.flatMap((block) => (block.type === "text" ? [block.text] : []))
						.join("\n");
					const text = clipInspection(full, Math.min(8_000, budget.text));
					budget.text -= text.length;
					const images =
						allowImages && tool.name === "read"
							? outcome.result.content.filter((block) => {
									if (
										block.type !== "image" ||
										block.data.length > budget.image
									)
										return false;
									budget.image -= block.data.length;
									return true;
								})
							: [];
					return {
						content: [
							...(text || !images.length
								? [{ type: "text" as const, text }]
								: []),
							...images,
						],
						details: undefined,
					};
				},
			}),
		);
}

const operations = ["status", "staged", "unstaged", "history"] as const;
export const gitParameters = Type.Object({
	operation: Type.Union(operations.map((operation) => Type.Literal(operation))),
});
const run = promisify(execFile);
const gitDisplayLimit = 12_000;
const gitUnavailable =
	"Git inspection unavailable (not a repository, missing objects, cancellation, or output limit)";

function displayGit(
	executable: string,
	args: string[],
	options: {
		cwd: string;
		env: NodeJS.ProcessEnv;
		signal?: AbortSignal;
		timeout: number;
		windowsHide: boolean;
	},
) {
	return new Promise<string>((resolve, reject) => {
		const child = spawn(executable, args, {
			...options,
			stdio: ["ignore", "pipe", "ignore"],
		});
		let prefix = "";
		let clipped = false;
		child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
			// Drain stdout so Git can finish, but never retain the full diff.
			const left = gitDisplayLimit - prefix.length;
			if (chunk.length > left) clipped = true;
			if (left > 0) prefix += chunk.slice(0, left);
		});
		child.once("error", () => reject(new Error(gitUnavailable)));
		child.once("close", (code) => {
			if (code === 0)
				resolve(clipped ? `${prefix}\n[Git output clipped]` : prefix);
			else reject(new Error(gitUnavailable));
		});
	});
}

export async function gitExecutable(
	root: string,
	path = process.env.PATH ?? "",
) {
	const outside = (candidate: string) => {
		const rel = relative(root, candidate);
		return isAbsolute(rel) || rel === ".." || rel.startsWith(`..${sep}`);
	};
	for (const raw of path.split(delimiter)) {
		const dir = raw.replace(/^"(.*)"$/, "$1");
		if (!isAbsolute(dir)) continue;
		const candidate = join(
			dir,
			process.platform === "win32" ? "git.exe" : "git",
		);
		if (!outside(candidate)) continue;
		try {
			const actual = await realpath(candidate);
			if (!outside(actual) || !(await stat(actual)).isFile()) continue;
			await access(actual, constants.X_OK);
			return actual;
		} catch {
			// Continue inspecting absolute PATH entries only.
		}
	}
	throw new Error("No Git executable found on PATH outside the workspace");
}

export async function inspectGit(
	root: string,
	operation: (typeof operations)[number],
	signal?: AbortSignal,
) {
	// Ignore inherited routing, transport, config and index overrides. Keep local
	// repository config for ordinary and linked worktrees and disable its helpers.
	const env = Object.fromEntries(
		Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)),
	);
	Object.assign(env, {
		GIT_CONFIG_NOSYSTEM: "1",
		GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null",
		GIT_OPTIONAL_LOCKS: "0",
		GIT_TERMINAL_PROMPT: "0",
		GIT_ALLOW_PROTOCOL: "",
		GIT_NO_LAZY_FETCH: "1",
	});
	const executable = await gitExecutable(root);
	const options = { cwd: root, env, signal, windowsHide: true, timeout: 8_000 };
	const argv = (args: string[]) => [
		"--no-pager",
		"--no-replace-objects",
		"-c",
		"core.fsmonitor=false",
		"-c",
		"core.untrackedCache=false",
		...args,
	];
	const git = async (args: string[], absent = false) => {
		signal?.throwIfAborted();
		try {
			return (
				await run(executable, argv(args), { ...options, maxBuffer: 1_048_576 })
			).stdout;
		} catch (error) {
			if (absent && (error as { code?: unknown }).code === 1) return "";
			throw new Error(gitUnavailable);
		}
	};
	check(operations.includes(operation), "Unknown Git inspection operation");
	const top = (await git(["rev-parse", "--show-toplevel"])).replace(
		/\r?\n$/,
		"",
	);
	check(
		(await realpath(top)) === root,
		"Git inspection requires the workspace to be the repository root",
	);
	const prefix = [`--work-tree=${root}`];
	if (operation === "status" || operation === "unstaged") {
		// Even --no-ext-diff/--no-textconv does not suppress clean filters on
		// worktree files. Override all locally defined filters before inspecting.
		const keys = await git(
			[
				...prefix,
				"config",
				"--includes",
				"--null",
				"--name-only",
				"--get-regexp",
				"^filter\\..*\\.(clean|process|required)$",
			],
			true,
		);
		check(keys.length < 4_000, "Too many Git filters for safe inspection");
		for (const key of new Set(keys.split("\0").filter(Boolean))) {
			check(
				/^filter\.[^=\r\n]+\.(?:clean|process|required)$/.test(key),
				"Unsupported Git filter key",
			);
			prefix.push("-c", `${key}=${key.endsWith(".required") ? "false" : ""}`);
		}
	}
	const args =
		operation === "status"
			? [
					"status",
					"--porcelain=v1",
					"--branch",
					"--no-ahead-behind",
					"--ignore-submodules=all",
					"--untracked-files=normal",
				]
			: operation === "history"
				? [
						"log",
						"-12",
						"--format=%h %s",
						"--no-color",
						"--no-notes",
						"--no-show-signature",
						"--no-decorate",
						"--no-patch",
						"HEAD",
						"--",
					]
				: [
						"diff",
						...(operation === "staged" ? ["--cached"] : []),
						"--no-color",
						"--no-ext-diff",
						"--no-textconv",
						"--no-renames",
						// Cached diffs can report gitlinks from the superproject alone.
						...(operation === "staged"
							? ["--ignore-submodules=none", "--submodule=short"]
							: ["--ignore-submodules=all"]),
						"--",
					];
	signal?.throwIfAborted();
	const text = await displayGit(
		executable,
		argv([...prefix, ...args]),
		options,
	);
	const excluded = operation === "unstaged" || operation === "status";
	return excluded
		? `[Submodule state excluded; use staged inspection for staged pointer changes. Worktree comparison disables clean filters (including global/system filters); filtered files may differ from normal Git output.]\n${text || "(no changes outside submodules)"}`
		: text || "(no changes)";
}
