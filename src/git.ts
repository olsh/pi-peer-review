import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { lstat, realpath, readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { gitPathSelector } from "./git-path.ts";
import { check } from "./protocol.ts";
const exec = promisify(execFile);
export async function git(
	cwd: string,
	args: string[],
	signal?: AbortSignal,
	absent = false,
	env?: NodeJS.ProcessEnv,
) {
	try {
		return (
			await exec("git", ["--no-replace-objects", "--no-pager", ...args], {
				cwd,
				signal,
				windowsHide: true,
				timeout: 90000,
				maxBuffer: 32 * 1024 * 1024,
				env: {
					...process.env,
					GIT_TERMINAL_PROMPT: "0",
					GIT_NO_LAZY_FETCH: "1",
					...env,
				},
			})
		).stdout.replace(/\r?\n$/, "");
	} catch (e) {
		if (absent && (e as { code: unknown }).code === 1) return "";
		throw new Error(
			`Git ${args[0] === "--bare" ? args[3] : args[0]} failed (cancelled, missing object, permissions, size limit, or changed refs); inspect repository privately`,
		);
	}
}
// An empty transport allowlist also blocks lazy fetches on older Git versions.
export const localGit: typeof git = (cwd, args, signal, absent, env) =>
	git(cwd, args, signal, absent, { ...env, GIT_ALLOW_PROTOCOL: "" });

export interface Intent {
	remote?: string;
	src?: string;
	dst?: string;
	upstream: boolean;
	directory?: string;
}
export type Shell = "bash" | "powershell";
const simple = /^[A-Za-z0-9_][A-Za-z0-9_./-]*$/;
const gitName = String.raw`[gG][iI][tT](?:\.[eE][xX][eE])?`;
const gitWord = `(?:${gitName}|"${gitName}"|'${gitName}')`;
const pushWord = `(?:push|"push"|'push')`;
const cOption = `(?:-C|"-C"|'-C')`;
const pathWord = {
	bash: String.raw`(?:[\p{L}\p{N}_.:/-]+|'[^'\r\n\x00]*'|"(?:\\\\|\\(?![\\"$\x60\r\n])|[^\\"$\x60!\r\n\x00])*")`,
	powershell: String.raw`(?:[\p{L}\p{N}_.:/\\-]+|'(?:''|[^'‘’\r\n\x00])*'|"[^"“”$\x60\r\n\x00]*")`,
};
const pushArgs = String.raw`(?:[\w./:-]+|'[\w./:-]+'|"[\w./:-]+")`;
const standalone = (shell: Shell) =>
	new RegExp(
		String.raw`^${shell === "bash" ? gitWord : String.raw`(?:${gitName}|&[ \t]+${gitWord})`}[ \t]+(?:${cOption}[ \t]+(${pathWord[shell]})[ \t]+)?${pushWord}((?:[ \t]+${pushArgs})*)$`,
		"u",
	);
const standalonePush = {
	bash: standalone("bash"),
	powershell: standalone("powershell"),
};
/** Decode standalone branch pushes; flag other apparent pushes without interpreting them. */
export function intercept(
	command: string,
	shell: Shell = "bash",
): Intent | "unsupported" | undefined {
	if (!/\bgit(?:\.exe)?\b/i.test(command) || !/\bpush\b/i.test(command)) return;
	const m = standalonePush[shell].exec(command.trim());
	if (!m) return "unsupported";
	const [, path, tail] = m;
	let directory: string | undefined;
	if (path !== undefined) {
		directory = /^["']/.test(path) ? path.slice(1, -1) : path;
		if (shell === "powershell" && path.startsWith("'"))
			directory = directory.replaceAll("''", "'");
		if (shell === "bash" && path.startsWith('"'))
			directory = directory.replaceAll("\\\\", "\\");
		if (!directory) return "unsupported";
	}
	const args: string[] = tail.match(/[\w./:-]+/g) ?? [];
	const upstream = args.includes("-u") || args.includes("--set-upstream");
	// --porcelain changes only Git's output; the original retry keeps the flag.
	const pos = args.filter(
		(a) => a !== "-u" && a !== "--set-upstream" && a !== "--porcelain",
	);
	if (pos.length > 2 || (pos[0] && !simple.test(pos[0]))) return "unsupported";
	const refs = pos[1]?.split(":");
	if (refs && (refs.length > 2 || refs.some((s) => !simple.test(s))))
		return "unsupported";
	return {
		...(directory === undefined ? {} : { directory }),
		remote: pos[0],
		src: refs?.[0],
		dst: refs?.[1],
		upstream,
	};
}

// Known global options are skipped for detection only, not review.
const gitGlobalFlags = new Set([
	"-p",
	"-P",
	"--paginate",
	"--no-pager",
	"--no-replace-objects",
	"--no-lazy-fetch",
	"--no-optional-locks",
	"--no-advice",
	"--bare",
	"--literal-pathspecs",
	"--glob-pathspecs",
	"--noglob-pathspecs",
	"--icase-pathspecs",
]);
const gitGlobalValueFlags = new Set([
	"-C",
	"-c",
	"--config-env",
	"--git-dir",
	"--work-tree",
	"--namespace",
	"--attr-source",
]);
function directPush(code: string, shell: Shell) {
	const [exe, ...args] = shellCommandWords(code, shell);
	if (!/^git(?:\.exe)?$/i.test(unquoteWord(exe ?? "", shell))) return;
	let config = false;
	for (let i = 0; i < args.length; i++) {
		const arg = unquoteWord(args[i], shell);
		if (arg === "push") return config ? "config-override" : "plain";
		if (gitGlobalFlags.has(arg)) continue;
		const equals = arg.indexOf("=");
		const flag = equals < 0 ? arg : arg.slice(0, equals);
		if (!gitGlobalValueFlags.has(flag)) return;
		if (equals < 0 && ++i === args.length) return;
		if (equals >= 0 && (flag === "-C" || flag === "-c")) return;
		config ||= flag === "-c" || flag === "--config-env";
	}
}

const bashQuoted = /'[^']*'|"(?:\\[\s\S]|[^"\\])*"/.source;
const psQuoted =
	/['‘’](?:['‘’]{2}|[^'‘’])*['‘’]|["“”](?:`[\s\S]|["“”]{2}|[^"`“”])*["“”]/
		.source;

// Scan common command boundaries, not shell programs in general.
function someShellCommand(
	command: string,
	shell: Shell,
	predicate: (code: string) => boolean,
) {
	const text = command.trim();
	const bash = shell === "bash";
	const syntax = bash
		? new RegExp(
				`${bashQuoted}|${/\\(?:\r?\n|[\s\S])|(?<![^\s;&|()])#[^\r\n]*|(?<!<)<<(-?)[ \t]*(?:'([^'\r\n]*)'|"([^"\r\n]*)"|([\w.-]+))|[<>]&|>\||&>>?|=\(|\(\(|(?<![^\s;&|()])[{}](?=$|[\s;&|()])|[;&|()\n]/.source}`,
				"g",
			)
		: new RegExp(
				`${/<#[\s\S]*?#>|@'\r?\n[\s\S]*?^'@|@"\r?\n[\s\S]*?^"@/.source}|${psQuoted}|${/`(?:\r?\n|[\s\S])|(?<![^\s;&|()])#[^\r\n]*|>&|(?<![^\s;&|()])[{}]|[;&|()\n]/.source}`,
				"gm",
			);
	const continuation = bash ? /\\\r?\n/g : /`\r?\n/g;
	const heredocs: { delimiter: string; stripTabs: boolean }[] = [];
	let start = 0;
	const fragment = (end: number) =>
		text.slice(start, end).replace(continuation, "").trim();
	const visit = (code: string) => !!code && predicate(code);
	for (let match = syntax.exec(text); match; match = syntax.exec(text)) {
		const [token, dash, single, double, bare] = match;
		const delimiter = single ?? double ?? bare;
		if (delimiter !== undefined)
			heredocs.push({ delimiter, stripTabs: dash === "-" });
		if (bash && (token === "=(" || token === "((")) {
			// These parentheses enclose data. In arithmetic, << is a shift.
			let depth = token === "((" ? 2 : 1;
			while (depth > 0) {
				const inner = syntax.exec(text)?.[0];
				if (!inner) return visit(fragment(text.length));
				if (inner === "((") depth += 2;
				if (inner === "(" || inner === "=(") depth++;
				if (inner === ")") depth--;
			}
			continue;
		}
		if (token.startsWith("#") || token.startsWith("<#")) {
			if (!fragment(match.index)) start = syntax.lastIndex;
			continue;
		}
		if (token.length !== 1 || !";&|(){}\n".includes(token)) continue;
		const code = fragment(match.index);
		if (bash && (token === "{" || token === "}") && code) continue;
		// An empty fragment before PowerShell's leading & leaves its command to scan next.
		if (visit(code)) return true;
		start = syntax.lastIndex;
		if (token !== "\n") continue;
		// Here-doc bodies are data, not commands. Resume after each delimiter.
		for (const { delimiter, stripTabs } of heredocs.splice(0)) {
			while (start < text.length) {
				const newline = text.indexOf("\n", start);
				const end = newline === -1 ? text.length : newline;
				const line = text.slice(start, end).replace(/\r$/, "");
				start = newline === -1 ? text.length : newline + 1;
				if ((stripTabs ? line.replace(/^\t+/, "") : line) === delimiter) break;
			}
		}
		syntax.lastIndex = start;
	}
	return visit(fragment(text.length));
}

export function blockedPushKind(command: string, shell: Shell) {
	let commands = 0;
	let plainPush = false;
	const configOverride = someShellCommand(command, shell, (code) => {
		commands++;
		const kind = directPush(code, shell);
		plainPush ||= kind === "plain";
		return kind === "config-override";
	});
	if (configOverride) return "config-override";
	if (commands > 1 && plainPush) return "compound";
}

// These options consume the next token even if it looks like a flag.
const ghCreateValueFlags = new Set([
	"--description",
	"-d",
	"--gitignore",
	"-g",
	"--homepage",
	"-h",
	"--license",
	"-l",
	"--remote",
	"-r",
	"--source",
	"-s",
	"--team",
	"-t",
	"--template",
	"-p",
]);
const quotedWord = {
	bash: new RegExp(`^(?:${bashQuoted})$`),
	powershell: new RegExp(`^(?:${psQuoted})$`),
};
const shellWords = {
	bash: new RegExp(
		`${/(&>>?|\d*(?:<<<|<<-?|<>|[<>]&|>\||>>?|<))/.source}|(?:${bashQuoted}|${/\\[\s\S]|[^\s'"\\<>&]/.source})+`,
		"g",
	),
	powershell: new RegExp(
		`${/<#[\s\S]*?#>|([1-6*]?>>?&?|<)/.source}|(?:${psQuoted}|${/`[\s\S]|[^\s'"‘’“”`<>]/.source})+`,
		"g",
	),
};

const unquoteWord = (word: string, shell: Shell) =>
	quotedWord[shell].test(word) ? word.slice(1, -1) : word;

function shellCommandWords(code: string, shell: Shell) {
	const words: string[] = [];
	let redirectTarget = false;
	for (const [word, redirect] of code.matchAll(shellWords[shell])) {
		if (shell === "powershell" && word.startsWith("<#")) continue;
		if (word.startsWith("#")) break;
		if (redirect) redirectTarget = true;
		else if (redirectTarget) redirectTarget = false;
		else if (
			shell !== "bash" ||
			words.length ||
			!/^[A-Za-z_]\w*\+?=/.test(word)
		)
			words.push(word);
	}
	return words;
}

/** Recognize literal GitHub CLI create-and-push commands without invoking gh. */
export function hasGhRepoCreatePush(command: string, shell: Shell) {
	const unquote = (word: string) => unquoteWord(word, shell);
	return someShellCommand(command, shell, (code) => {
		if (!code.includes("--push") || !/\bgh\b/i.test(code)) return false;
		const [exe, group, action, ...args] = shellCommandWords(code, shell);
		if (
			!exe ||
			!/^(?:.*[/\\])?gh(?:\.exe)?$/i.test(unquote(exe)) ||
			unquote(group ?? "") !== "repo" ||
			!/^(?:create|new)$/.test(unquote(action ?? ""))
		)
			return false;
		let push = false;
		for (let i = 0; i < args.length; i++) {
			const arg = unquote(args[i]);
			if (arg === "--") break;
			if (ghCreateValueFlags.has(arg)) i++;
			else if (arg === "--push") push = true;
			else if (arg.startsWith("--push="))
				push = /^(?:1|t|T|true|TRUE|True)$/.test(unquote(arg.slice(7)));
		}
		return push;
	});
}

export interface Checkout {
	root: string;
	source: string;
}
export const checkoutKey = ({ root, source }: Checkout) =>
	JSON.stringify([root, source]);
export interface PushTarget extends Checkout {
	remote: string;
	dest: string;
	endpoint: string;
	upstream: boolean;
}
export interface Scope extends PushTarget {
	tip: string;
	base: string;
	historyBase: string;
	old: string;
}
export const pushTargetKey = ({
	root,
	source,
	remote,
	dest,
	endpoint,
}: PushTarget) => JSON.stringify([root, source, remote, dest, endpoint]);
const config = (root: string, key: string, s?: AbortSignal) =>
	localGit(root, ["config", "--get-all", key], s, true);

function fetchSpecs(fetch: string) {
	return fetch.split(/\r?\n/).map((spec) => {
		const [source, local = ""] = spec.replace(/^[+^]/, "").split(":");
		return { source, local, exclude: spec.startsWith("^") };
	});
}
function mapRef(pattern: string, replacement: string, ref: string) {
	const star = pattern.indexOf("*");
	if (star === -1) return pattern === ref ? replacement : undefined;
	const prefix = pattern.slice(0, star),
		suffix = pattern.slice(star + 1);
	if (
		ref.length < prefix.length + suffix.length ||
		!ref.startsWith(prefix) ||
		!ref.endsWith(suffix)
	)
		return;
	return replacement.replace("*", () =>
		ref.slice(prefix.length, ref.length - suffix.length),
	);
}
function trackingRefs(fetch: string, dest: string) {
	const mapped = new Set<string>();
	for (const { source, local, exclude } of fetchSpecs(fetch)) {
		const tracking = mapRef(source, local, dest);
		if (tracking === undefined) continue;
		if (exclude) return [];
		if (tracking) mapped.add(tracking);
	}
	return [...mapped];
}
const branch = (v: string) => v.replace(/^refs\/heads\//, "");
export class PushOutsideReview extends Error {}
const fingerprint = (endpoint: string) =>
	createHash("sha256").update(endpoint).digest("hex");
async function branchPushEndpoint(
	root: string,
	remote: string,
	signal?: AbortSignal,
) {
	const bool = (key: string) =>
		localGit(root, ["config", "--type=bool", "--get", key], signal, true);
	const [url, followTags, recurse, submoduleRecurse] = await Promise.all([
		localGit(root, ["remote", "get-url", "--push", "--all", remote], signal),
		bool("push.followTags"),
		localGit(root, ["config", "--get", "push.recurseSubmodules"], signal, true),
		bool("submodule.recurse"),
	]);
	// Only a single branch at one endpoint fits this review scope. Git remains
	// free to execute any command that falls outside the automatic trigger.
	const mode = recurse || (submoduleRecurse === "true" ? "on-demand" : "no");
	return url &&
		!url.includes("\n") &&
		followTags !== "true" &&
		["no", "check"].includes(mode)
		? fingerprint(url)
		: "";
}
async function emptyTree(cwd: string, signal?: AbortSignal) {
	return (await localGit(
		cwd,
		["rev-parse", "--show-object-format"],
		signal,
	)) === "sha256"
		? "6ef19b41225c5369f1c104d45d8d85efa9b057b53b14b4b9b939dd74decc5321"
		: "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
}
// Select the pending patch, without requiring the destination to be an ancestor.
async function reviewFork(
	root: string,
	tip: string,
	ref: string,
	signal?: AbortSignal,
) {
	const fork =
		ref &&
		(await localGit(root, ["merge-base", "--all", ref, tip], signal, true));
	check(
		!fork.includes("\n"),
		"Multiple common ancestors. Choose an explicit local base for /peer-review.",
	);
	const path = await localGit(
		root,
		["rev-parse", "--git-path", "shallow"],
		signal,
	);
	const boundaries = await readFile(resolve(root, path), {
		encoding: "utf8",
		signal,
	}).catch((e: NodeJS.ErrnoException) => {
		if (e.code === "ENOENT") return "";
		throw e;
	});
	if (boundaries.trim()) {
		const message =
			"The shallow checkout is missing review history. Deepen it or choose a local base with complete outgoing history.";
		check(!ref || fork, message);
		const outgoing = new Set(
			(
				await localGit(
					root,
					["rev-list", ref ? `${ref}...${tip}` : tip, "--"],
					signal,
				)
			).split(/\r?\n/),
		);
		check(
			!boundaries
				.trim()
				.split(/\r?\n/)
				.some((oid) => outgoing.has(oid)),
			message,
		);
	}
	return fork;
}
export async function checkoutRoot(
	cwd: string,
	signal?: AbortSignal,
	directory?: string,
) {
	const path = directory === undefined ? [] : ["-C", directory];
	return realpath(
		await localGit(cwd, [...path, "rev-parse", "--show-toplevel"], signal),
	);
}
export async function branchCheckout(
	cwd: string,
	signal?: AbortSignal,
	directory?: string,
): Promise<Checkout> {
	const root = await checkoutRoot(cwd, signal, directory);
	const source = await localGit(root, ["symbolic-ref", "HEAD"], signal);
	check(source.startsWith("refs/heads/"), "A checked-out branch is required");
	return { root, source };
}
function commit(root: string, ref: string, signal?: AbortSignal) {
	return localGit(
		root,
		["rev-parse", "--verify", "--quiet", `${ref}^{commit}`],
		signal,
		true,
	);
}
export async function scope(
	cwd: string,
	i: Intent | undefined,
	signal?: AbortSignal,
	manualBase?: string,
): Promise<Scope> {
	if (i) return pushScope(await pushTarget(cwd, i, signal), signal);
	const { root, source } = await branchCheckout(cwd, signal);
	const g = (a: string[]) => localGit(root, a, signal);
	const tip = await g(["rev-parse", "--verify", source]);
	if (manualBase) check(simple.test(manualBase), "Invalid base ref");
	const ref =
		manualBase || (await g(["for-each-ref", "--format=%(upstream)", source]));
	const oid = ref ? await commit(root, ref, signal) : "";
	check(!manualBase || oid, "Review base not found in this checkout");
	const fork = await reviewFork(root, tip, oid, signal);
	return {
		root,
		source,
		tip,
		remote: "",
		dest: "",
		endpoint: "",
		upstream: false,
		old: oid,
		base: fork || (await emptyTree(root, signal)),
		historyBase: oid,
	};
}
export async function pushTarget(
	cwd: string,
	i: Intent,
	signal?: AbortSignal,
): Promise<PushTarget> {
	return resolvePushTarget(
		await branchCheckout(cwd, signal, i.directory),
		i,
		signal,
	);
}
export async function resolvePushTarget(
	{ root, source }: Checkout,
	i: Intent,
	signal?: AbortSignal,
): Promise<PushTarget> {
	const g = (a: string[]) => localGit(root, a, signal),
		conf = (k: string) => config(root, k, signal);
	const name = branch(source);
	const tracked = await conf(`branch.${name}.remote`);
	const remote =
		i.remote ||
		(await conf(`branch.${name}.pushRemote`)) ||
		(await conf("remote.pushDefault")) ||
		tracked ||
		"origin";
	check(
		simple.test(remote) &&
			(await g(["remote"])).split(/\r?\n/).includes(remote),
		"Unknown or ambiguous named remote",
	);
	const endpoint = await branchPushEndpoint(root, remote, signal);
	if (!endpoint)
		throw new PushOutsideReview("Push is not limited to one branch and URL");
	check(
		!i.dst || i.dst.startsWith("refs/heads/"),
		"Use an explicit refs/heads/... destination after the colon",
	);
	check(
		!i.src || i.src === source || i.src === name || i.src === "HEAD",
		"Only the checked-out branch can be reviewed",
	);
	if (i.src === name || i.src === "HEAD")
		check(
			(await g([
				"-c",
				"core.warnAmbiguousRefs=true",
				"rev-parse",
				"--verify",
				"--symbolic-full-name",
				i.src,
			])) === source,
			"Ambiguous local source name; use the full refs/heads/... source",
		);
	check(
		i.dst || !(await conf(`remote.${remote}.push`)),
		"Specify an explicit destination when the remote has configured push refspecs",
	);
	const mirror = await conf(`remote.${remote}.mirror`);
	check(
		!mirror || ["no", "false", "off", "0"].includes(mirror),
		"A mirror push does not select one review branch",
	);
	const merge = await conf(`branch.${name}.merge`);
	let dest = i.dst || source;
	if (!i.src) {
		const mode = (await conf("push.default")) || "simple";
		check(
			["current", "upstream", "simple"].includes(mode),
			"Unsupported push.default",
		);
		if (
			mode === "upstream" ||
			(mode === "simple" && (!tracked || tracked === remote))
		) {
			check(
				tracked === remote &&
					merge.startsWith("refs/heads/") &&
					!merge.includes("\n"),
				"Specify remote and branch explicitly for a new or triangular push",
			);
			check(mode !== "simple" || source === merge, "Upstream name mismatch");
			dest = merge;
		}
	}
	await g(["check-ref-format", dest]);
	return { root, source, remote, dest, endpoint, upstream: i.upstream };
}
async function exactRef(
	root: string,
	ref: string,
	signal?: AbortSignal,
	inspectType = false,
) {
	// Revision lookup can DWIM even a fully qualified but missing ref name.
	const format = `%(refname) %(objectname)${inspectType ? " %(objecttype) %(symref) %(HEAD)" : ""}`;
	const rows = await localGit(
		root,
		["for-each-ref", `--format=${format}`, "--", ref],
		signal,
	);
	const prefix = `${ref} `;
	const row = rows.split("\n").find((row) => row.startsWith(prefix));
	if (!row) return;
	const [oid, type, symref, head] = row.slice(prefix.length).split(" ");
	return {
		oid,
		directCommit: type === "commit" && !symref,
		isHead: head === "*",
	};
}
async function pushRefs(target: PushTarget, signal?: AbortSignal) {
	const { root, remote, dest } = target;
	const g = (a: string[]) => localGit(root, a, signal);
	const tip = await g(["rev-parse", "--verify", target.source]);
	// Use local tracking data for review scope. Git checks the live remote when the primary pushes.
	const fetch = await config(root, `remote.${remote}.fetch`, signal);
	const mappings = trackingRefs(fetch, dest);
	check(
		mappings.length < 2,
		"Multiple local tracking refs for the push destination",
	);
	const [tracking] = mappings;
	if (tracking) await g(["check-ref-format", tracking]);
	const old = tracking
		? await localGit(
				root,
				["rev-parse", "--verify", "--quiet", tracking],
				signal,
				true,
			)
		: "";
	return { tip, old, tracking, fetch };
}
type PushRefs = Awaited<ReturnType<typeof pushRefs>>;
async function scopeFromPushRefs(
	target: PushTarget,
	{ tip, old, fetch }: PushRefs,
	signal?: AbortSignal,
): Promise<Scope> {
	const { root, remote } = target;
	const g = (a: string[]) => localGit(root, a, signal);
	const exactCommit = async (ref: string) => {
		const match = await exactRef(root, ref, signal);
		return match ? commit(root, match.oid, signal) : "";
	};
	// A new destination uses a review baseline, not an expected remote tip.
	let baseline = old;
	if (!baseline) {
		baseline = await exactCommit(`refs/remotes/${remote}/HEAD`);
		if (!baseline) {
			const mains = trackingRefs(fetch, "refs/heads/main");
			if (mains.length === 1) {
				await g(["check-ref-format", mains[0]]);
				baseline = await exactCommit(mains[0]);
			}
		}
	}
	const fork = await reviewFork(root, tip, baseline, signal);
	return {
		...target,
		tip,
		old,
		base: fork || (await emptyTree(root, signal)),
		historyBase: old || fork,
	};
}
export async function pushScope(
	target: PushTarget,
	signal?: AbortSignal,
): Promise<Scope> {
	return scopeFromPushRefs(target, await pushRefs(target, signal), signal);
}

async function forkSync(
	{ root, remote, dest }: PushTarget,
	{ tip, old, tracking }: PushRefs,
	signal?: AbortSignal,
) {
	if (!tracking || !old || old === tip) return;
	const g = (args: string[], absent = false) =>
		localGit(root, args, signal, absent);
	const values = await g(
		[
			"config",
			"--local",
			"--no-includes",
			"--null",
			"--get-all",
			`remote.${remote}.peerReviewSyncUpstream`,
		],
		true,
	);
	// One NUL-terminated value, containing exactly three literal fields.
	const rule = /^([^\s\0]+)[ \t]+([^\s\0]+)[ \t]+([^\s\0]+)\0$/.exec(values);
	if (!rule) return;
	const [, forkDest, upstream, ref] = rule;
	if (
		forkDest !== dest ||
		upstream === remote ||
		!ref.startsWith("refs/heads/")
	)
		return;
	await g(["check-ref-format", ref]);
	if (!(await g(["remote"])).split(/\r?\n/).includes(upstream)) return;
	const fetch = await config(root, `remote.${upstream}.fetch`, signal);
	const mappings = trackingRefs(fetch, ref);
	if (mappings.length !== 1) return;
	const [upstreamTracking] = mappings;
	const namespace = `refs/remotes/${upstream}/`;
	if (
		!upstreamTracking.startsWith(namespace) ||
		upstreamTracking === tracking ||
		upstreamTracking === `${namespace}HEAD`
	)
		return;
	await g(["check-ref-format", upstreamTracking]);
	// An explicit fetch of another branch can also write this tracking ref.
	for (const { source, local, exclude } of fetchSpecs(fetch)) {
		if (!local || exclude) continue;
		const mapped = mapRef(local, source, upstreamTracking);
		if (mapped !== undefined && mapped !== ref) return;
	}
	if ((await g(["rev-parse", "--is-shallow-repository"])) !== "false") return;
	// Local grafts can fabricate ancestry even with replacement objects disabled.
	if (process.env.GIT_GRAFT_FILE !== undefined) return;
	const grafts = await g(["rev-parse", "--git-path", "info/grafts"]);
	if (
		await lstat(resolve(root, grafts)).catch((e: NodeJS.ErrnoException) => {
			if (e.code !== "ENOENT") throw e;
		})
	)
		return;
	const [fork, trusted] = await Promise.all(
		[tracking, upstreamTracking].map((name) =>
			exactRef(root, name, signal, true),
		),
	);
	if (!fork?.directCommit || fork.oid !== old || !trusted?.directCommit) return;
	const ancestor = async (a: string, b: string) =>
		(await g(["merge-base", "--all", a, b], true)) === a;
	if ((await ancestor(old, tip)) && (await ancestor(tip, trusted.oid)))
		return { remote: upstream, ref };
}

export async function preparePush(target: PushTarget, signal?: AbortSignal) {
	const refs = await pushRefs(target, signal);
	const sync = await forkSync(target, refs, signal).catch(() => {
		signal?.throwIfAborted();
		// Failure to prove the exception is not an exception to review.
		return undefined;
	});
	signal?.throwIfAborted();
	if (!sync)
		return {
			kind: "review" as const,
			scope: await scopeFromPushRefs(target, refs, signal),
		};
	// A HEAD-based push must still name the branch and tip we verified.
	const head = await exactRef(target.root, target.source, signal, true);
	check(
		head?.isHead && head.directCommit && head.oid === refs.tip,
		"The checked-out branch or tip changed during fork-sync preflight. Check the intended source and retry.",
	);
	return { kind: "fork-sync" as const, upstream: sync };
}
const range = (base: string, tip: string) => (base ? `${base}..${tip}` : tip);

export async function changesets(
	s: Scope,
	offset: number,
	signal?: AbortSignal,
) {
	return localGit(
		s.root,
		[
			"log",
			"--format=%H %s",
			`--skip=${offset}`,
			"-100",
			range(s.historyBase, s.tip),
			"--",
		],
		signal,
	);
}
const explicitPathspecEnv: NodeJS.ProcessEnv = {
	GIT_LITERAL_PATHSPECS: undefined,
	GIT_GLOB_PATHSPECS: undefined,
	GIT_NOGLOB_PATHSPECS: undefined,
	GIT_ICASE_PATHSPECS: undefined,
};

export async function committedBlobId(
	s: Scope,
	path: string,
	signal?: AbortSignal,
) {
	const entry = await localGit(
		s.root,
		["ls-tree", "--full-tree", s.tip, "--", `:(literal)${path}`],
		signal,
		false,
		explicitPathspecEnv,
	);
	return /^\d{6} blob ([0-9a-f]{40}(?:[0-9a-f]{24})?)\t/.exec(entry)?.[1];
}

export async function committedGit(
	root: string,
	tree: string,
	command: "diff" | "show",
	args: string[],
	signal?: AbortSignal,
) {
	const dir = await localGit(root, ["rev-parse", "--absolute-git-dir"], signal);
	// Run without a checkout or index. Newer Git reads committed attributes via
	// the environment; older Git ignores it and uses normal binary detection.
	return localGit(
		dir,
		[
			"--bare",
			"-c",
			"core.quotePath=true",
			command,
			"--no-ext-diff",
			"--no-textconv",
			"--no-color",
			"-O/dev/null",
			...args,
		],
		signal,
		false,
		{
			...explicitPathspecEnv,
			GIT_DIR: dir,
			GIT_WORK_TREE: undefined,
			GIT_INDEX_FILE: resolve(tmpdir(), `pi-peer-review-${randomUUID()}.index`),
			GIT_ATTR_SOURCE: tree,
		},
	);
}
const committedDiff = (
	s: Scope,
	options: string[],
	signal?: AbortSignal,
	pathspecs: string[] = [],
) =>
	committedGit(
		s.root,
		s.tip,
		"diff",
		["--submodule=short", ...options, s.base, s.tip, "--", ...pathspecs],
		signal,
	);

const patchOptions = ["--patch", "--unified=3", "--inter-hunk-context=0"];
export const diff = (s: Scope, signal?: AbortSignal) =>
	committedDiff(s, patchOptions, signal);

export interface ChangedFile {
	status: string;
	path: string;
	from?: string;
	quotedPath: string;
	quotedFrom?: string;
}
export async function changedFiles(
	s: Scope,
	signal?: AbortSignal,
): Promise<ChangedFile[]> {
	const output = await committedDiff(
		s,
		["--name-status", "--find-renames"],
		signal,
	);
	if (!output) return [];
	return output.split("\n").map((row) => {
		const [status, first, second] = row.split("\t");
		check(status && first, "Malformed Git change list");
		if (/^[RC]/.test(status)) {
			check(second, "Malformed Git rename or copy");
			return {
				status,
				path: gitPathSelector(second),
				from: gitPathSelector(first),
				quotedPath: second,
				quotedFrom: first,
			};
		}
		return { status, path: gitPathSelector(first), quotedPath: first };
	});
}

// Match both sides of a rename and use repo-relative paths for hunk anchors.
export async function fileDiff(
	s: Scope,
	file: ChangedFile,
	signal?: AbortSignal,
) {
	const options = [...patchOptions, "--find-renames", "--no-prefix"];
	const paths = file.from ? [file.from, file.path] : [file.path];
	const overlapping =
		file.from &&
		(file.path.startsWith(`${file.from}/`) ||
			file.from.startsWith(`${file.path}/`));
	if (!overlapping && !paths.some((path) => path.startsWith("./"))) {
		return committedDiff(
			s,
			options,
			signal,
			paths.flatMap((path) => [
				`:(top,literal)${path}`,
				// Git also matches a trailing-slash literal against the gitlink
				// itself. Exclude only entries below the path, not the gitlink.
				`:(top,exclude,glob)${path.replace(/[\\*?[\]]/g, "\\$&")}/**`,
			]),
		);
	}
	// Invalid UTF-8 bytes cannot be passed literally in a Node argv string.
	// For overlapping renames, a restricted candidate set can also change
	// Git's pairing. Use the same candidates as the inventory and filter its
	// quoted patch sections locally; unrelated sections never reach the model.
	const patch = await committedDiff(s, options, signal);
	const header = `diff --git ${file.quotedFrom ?? file.quotedPath} ${file.quotedPath}\n`;
	return patch
		.split(/(?=^diff --git )/m)
		.filter((section) => {
			if (!section.startsWith(header)) return false;
			if (!file.quotedFrom) return true;
			const kind = file.status.startsWith("C") ? "copy" : "rename";
			const lines = section.split("\n");
			return (
				lines.includes(`${kind} from ${file.quotedFrom}`) &&
				lines.includes(`${kind} to ${file.quotedPath}`)
			);
		})
		.join("")
		.replace(/\r?\n$/, "");
}

export async function scopeStats(s: Scope, signal?: AbortSignal) {
	const [count, numstat] = await Promise.all([
		localGit(
			s.root,
			["rev-list", "--count", range(s.historyBase, s.tip), "--"],
			signal,
		),
		committedDiff(s, ["--numstat"], signal),
	]);
	const rows = numstat ? numstat.split("\n") : [];
	let added = 0,
		deleted = 0;
	for (const row of rows) {
		// Git quotes tabs and newlines in paths without -z. Binary files report "-".
		const [ins, del] = row.split("\t", 2);
		if (ins !== "-") added += Number(ins);
		if (del !== "-") deleted += Number(del);
	}
	return { commits: Number(count), files: rows.length, added, deleted };
}
