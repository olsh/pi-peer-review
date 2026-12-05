import assert from "node:assert/strict";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { localGit } from "../src/git.ts";
import { inspectGit, scopePath } from "../src/plan-mode/project-tools.ts";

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
		/outside the approved workspace/,
	);
});
