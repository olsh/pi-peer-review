import assert from "node:assert/strict";
import {
	mkdir,
	mkdtemp,
	readFile,
	realpath,
	rm,
	symlink,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import type { ToolInfo } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { localGit } from "../src/git.ts";
import {
	clipInspection,
	eligibleTool,
	gitExecutable,
	gitTool,
	handoffAvailability,
	handoffTool,
	inspectGit,
	projectGuidance,
	scopePath,
} from "../src/plan-mode/project-tools.ts";

await test("clipped inspection results mark the truncation without exceeding either output limit", () => {
	for (const limit of [1800, 8000]) {
		assert.equal(clipInspection("x".repeat(limit), limit).length, limit);
		const clipped = clipInspection("x".repeat(limit + 1), limit);
		assert.equal(clipped.length, limit);
		assert.match(clipped, /\[Output clipped\]$/);
	}
});

await test("inspection and advisor handoff reject registrations from a different extension", () => {
	const ownPath = fileURLToPath(
		new URL("../src/plan-mode/index.ts", import.meta.url),
	);
	const registration = (
		name: string,
		exposure: ToolInfo["exposure"],
		path: string,
	): ToolInfo => ({
		name,
		exposure,
		description: "fixture",
		parameters: Type.Object({}),
		sourceInfo: { path, source: "test", scope: "project", origin: "top-level" },
	});
	assert.equal(eligibleTool(registration(gitTool, "direct", ownPath)), true);
	const bash = registration("bash", "direct", "builtin:bash");
	assert.equal(eligibleTool(bash), false);
	assert.equal(eligibleTool(bash, true), true);
	assert.equal(
		eligibleTool(registration("bash", "direct", ownPath), true),
		false,
	);
	assert.equal(
		eligibleTool(
			registration(gitTool, "direct", fileURLToPath(import.meta.url)),
		),
		false,
	);
	assert.equal(
		handoffAvailability(
			[registration(handoffTool, "model-only", fileURLToPath(import.meta.url))],
			[handoffTool],
		),
		"missing or conflicting registration",
	);
	assert.equal(
		handoffAvailability([registration(handoffTool, "model-only", ownPath)], []),
		"inactive",
	);
});

await test("project guidance reads verified live content, not Pi's cached text", async (t) => {
	const temp = await mkdtemp(join(tmpdir(), "plan-guidance-"));
	t.after(() => rm(temp, { recursive: true, force: true, maxRetries: 3 }));
	const home = await realpath(temp);
	const root = join(home, "repo");
	await mkdir(root);
	const path = join(root, "AGENTS.md");
	const outside = join(home, "outside.md");
	const alias = join(home, "alias");
	await symlink(root, alias, "junction");
	await symlink(home, join(root, "escape"), "junction");
	await mkdir(join(root, "internal"));
	await symlink(join(root, "internal"), join(root, "linked"), "junction");
	await writeFile(join(root, "internal", "AGENTS.md"), "linked guidance");
	await writeFile(path, "live guidance");
	const reads: unknown[] = [];
	await writeFile(outside, "outside content");
	const guidance = await projectGuidance(
		root,
		alias,
		{
			contextFiles: [
				{ path: join(alias, "AGENTS.md"), content: "old outside content" },
				{ path: outside, content: "external" },
				{
					path: join(alias, "linked", "AGENTS.md"),
					content: "internal symlink",
				},
				{
					path: join(alias, "escape", "outside.md"),
					content: "external symlink",
				},
			],
		},
		new AbortController().signal,
		{
			name: "read",
			label: "Fixture reader",
			description: "Read fixture guidance",
			parameters: Type.Object({}),
			async execute(_id, args) {
				reads.push(args);
				return {
					content: [{ type: "text", text: await readFile(path, "utf8") }],
					details: undefined,
				};
			},
		},
	);
	assert.deepEqual(reads, [{ path, limit: 120 }]);
	assert.deepEqual(guidance, {
		instructions: [{ path: "AGENTS.md", content: "live guidance" }],
		skills: [],
	});
});

await test("Git executable lookup ignores relative and workspace PATH entries", async (t) => {
	const temp = await mkdtemp(join(tmpdir(), "plan-git-path-"));
	t.after(() => rm(temp, { recursive: true, force: true, maxRetries: 3 }));
	const trusted = await realpath(temp);
	const root = join(trusted, "workspace");
	await mkdir(root);
	const name = process.platform === "win32" ? "git.exe" : "git";
	await writeFile(join(root, name), "workspace fixture", { mode: 0o755 });
	await writeFile(join(trusted, name), "external fixture", { mode: 0o755 });
	await assert.rejects(
		gitExecutable(root, ["", ".", root].join(delimiter)),
		/No Git executable/,
	);
	assert.equal(
		await gitExecutable(root, ["", ".", root, trusted].join(delimiter)),
		join(trusted, name),
	);
});

await test("Git staged diff includes pointer-only changes without a nested submodule checkout", async (t) => {
	const temp = await mkdtemp(join(tmpdir(), "plan-gitlink-"));
	t.after(() => rm(temp, { recursive: true, force: true, maxRetries: 3 }));
	const root = await realpath(temp);
	const git = (args: string[]) => localGit(root, args);
	await git(["init", "-b", "test"]);
	await git(["config", "user.name", "Fixture"]);
	await git(["config", "user.email", "fixture@example.invalid"]);
	await git(["commit", "--allow-empty", "-m", "first"]);
	const from = await git(["rev-parse", "HEAD"]);
	await git(["update-index", "--add", "--cacheinfo", `160000,${from},module`]);
	await git(["commit", "-m", "record initial pointer"]);
	const to = await git(["rev-parse", "HEAD"]);
	await git(["update-index", "--cacheinfo", `160000,${to},module`]);
	const staged = await inspectGit(root, "staged");
	assert.ok(staged.includes(`-Subproject commit ${from}`));
	assert.ok(staged.includes(`+Subproject commit ${to}`));
	assert.match(await inspectGit(root, "status"), /Submodule state excluded/);
	assert.match(
		await inspectGit(root, "unstaged"),
		/Submodule state excluded[\s\S]*no changes outside submodules/,
	);
});

await test("Git worktree evidence qualifies clean filters and clips large displayed diffs", async (t) => {
	const temp = await mkdtemp(join(tmpdir(), "plan-git-output-"));
	t.after(() => rm(temp, { recursive: true, force: true, maxRetries: 3 }));
	const root = await realpath(temp);
	const git = (args: string[]) => localGit(root, args);
	await git(["init", "-b", "test"]);
	await git(["config", "user.name", "Fixture"]);
	await git(["config", "user.email", "fixture@example.invalid"]);
	await git(["config", "filter.fixture.clean", "sed s/worktree-raw/CLEAN/g"]);
	await writeFile(
		join(root, ".gitattributes"),
		"filtered.txt filter=fixture\n",
	);
	await writeFile(join(root, "filtered.txt"), "CLEAN\n");
	await git(["add", "."]);
	await git(["commit", "-m", "baseline"]);
	await writeFile(join(root, "filtered.txt"), "worktree-raw\n");
	assert.equal(await git(["diff", "--", "filtered.txt"]), "");
	const evidence = await inspectGit(root, "unstaged");
	assert.match(evidence, /disables clean filters[\s\S]*\+worktree-raw/);
	await writeFile(join(root, "large.txt"), "large diff line\n".repeat(90_000));
	await git(["add", "large.txt"]);
	assert.ok((await git(["diff", "--cached"])).length > 1_048_576);
	const staged = await inspectGit(root, "staged");
	assert.match(staged, /large\.txt[\s\S]*\[Git output clipped\]$/);
	assert.ok(staged.length < 12_100);
});

await test("Git planning inspection reads live changes without running configured helpers or writing the index", async (t) => {
	const temp = await mkdtemp(join(tmpdir(), "plan-git-"));
	t.after(() => rm(temp, { recursive: true, force: true, maxRetries: 3 }));
	const root = await realpath(temp);
	const git = (args: string[]) => localGit(root, args);
	const livePath = join(root, "live.txt");
	await git(["init", "-b", "project-branch"]);
	await git(["config", "user.name", "Fixture"]);
	await git(["config", "user.email", "fixture@example.invalid"]);
	await writeFile(
		join(root, ".gitattributes"),
		"live.txt diff=tripwire filter=tripwire\n",
	);
	await writeFile(livePath, "committed evidence\n");
	await git(["add", "."]);
	await git(["commit", "-m", "baseline fixture"]);
	await writeFile(livePath, "staged evidence\n");
	await git(["add", "live.txt"]);
	await writeFile(livePath, "unstaged evidence with more bytes\n");
	await writeFile(join(root, "untracked.txt"), "untracked fixture\n");
	const marker = join(root, "helper-ran");
	const markerCommand = "echo executed > helper-ran";
	// Verify that the command would run in Git's shell without the inspection policy.
	await git(["-c", `diff.external=${markerCommand}`, "diff"]);
	assert.match(await readFile(marker, "utf8"), /executed/);
	await rm(marker);
	for (const [key, value] of [
		["core.fsmonitor", "./tripwire.sh"],
		["core.pager", markerCommand],
		["diff.external", markerCommand],
		["diff.tripwire.textconv", markerCommand],
		["filter.tripwire.clean", markerCommand],
		["filter.tripwire.process", markerCommand],
		["filter.tripwire.required", "true"],
	])
		await git(["config", key, value]);
	await writeFile(join(root, "tripwire.sh"), `#!/bin/sh\n${markerCommand}\n`, {
		mode: 0o755,
	});
	const index = join(root, ".git", "index");
	const before = await readFile(index);
	assert.match(
		await inspectGit(root, "status"),
		/project-branch[\s\S]*MM live\.txt[\s\S]*\?\? untracked\.txt/,
	);
	assert.match(await inspectGit(root, "unstaged"), /\+unstaged evidence/);
	assert.match(await inspectGit(root, "staged"), /\+staged evidence/);
	assert.match(await inspectGit(root, "history"), /baseline fixture/);
	assert.deepEqual(await readFile(index), before);
	await assert.rejects(readFile(marker), { code: "ENOENT" });
	await assert.rejects(
		scopePath(root, "read", { path: ".git/config" }),
		/native workspace path/,
	);
	await assert.rejects(
		scopePath(root, "read", { path: "../outside.txt" }),
		/outside the workspace/,
	);
});
