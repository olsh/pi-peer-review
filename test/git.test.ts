import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, mkdir, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
import {
	git,
	localGit,
	changesets,
	scope,
	scopeStats,
	diff,
	changedFiles,
	committedBlobId,
	fileDiff,
	preparePush,
	PushOutsideReview,
	pushTarget,
	pushTargetKey,
	blockedPushKind,
	hasGhRepoCreatePush,
	intercept,
	type Intent,
} from "../src/git.ts";
import { reviewContext } from "../src/reviewer.ts";
const intent: Intent = {
	remote: "origin",
	src: "HEAD",
	dst: "refs/heads/reviewed",
	upstream: true,
};
await test("local bare remote: exact review scope, multiple commits and upstream", async (t) => {
	const dir = await mkdtemp(join(tmpdir(), "pi review git "));
	t.after(() => rm(dir, { recursive: true, force: true }));
	process.env.GIT_CONFIG_GLOBAL = join(dir, "empty");
	process.env.GIT_CONFIG_NOSYSTEM = "1";
	const work = join(dir, "work"),
		remote = join(dir, "bare");
	await mkdir(work);
	await git(dir, ["init", "--bare", remote]);
	const g = (...a: string[]) => git(work, a);
	await g("init", "-b", "main");
	await g("config", "user.name", "Test");
	await g("config", "user.email", "test@example.invalid");
	await g("remote", "add", "origin", remote);
	const commit = async (file: string) => {
		await writeFile(join(work, file), `${file}\n`);
		await g("add", file);
		await g("commit", "-m", file);
	};
	await commit("original");
	await commit("second");
	await assert.rejects(scope(work, { upstream: false }));
	await assert.rejects(
		scope(work, { ...intent, src: "other" }),
		/checked-out branch/,
	);
	await assert.rejects(
		scope(work, { ...intent, dst: "reviewed" }),
		/explicit refs\/heads/,
	);
	const s = new AbortController().signal;
	await g("config", "remote.origin.push", "refs/heads/main:refs/heads/release");
	await assert.rejects(
		scope(work, { remote: "origin", src: "main", upstream: false }),
		/explicit destination/,
	);
	const a = await scope(work, intent);
	await g("config", "--unset", "remote.origin.push");
	assert.match(await diff(a), /original/);
	assert.match(await diff(a), /second/);
	assert.deepEqual(await scopeStats(a), {
		commits: 2,
		files: 2,
		added: 2,
		deleted: 0,
	});
	await commit("fix");
	const b = await scope(work, intent);
	assert.notEqual(a.tip, b.tip);
	const targetKey = pushTargetKey(a);
	assert.equal(
		pushTargetKey(b),
		targetKey,
		"the destination key is stable; approvals must also compare the tip",
	);
	const otherBranch = await scope(work, { ...intent, dst: "refs/heads/other" });
	assert.notEqual(pushTargetKey(b), pushTargetKey(otherBranch));
	assert.notEqual(pushTargetKey(otherBranch), targetKey);
	await g("remote", "set-url", "--push", "origin", join(dir, "different"));
	assert.notEqual(pushTargetKey(await pushTarget(work, intent)), targetKey);
	await g("config", "--unset", "remote.origin.pushurl");
	await g("remote", "add", "other", remote);
	assert.notEqual(
		pushTargetKey(b),
		pushTargetKey(await scope(work, { ...intent, remote: "other" })),
	);
	assert.equal(await git(remote, ["branch", "--list"]), "");
	await g("update-ref", "refs/tags/HEAD", a.tip);
	await g("config", "core.warnAmbiguousRefs", "false");
	await assert.rejects(scope(work, intent), /Ambiguous local source name/);
	assert.equal((await scope(work, { ...intent, src: b.source })).tip, b.tip);
	await g("update-ref", "-d", "refs/tags/HEAD");
	await g("config", "--unset", "core.warnAmbiguousRefs");
	await g("config", "--add", "remote.origin.pushurl", remote);
	await g("config", "--add", "remote.origin.pushurl", join(dir, "secondary"));
	await g(
		"config",
		"remote.origin.push",
		"refs/heads/main:refs/heads/reviewed",
	);
	await assert.rejects(
		scope(work, { remote: "origin", upstream: false }),
		PushOutsideReview,
	);
	await g("config", "--unset", "remote.origin.push");
	await g("config", "--unset-all", "remote.origin.pushurl");
	for (const [key, value] of [
		["push.followTags", "true"],
		["push.recurseSubmodules", "on-demand"],
		["submodule.recurse", "true"],
	]) {
		await g("config", key, value);
		await assert.rejects(scope(work, intent), PushOutsideReview);
		await g("config", "--unset", key);
	}
	await g("config", "push.recurseSubmodules", "check");
	assert.equal((await scope(work, intent)).endpoint, b.endpoint);
	await g("config", "--unset", "push.recurseSubmodules");
	await g("push", "-u", "origin", `HEAD:${b.dest}`);
	assert.equal(await git(remote, ["rev-parse", "refs/heads/reviewed"]), b.tip);
	assert.equal(await g("config", "branch.main.merge"), "refs/heads/reviewed");
	await g(
		"config",
		"--replace-all",
		"remote.origin.fetch",
		"+refs/heads/reviewed:refs/remotes/origin/upstream-main",
	);
	await g("update-ref", "-d", "refs/remotes/origin/reviewed");
	await g("fetch", "origin");
	await commit("third");

	// A destination created at an advanced main must not prevent review of the
	// pending topic patch.
	await g("switch", "-c", "diverged", b.tip);
	await commit("remote-only");
	await g("push", "other", "HEAD:refs/heads/diverged");
	await g("switch", "main");
	const divergentIntent = {
		...intent,
		remote: "other",
		dst: "refs/heads/diverged",
	};
	const divergent = await scope(work, divergentIntent);
	assert.notEqual(divergent.old, b.tip);
	assert.equal(divergent.base, b.tip);
	const pending = await diff(divergent);
	assert.match(pending, /\+third/);
	assert.doesNotMatch(pending, /remote-only/);
	assert.equal(
		await diff(await scope(work, undefined, s, "other/diverged")),
		pending,
	);
	assert.equal(await git(remote, ["rev-parse", divergent.dest]), divergent.old);
	const shallow = join(dir, "shallow");
	await git(dir, [
		"clone",
		"--depth=1",
		"--no-single-branch",
		"--branch",
		"reviewed",
		pathToFileURL(remote).href,
		shallow,
	]);
	await assert.rejects(
		scope(shallow, undefined, s, "origin/diverged"),
		/shallow checkout is missing review history/,
	);
	await assert.rejects(
		scope(shallow, { ...intent, dst: "refs/heads/new-topic" }, s),
		/shallow checkout is missing review history/,
	);
	assert.equal(await diff(await scope(shallow, undefined, s, "HEAD")), "");

	const tree = await g("rev-parse", `${b.tip}^{tree}`);
	const cut = await g(
		"commit-tree",
		tree,
		"-p",
		divergent.tip,
		"-m",
		"hidden parent",
	);
	const shallowDest = await g(
		"commit-tree",
		tree,
		"-p",
		b.tip,
		"-p",
		cut,
		"-m",
		"shallow destination",
	);
	await g("update-ref", "refs/remotes/other/shallow-dest", shallowDest);
	const hiddenFork = {
		remote: "other",
		src: "HEAD",
		dst: "refs/heads/shallow-dest",
		upstream: false,
	};
	assert.equal((await scope(work, hiddenFork)).base, divergent.tip);
	const shallowPath = join(work, ".git", "shallow");
	await writeFile(shallowPath, `${cut}\n`);
	try {
		await assert.rejects(
			scope(work, hiddenFork),
			/shallow checkout is missing review history/,
		);
	} finally {
		await rm(shallowPath);
	}

	// Both parents are common ancestors and they disagree on the diff baseline.
	const left = await g("commit-tree", tree, "-p", b.tip, "-m", "left");
	const right = await g(
		"commit-tree",
		await g("rev-parse", `${a.tip}^{tree}`),
		"-p",
		b.tip,
		"-m",
		"right",
	);
	const ourMerge = await g(
		"commit-tree",
		tree,
		"-p",
		left,
		"-p",
		right,
		"-m",
		"local merge",
	);
	const theirMerge = await g(
		"commit-tree",
		tree,
		"-p",
		right,
		"-p",
		left,
		"-m",
		"other merge",
	);
	await g("update-ref", "refs/heads/crisscross", ourMerge);
	await g("update-ref", "refs/remotes/other/crisscross", theirMerge);
	await g("switch", "crisscross");
	await assert.rejects(
		scope(work, {
			remote: "other",
			src: "HEAD",
			upstream: false,
		}),
		/Multiple common ancestors/,
	);
	// Explicit manual comparison to the left parent includes the other parent.
	const chosen = await scope(work, undefined, s, left);
	const commits = (await changesets(chosen, 0)).split("\n");
	assert.deepEqual(
		new Set(commits),
		new Set([`${ourMerge} local merge`, `${right} right`]),
	);
	assert.equal((await scopeStats(chosen)).commits, 2);
	await g("switch", "main");

	await g("config", "push.default", "upstream");
	const c = await scope(work, { upstream: false });
	assert.equal(c.base, b.tip);
	assert.equal(c.dest, "refs/heads/reviewed");
	const offline = join(dir, "offline");
	await rename(remote, offline);
	try {
		assert.deepEqual(await scope(work, { upstream: false }), c);
		assert.match(await diff(c), /\+third/);
	} finally {
		await rename(offline, remote);
	}
	await git(remote, ["update-ref", c.dest, a.tip, b.tip]);
	assert.deepEqual(await scope(work, { upstream: false }), c);
	assert.equal(await git(remote, ["rev-parse", c.dest]), a.tip);
	await g("fetch", "origin");
	await writeFile(join(work, "dirty"), "untracked-only\n");
	await writeFile(join(work, "original"), "staged-only\n");
	await g("add", "original");
	await writeFile(join(work, "original"), "unstaged-only\n");
	await writeFile(join(work, "AGENTS.md"), "untracked instructions\n");
	const status = await g("status", "--porcelain");
	const dirty = await scope(work, intent);
	const external = {
		path: join(dir, "AGENTS.md"),
		content: "inherited instructions",
	};
	assert.deepEqual(
		await reviewContext(
			[
				external,
				{ path: join(work, "original"), content: "unstaged-only" },
				{ path: join(work, "AGENTS.md"), content: "untracked instructions" },
			],
			dirty,
			s,
		),
		[external, { path: join(work, "original"), content: "original" }],
	);
	assert.doesNotMatch(await diff(dirty), /(?:untracked|staged|unstaged)-only/);
	await g("push", "origin", `HEAD:${dirty.dest}`);
	assert.equal(await git(remote, ["rev-parse", dirty.dest]), c.tip);
	assert.equal(
		await git(remote, ["show", `${dirty.dest}:original`]),
		"original",
	);
	assert.equal(await g("status", "--porcelain"), status);
});
await test("new branch review uses the fork and keeps the cached destination separate", async (t) => {
	const dir = await mkdtemp(join(tmpdir(), "pi review first "));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const remote = join(dir, "remote"),
		work = join(dir, "work"),
		other = join(dir, "other");
	await git(dir, ["init", "--bare", "-b", "stable", remote]);
	const seed = join(dir, "seed");
	await git(dir, ["init", "-b", "main", seed]);
	const commit = async (cwd: string, file: string) => {
		await writeFile(join(cwd, file), `${file}\n`);
		await git(cwd, ["add", file]);
		await git(cwd, [
			"-c",
			"user.name=Fixture",
			"-c",
			"user.email=fixture@example.invalid",
			"commit",
			"-m",
			file,
		]);
		return git(cwd, ["rev-parse", "HEAD"]);
	};
	const main = await commit(seed, "main-only");
	await git(seed, ["switch", "-c", "stable"]);
	const baseline = await commit(seed, "stable-only");
	await git(seed, ["push", remote, "main", "stable"]);
	await git(dir, ["clone", remote, work]);
	await git(dir, ["clone", remote, other]);

	const g = (...a: string[]) => git(work, a);
	const newBranch = (name: string): Intent => ({
		remote: "origin",
		src: "HEAD",
		dst: `refs/heads/${name}`,
		upstream: false,
	});
	const atBaseline = newBranch("at-baseline");
	const empty = await scope(work, atBaseline);
	assert.equal(empty.base, empty.tip);
	assert.equal(empty.old, "");
	assert.equal(await diff(empty), "");
	assert.equal(await changesets(empty, 0), "");
	assert.equal((await scopeStats(empty)).commits, 0);
	await g("push", "origin", `HEAD:${empty.dest}`);
	assert.equal(await git(remote, ["rev-parse", empty.dest]), baseline);

	await g("switch", "-c", "topic");
	const first = await commit(work, "topic-first");
	const second = await commit(work, "topic-second");
	const advanced = await commit(other, "stable-advanced");
	await git(other, ["push", "origin", "stable"]);
	await g("fetch", "origin");
	assert.equal(await g("rev-parse", "refs/remotes/origin/HEAD"), advanced);

	const topic = newBranch("topic");
	const pending = await scope(work, topic);
	assert.equal(pending.base, baseline);
	assert.equal(pending.old, "");
	const patch = await diff(pending);
	assert.match(patch, /\+topic-first/);
	assert.match(patch, /\+topic-second/);
	assert.doesNotMatch(patch, /main-only|stable-only|stable-advanced/);
	assert.equal(
		await changesets(pending, 0),
		`${second} topic-second\n${first} topic-first`,
	);
	assert.deepEqual(await scopeStats(pending), {
		commits: 2,
		files: 2,
		added: 2,
		deleted: 0,
	});

	// The review scope is local until the new destination is fetched.
	await git(other, ["push", "origin", `${baseline}:${pending.dest}`]);
	assert.deepEqual(await scope(work, topic), pending);
	assert.equal(await git(remote, ["rev-parse", pending.dest]), baseline);

	await g("switch", "--orphan", "unrelated");
	const orphan = await commit(work, "orphan");
	const unrelated = await scope(work, newBranch("unrelated"));
	assert.equal(unrelated.old, "");
	assert.equal(unrelated.historyBase, "");
	assert.match(await diff(unrelated), /\+orphan/);
	assert.equal(await changesets(unrelated, 0), `${orphan} orphan`);
	assert.equal((await scopeStats(unrelated)).commits, 1);
	await g("switch", "topic");

	// A dangling remote HEAD falls back to main through the configured refspec,
	// not a hard-coded origin/main, and an exclusion wins over the positive map.
	const mappedMain = "refs/cache/origin/main";
	await g(
		"symbolic-ref",
		"refs/remotes/origin/HEAD",
		"refs/remotes/origin/missing",
	);
	await g(
		"config",
		"--replace-all",
		"remote.origin.fetch",
		"+refs/heads/*:refs/cache/origin/*",
	);
	await g("fetch", "origin");
	await g("update-ref", "refs/remotes/origin/main", baseline, main);
	const custom = await scope(work, newBranch("custom"));
	assert.equal(custom.base, main);
	assert.match(await diff(custom), /\+stable-only/);
	assert.equal((await scopeStats(custom)).commits, 3);

	await g("config", "--add", "remote.origin.fetch", "^refs/heads/main");
	assert.equal(await g("rev-parse", mappedMain), main);
	const excluded = await scope(work, newBranch("custom"));
	assert.equal(excluded.historyBase, "");
	assert.match(await diff(excluded), /\+main-only/);
	assert.equal((await scopeStats(excluded)).commits, 4);

	await g(
		"config",
		"--fixed-value",
		"--unset-all",
		"remote.origin.fetch",
		"^refs/heads/main",
	);
	const altMain = "+refs/heads/main:refs/cache/alternate/main";
	await g("config", "--add", "remote.origin.fetch", altMain);
	await g("fetch", "origin");
	assert.equal(await g("rev-parse", "refs/cache/alternate/main"), main);
	assert.equal((await scope(work, newBranch("custom"))).historyBase, "");
	await assert.rejects(
		scope(work, newBranch("main")),
		/Multiple local tracking refs for the push destination/,
	);

	await g(
		"config",
		"--fixed-value",
		"--unset-all",
		"remote.origin.fetch",
		altMain,
	);
	await g("symbolic-ref", "--delete", "refs/remotes/origin/HEAD");
	await g("update-ref", "-d", mappedMain, main);
	await g("branch", "refs/remotes/origin/HEAD", second);
	await g("branch", mappedMain, second);
	const shadowed = await scope(work, newBranch("custom"));
	assert.equal(shadowed.historyBase, "");
	assert.match(await diff(shadowed), /\+topic-second/);
});

await test("fork sync requires an exact configured upstream fast-forward", async (t) => {
	const dir = await mkdtemp(join(tmpdir(), "pi fork sync "));
	t.after(() => rm(dir, { recursive: true, force: true }));
	process.env.GIT_CONFIG_GLOBAL = join(dir, "global");
	process.env.GIT_CONFIG_NOSYSTEM = "1";
	const work = join(dir, "work"),
		fork = join(dir, "fork.git"),
		mainline = join(dir, "mainline.git");
	await git(dir, ["init", "-b", "main", work]);
	await git(dir, ["init", "--bare", fork]);
	await git(dir, ["init", "--bare", mainline]);
	const g = (...args: string[]) => git(work, args);
	await g("config", "user.name", "Fixture");
	await g("config", "user.email", "fixture@example.invalid");
	await g("remote", "add", "origin", fork);
	await g("remote", "add", "mainline", mainline);
	const tip = () => g("rev-parse", "HEAD");
	await g("commit", "--allow-empty", "-m", "fork base");
	const base = await tip();
	const dest = "refs/heads/main",
		trustedRef = "refs/remotes/mainline/trunk",
		forkRef = "refs/remotes/origin/main";
	await g("push", "origin", `HEAD:${dest}`);
	for (let i = 1; i <= 8; i++)
		await g("commit", "--allow-empty", "-m", `mainline change ${i}`);
	const upstreamTip = await tip();
	await g("push", "mainline", "HEAD:refs/heads/trunk");
	await g("fetch", "mainline");
	await g("reset", "--hard", "HEAD^");
	const syncTip = await tip();
	const args = { ...intent, dst: dest };
	const prepare = async (dst = dest) =>
		preparePush(await pushTarget(work, { ...args, dst }));
	const sync = {
		kind: "fork-sync",
		upstream: { remote: "mainline", ref: "refs/heads/trunk" },
	};
	const key = "remote.origin.peerReviewSyncUpstream";
	const rule = `${dest} mainline refs/heads/trunk`;
	const expectReview = async (why: string, dst = dest) => {
		assert.equal((await prepare(dst)).kind, "review", why);
	};

	await expectReview("no rule");
	await g("config", "--global", key, rule);
	await expectReview("global setting is not explicit local opt-in");
	await g("config", "--local", key, `${rule} extra`);
	await expectReview("malformed rule");
	await g("config", "--local", key, rule);
	await g("config", "--local", "--add", key, rule);
	await expectReview("duplicate values");
	await g("config", "--local", "--replace-all", key, rule);
	assert.deepEqual(
		await prepare(),
		sync,
		"a source tip behind upstream can be synced",
	);
	await g("reset", "--hard", upstreamTip);
	assert.deepEqual(
		await prepare(),
		sync,
		"the exact upstream tip can be synced",
	);
	await g("reset", "--hard", syncTip);
	await expectReview("other destinations are not opted in", "refs/heads/other");
	await g("update-ref", "-d", forkRef);
	await expectReview("new destination with no exact cached fork ref");
	const divergent = await g(
		"commit-tree",
		"HEAD^{tree}",
		"-p",
		base,
		"-m",
		"fork-only divergence",
	);
	await g("update-ref", forkRef, divergent);
	await expectReview("diverged fork destination");
	await g("update-ref", forkRef, base);

	await g("update-ref", trustedRef, base);
	await expectReview("stale tracking ref does not contain the sync tip");
	await g("update-ref", "-d", trustedRef);
	await g("update-ref", `refs/tags/${trustedRef}`, upstreamTip);
	await expectReview("missing tracking ref cannot be replaced by a DWIM tag");
	await g("symbolic-ref", trustedRef, "refs/heads/main");
	await expectReview("a symbolic upstream ref is not tracking evidence");
	await g("symbolic-ref", "--delete", trustedRef);
	await g("fetch", "mainline");
	const fetchKey = "remote.mainline.fetch";
	for (const extra of [
		"^refs/heads/trunk",
		"+refs/heads/trunk:refs/remotes/mainline/other",
	]) {
		await g("config", "--add", fetchKey, extra);
		await expectReview(`unusable mapping: ${extra}`);
		await g("config", "--fixed-value", "--unset-all", fetchKey, extra);
	}
	await g("push", "mainline", `${divergent}:refs/heads/staging`);
	const shared = `+refs/heads/staging:${trustedRef}`;
	await g("config", "--add", fetchKey, shared);
	await g("fetch", "mainline", "staging");
	assert.equal(await g("rev-parse", trustedRef), divergent);
	await g("reset", "--hard", divergent);
	await expectReview("another upstream branch can write the same tracking ref");
	await g("config", "--fixed-value", "--unset-all", fetchKey, shared);
	await g("fetch", "mainline");
	await g("reset", "--hard", syncTip);

	const captured = await pushTarget(work, args);
	await g("switch", "-c", "elsewhere", divergent);
	assert.equal(await g("rev-parse", "refs/heads/main"), syncTip);
	await assert.rejects(
		preparePush(captured),
		/checked-out branch or tip changed/,
	);
	await g("switch", "main");

	await g("config", "--local", key, `${dest} mainline refs/heads/build$$`);
	await g("push", "mainline", "HEAD:refs/heads/build$");
	await expectReview(
		"a single dollar is not the configured double-dollar branch",
	);
	await g("push", "mainline", "HEAD:refs/heads/build$$");
	assert.deepEqual(await prepare(), {
		kind: "fork-sync",
		upstream: { remote: "mainline", ref: "refs/heads/build$$" },
	});
	await g("config", "--local", key, rule);

	const shallowPath = join(work, ".git", "shallow");
	await writeFile(shallowPath, `${base}\n`);
	await expectReview("shallow checkout cannot skip");
	await rm(shallowPath);

	await g("commit", "--allow-empty", "-m", "fork-only change");
	const mixed = await prepare();
	assert.deepEqual(mixed, { kind: "review", scope: await scope(work, args) });
	if (mixed.kind === "review")
		assert.match(await changesets(mixed.scope, 0), /fork-only change/);
	await g("reset", "--hard", syncTip);
	assert.deepEqual(await prepare(), sync);
	assert.equal(
		await git(fork, ["rev-parse", dest]),
		base,
		"classification did not push",
	);
	await g("push", "origin", `HEAD:${dest}`);
	assert.equal(await git(fork, ["rev-parse", dest]), syncTip);
	await expectReview("no-op is not a sync advance");
	await g("commit", "--allow-empty", "-m", "new work after sync");
	await expectReview("local-only change after the fork caught up");
});

await test("local Git reads do not fetch missing promised blobs even without the lazy-fetch flag", async (t) => {
	const dir = await mkdtemp(join(tmpdir(), "pi review partial "));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const remote = join(dir, "remote"),
		work = join(dir, "work"),
		partial = join(dir, "partial");
	await git(dir, ["init", "--bare", remote]);
	await git(remote, ["config", "uploadpack.allowFilter", "true"]);
	await git(dir, ["init", "-b", "main", work]);
	await writeFile(join(work, "value"), "promised content\n");
	await git(work, ["add", "value"]);
	await git(work, [
		"-c",
		"user.name=Test",
		"-c",
		"user.email=test@example.invalid",
		"commit",
		"-m",
		"initial",
	]);
	await git(work, ["push", remote, "main"]);
	await git(dir, [
		"clone",
		"--branch",
		"main",
		"--no-checkout",
		"--filter=blob:none",
		pathToFileURL(remote).href,
		partial,
	]);
	const blob = await git(work, ["rev-parse", "HEAD:value"]);
	const args = ["cat-file", "blob", blob];
	const legacy = { GIT_NO_LAZY_FETCH: undefined };
	await assert.rejects(
		localGit(partial, args, undefined, false, legacy),
		/cat-file/,
	);
	assert.equal(
		await git(partial, args, undefined, false, legacy),
		"promised content",
	);
});

await test("scope statistics count commits and the net diff (including renamed and binary files)", async (t) => {
	const work = await mkdtemp(join(tmpdir(), "pi review stats "));
	t.after(() => rm(work, { recursive: true, force: true }));
	const g = (...a: string[]) => git(work, a);
	await g("init", "-b", "main");
	await g("config", "user.name", "Fixture");
	await g("config", "user.email", "fixture@example.invalid");
	await g("config", "diff.renames", "true");
	await g("config", "diff.context", "1000");
	await g("config", "diff.interHunkContext", "1000");
	const middle = "unchanged middle\n".repeat(30);
	await writeFile(join(work, "original name.txt"), "one\ntwo\nthree\n");
	await writeFile(join(work, "notes [x].txt"), `before\n${middle}old\n`);
	await g("add", ".");
	await g("commit", "-m", "base");
	const base = await g("rev-parse", "HEAD");

	await rename(join(work, "original name.txt"), join(work, "renamed name.txt"));
	await writeFile(join(work, "notes [x].txt"), `after\n${middle}old\nmore\n`);
	await writeFile(join(work, "binary"), Buffer.from([0, 1, 2]));
	await g("add", "-A");
	await g("commit", "-m", "changes");
	const beforeEmptyCommit = await g("rev-parse", "HEAD");
	await g("commit", "--allow-empty", "-m", "empty commit");
	const changed = await scope(work, undefined, undefined, base);
	const patch = await diff(changed);
	assert.match(patch, /-before\n\+after/);
	assert.match(patch, /\+more/);
	assert.equal((patch.match(/^@@ /gm) ?? []).length, 2);
	assert.ok(patch.split("unchanged middle").length < 10);
	await g("config", "diff.dstPrefix", "custom/");
	const files = await changedFiles(changed);
	assert.deepEqual(
		files.map(({ status, path, from }) => ({
			status,
			path,
			...(from === undefined ? {} : { from }),
		})),
		[
			{ status: "A", path: "binary" },
			{ status: "M", path: "notes [x].txt" },
			{ status: "R100", path: "renamed name.txt", from: "original name.txt" },
		],
	);
	const literalPatch = await fileDiff(changed, files[1]);
	assert.match(literalPatch, /^\+\+\+ notes \[x\]\.txt\t?$/m);
	assert.match(literalPatch, /^\+after$/m);
	assert.doesNotMatch(literalPatch, /rename from|Binary files/);
	const renamed = await fileDiff(changed, files[2]);
	assert.match(
		renamed,
		/rename from original name\.txt\nrename to renamed name\.txt/,
	);
	assert.doesNotMatch(renamed, /^@@ /m);
	assert.deepEqual(await scopeStats(changed), {
		commits: 2,
		files: 3,
		added: 2,
		deleted: 1,
	});
	const unchanged = await scope(work, undefined, undefined, beforeEmptyCommit);
	assert.deepEqual(await changedFiles(unchanged), []);
	assert.deepEqual(
		await scopeStats(await scope(work, undefined, undefined, "HEAD")),
		{
			commits: 0,
			files: 0,
			added: 0,
			deleted: 0,
		},
	);
});

await test("file patches exclude descendants but retain overlapping rename endpoints", async (t) => {
	const work = await mkdtemp(join(tmpdir(), "pi exact patch "));
	t.after(() => rm(work, { recursive: true, force: true }));
	const g = (...args: string[]) => git(work, args);
	await g("init", "-b", "main");
	await g("config", "user.name", "Fixture");
	await g("config", "user.email", "fixture@example.invalid");
	const original = Array.from({ length: 50 }, (_, i) => `line ${i}\n`).join("");
	await writeFile(join(work, "config"), "old config\n");
	await writeFile(join(work, "moved"), original);
	await mkdir(join(work, "old"));
	await writeFile(join(work, "old", "sibling"), original);
	await g("add", ".");
	await g("commit", "-m", "base");
	const base = await g("rev-parse", "HEAD");
	await rm(join(work, "config"));
	await mkdir(join(work, "config"));
	await writeFile(join(work, "config", "default.toml"), "new child\n");
	await rm(join(work, "moved"));
	await mkdir(join(work, "moved"));
	await writeFile(join(work, "moved", "leaf"), `${original}leaf addition\n`);
	await rename(join(work, "old", "sibling"), join(work, "moved", "sibling"));
	await g("add", "-A");
	await g("commit", "-m", "reshape");
	const s = await scope(work, undefined, undefined, base);
	const files = await changedFiles(s);
	const deleted = files.find((f) => f.path === "config");
	const moved = files.find((f) => f.path === "moved/leaf");
	assert.equal(deleted?.status, "D");
	assert.ok(deleted && moved?.from === "moved");
	assert.equal(
		files.find((f) => f.path === "moved/sibling")?.from,
		"old/sibling",
	);
	const previous = process.env.GIT_LITERAL_PATHSPECS;
	process.env.GIT_LITERAL_PATHSPECS = "1";
	try {
		const deletion = await fileDiff(s, deleted);
		assert.match(deletion, /^-old config$/m);
		assert.doesNotMatch(deletion, /default\.toml|new child/);
		assert.equal(
			await committedBlobId(s, "moved/leaf"),
			await g("rev-parse", "HEAD:moved/leaf"),
		);
		assert.equal(await committedBlobId(s, "moved/unknown"), undefined);
	} finally {
		if (previous === undefined) delete process.env.GIT_LITERAL_PATHSPECS;
		else process.env.GIT_LITERAL_PATHSPECS = previous;
	}
	const renamePatch = await fileDiff(s, moved);
	assert.match(renamePatch, /rename from moved\nrename to moved\/leaf/);
	assert.match(renamePatch, /^\+leaf addition$/m);
	assert.doesNotMatch(renamePatch, /sibling/);
});

await test("file patches retain gitlinks and exclude descendants with literal glob characters", async (t) => {
	const dir = await mkdtemp(join(tmpdir(), "pi gitlink patch "));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const work = join(dir, "work");
	const linked = join(dir, "linked");
	await git(dir, ["init", "-b", "main", work]);
	const g = (...args: string[]) => git(work, args);
	await g("config", "user.name", "Fixture");
	await g("config", "user.email", "fixture@example.invalid");
	const oidLength = (await g("hash-object", ".git/HEAD")).length;
	const before = "1".repeat(oidLength);
	const after = "2".repeat(oidLength);
	const changed = "modules/skill [v1]";
	const removed = "modules/legacy [v1]";
	await g(
		"update-index",
		"--add",
		"--cacheinfo",
		`160000,${before},${changed}`,
	);
	await g(
		"update-index",
		"--add",
		"--cacheinfo",
		`160000,${before},${removed}`,
	);
	await g("commit", "-m", "base gitlinks");
	const base = await g("rev-parse", "HEAD");
	await g("update-index", "--cacheinfo", `160000,${after},${changed}`);
	await g("update-index", "--force-remove", "--", removed);
	await mkdir(join(work, removed), { recursive: true });
	await writeFile(join(work, removed, "child.txt"), "replacement child\n");
	await g("add", "--", `${removed}/child.txt`);
	await g("commit", "-m", "update and replace gitlinks");
	await g("worktree", "add", "-b", "review-linked", linked, "HEAD");

	const s = await scope(linked, undefined, undefined, base);
	const files = await changedFiles(s);
	const modified = files.find((f) => f.path === changed);
	const deleted = files.find((f) => f.path === removed);
	assert.ok(modified && deleted);
	assert.equal(modified.status, "M");
	assert.equal(deleted.status, "D");
	const updatedPatch = await fileDiff(s, modified);
	assert.ok(updatedPatch.includes(`-Subproject commit ${before}`));
	assert.ok(updatedPatch.includes(`+Subproject commit ${after}`));
	const deletedPatch = await fileDiff(s, deleted);
	assert.ok(deletedPatch.includes(`-Subproject commit ${before}`));
	assert.doesNotMatch(deletedPatch, /child\.txt|replacement child/);
});

await test("quoted change selectors distinguish non-UTF-8 Git names from replacement characters", async (t) => {
	const work = await mkdtemp(join(tmpdir(), "pi raw git path "));
	t.after(() => rm(work, { recursive: true, force: true }));
	const g = (...args: string[]) => git(work, args);
	await g("init", "-b", "main");
	await g("config", "user.name", "Fixture");
	await g("config", "user.email", "fixture@example.invalid");
	await g("config", "core.quotePath", "false");
	await g("commit", "--allow-empty", "-m", "base");
	const base = await g("rev-parse", "HEAD");
	// Object-only fixture: Windows cannot check out every path representable in a Git tree.
	const child = spawn("git", ["fast-import", "--quiet"], {
		cwd: work,
		stdio: ["pipe", "ignore", "inherit"],
	});
	const closed = once(child, "close");
	child.stdin.end(
		`commit refs/heads/main\ncommitter Fixture <fixture@example.invalid> 0 +0000\ndata 4\ntip\nfrom ${base}\nM 100644 inline "raw-\\377.txt"\ndata 4\nraw\nM 100644 inline "raw-\\357\\277\\275.txt"\ndata 6\nutf-8\n\n`,
	);
	assert.deepEqual(await closed, [0, null]);
	const s = await scope(work, undefined, undefined, base);
	const files = await changedFiles(s);
	const raw = files.find((f) => f.path === './"raw-\\377.txt"');
	const unicode = files.find((f) => f.path === "raw-�.txt");
	assert.ok(raw && unicode);
	const rawPatch = await fileDiff(s, raw);
	assert.match(rawPatch, /^\+raw$/m);
	assert.doesNotMatch(rawPatch, /\+utf-8/);
	const unicodePatch = await fileDiff(s, unicode);
	assert.match(unicodePatch, /^\+utf-8$/m);
	assert.doesNotMatch(unicodePatch, /\+raw/);
});

await test("shell interpretation is restricted to a standalone supported refspec", () => {
	for (const cmd of [
		"git push -f",
		"git push --tags",
		"git push origin :delete",
		"git push origin HEAD:x && echo ok",
		"cd elsewhere; git push",
		"git -C x -C y push",
		"git -c x push",
		"git -C '' push",
		"git -C repo* push",
		'git -C "repo B" push && echo done',
		"git push origin HEAD:x HEAD:y",
		"git push origin '$branch'",
	])
		assert.equal(intercept(cmd), "unsupported", cmd);
	for (const shell of ["bash", "powershell"] as const) {
		assert.deepEqual(intercept('git -C "../repo B" push', shell), {
			directory: "../repo B",
			remote: undefined,
			src: undefined,
			dst: undefined,
			upstream: false,
		});
		assert.deepEqual(
			intercept('git -C "/tmp/repo B" push origin HEAD:topic', shell),
			{
				directory: "/tmp/repo B",
				remote: "origin",
				src: "HEAD",
				dst: "topic",
				upstream: false,
			},
		);
		assert.equal(intercept('git -C "$repo" push', shell), "unsupported");
	}
	assert.deepEqual(
		intercept(String.raw`git -C "C:\repo B" push`, "powershell"),
		{
			directory: String.raw`C:\repo B`,
			remote: undefined,
			src: undefined,
			dst: undefined,
			upstream: false,
		},
	);
	assert.deepEqual(intercept('git -C "../Alice’s repo" push', "powershell"), {
		directory: "../Alice’s repo",
		remote: undefined,
		src: undefined,
		dst: undefined,
		upstream: false,
	});
	assert.equal(
		intercept('git -C "../repo ”B”" push', "powershell"),
		"unsupported",
	);
	assert.equal(intercept("git status"), undefined);
	assert.deepEqual(intercept(' git.exe   push -u "origin" HEAD:topic '), {
		remote: "origin",
		src: "HEAD",
		dst: "topic",
		upstream: true,
	});
});

await test("standalone porcelain pushes have the same review scope as plain pushes", () => {
	for (const shell of ["bash", "powershell"] as const) {
		const plain = intercept("git push -u origin HEAD:refs/heads/topic", shell);
		for (const command of [
			"git push --porcelain -u origin HEAD:refs/heads/topic",
			"git push -u origin '--porcelain' HEAD:refs/heads/topic",
			'git push -u origin HEAD:refs/heads/topic "--porcelain"',
		])
			assert.deepEqual(intercept(command, shell), plain, command);
		assert.deepEqual(
			intercept("git push --porcelain", shell),
			intercept("git push", shell),
		);
		for (const command of [
			"git push --porcelain --dry-run origin HEAD:topic",
			"git push --porcelain --tags origin",
			"git push --porcelain origin HEAD:topic HEAD:other",
			"git push --porcelain origin HEAD:topic && echo done",
		])
			assert.equal(intercept(command, shell), "unsupported", command);
		assert.equal(
			blockedPushKind(
				"git push --porcelain origin HEAD:topic && echo done",
				shell,
			),
			"compound",
		);
	}
});

await test("direct compound pushes are distinguished from literal text and standalone pushes", () => {
	for (const command of [
		"set -e\ngit fetch origin\ngit add .\ngit commit -m 'change'\ngit push origin main",
		'git status && "git.exe" "push" origin main',
		"git push origin main; echo done",
		"cd repo && git push",
		'git -C "repo B" push && echo done',
		String.raw`git -C repo\ B push && echo done`,
		"git add .; (git push origin main)",
		"git status && \\\ngit push origin main",
		"git status && { git push origin main; }",
		"echo $((1 << (2 + 1)))\ngit push origin main",
		"node <<'JS'; git push origin main\nexample\nJS",
		"node <<-'JS'\n\tdata\n\tJS\ngit push origin main",
	])
		assert.equal(blockedPushKind(command, "bash"), "compound", command);
	for (const command of [
		"git push origin main",
		'git -C "repo B;echo" push',
		"git push --dry-run origin main",
		"git push --dry-run origin main 2>&1",
		"git push --dry-run origin main;",
		"git push --dry-run origin main\n# only a comment",
		"git switch push; git status",
		"args=(git push origin main); declare -p args",
		"args=(git push origin main",
		"printf '%s\\n' 'sample; git push origin main'",
		"git status # ; git push origin main\ngit diff",
		"node <<'JS'\nexample\ngit push origin main\nJS\ngit status",
		"printf text <<'END.TEXT'\ngit push origin main\nEND.TEXT",
		'printf text <<"END TEXT"\ngit push origin main\nEND TEXT',
	])
		assert.equal(blockedPushKind(command, "bash"), undefined, command);
	for (const command of [
		"git status\r\n& 'git.exe' push origin main",
		"git status && `\r\ngit push origin main",
		"if ($?) { git push origin main }",
		"cd repo && git push",
		'git -C "repo B" push && echo done',
		"git status; & 'git.exe' -C 'repo B' push",
		`git -C '${"''".repeat(128)}repo' status; git push`,
	])
		assert.equal(blockedPushKind(command, "powershell"), "compound", command);
	for (const command of [
		"& 'git.exe' push --dry-run origin main",
		"git -C 'repo B;echo' push",
		"git push --dry-run origin main 2>&1;",
		"Write-Output @'\ngit push origin main\n'@",
		"git status\n<#\ngit push origin main\n#>\ngit diff",
	])
		assert.equal(blockedPushKind(command, "powershell"), undefined, command);
});

await test("direct pushes with Git config overrides require a plain retry", () => {
	for (const shell of ["bash", "powershell"] as const) {
		for (const command of [
			"git -c safe.directory=C:/repo push -u origin topic",
			'git -c "safe.directory=C:/repo B" -C "C:/repo B" push',
			'git -C "repo B" "-c" "core.foo=a; b" -c core.bar=b "push"',
			"git --config-env core.foo=VALUE push",
			'git "--config-env=core.foo=VALUE" push',
			"git --config-env=core.foo=VALUE push",
			"git --no-pager -c core.foo=bar push",
			"git --git-dir=checkout/.git --no-lazy-fetch --config-env=core.foo=VALUE push",
			"git -c core.foo=bar --work-tree checkout push",
			"git status; git -C repo -c safe.directory=C:/repo push && echo done",
		]) {
			assert.equal(intercept(command, shell), "unsupported", command);
			assert.equal(blockedPushKind(command, shell), "config-override", command);
		}
		for (const command of [
			"git -c core.foo=bar status",
			"git --no-pager -c core.foo=bar --git-dir push status",
			"git --version -c core.foo=bar push",
			"git -c push status",
			"git -c core.foo=push status; git diff",
			"git --config-env core.foo=PUSH status; git diff",
			"echo 'git -c core.foo=bar push'",
			"git status # ; git -c core.foo=bar push",
		])
			assert.equal(blockedPushKind(command, shell), undefined, command);
	}
	assert.equal(
		blockedPushKind("git -c safe.directory=/tmp/repo\\ B push", "bash"),
		"config-override",
	);
	assert.equal(
		blockedPushKind("git -c core.foo=bar status; git push", "bash"),
		"compound",
	);
	assert.equal(
		blockedPushKind(
			'VALUE="fixture push" git --config-env=core.foo=VALUE push',
			"bash",
		),
		"config-override",
	);
	assert.equal(
		blockedPushKind("VALUE=git echo --config-env=core.foo=VALUE push", "bash"),
		undefined,
	);
	assert.equal(
		blockedPushKind("git -c “safe.directory=C:/repo B” push", "powershell"),
		"config-override",
	);
	assert.equal(
		blockedPushKind(
			"& 'git.exe' -c 'core.foo=it''s a test' push",
			"powershell",
		),
		"config-override",
	);
});

await test("GitHub CLI create-and-push is recognized at shell command boundaries", () => {
	for (const shell of ["bash", "powershell"] as const) {
		for (const command of [
			"gh repo create owner/example --public --source . --push",
			'git add . && git commit -m "Initial commit" && gh repo create owner/example --public --description "Test & docs" --source . --remote origin --push',
			'gh.exe repo new --push="true" --source=. 2>&1',
			"gh repo create --push=false '--push'",
		])
			assert.equal(hasGhRepoCreatePush(command, shell), true, command);
		for (const command of [
			"gh repo create owner/example --public --source .",
			"gh repo create --source . --push --push=false",
			'gh repo create --description="sample --push text" --source .',
			'gh repo create --description "--push" --source .',
			"gh repo create --source . # --push",
			"gh repo create --source . -- --push",
			"gh repo create --source . > --push",
			"gh repo view --push",
			"echo 'use gh repo create --push'",
			"git commit -m 'gh repo create --push' && git status",
		])
			assert.equal(hasGhRepoCreatePush(command, shell), false, command);
	}
	assert.equal(
		hasGhRepoCreatePush("node <<'JS'\ngh repo create --push\nJS", "bash"),
		false,
	);
	for (const command of [
		"gh repo create --source . \\\n  --push",
		"gh repo create --source . --pu\\\nsh",
		"gh repo create --source . 2>publish.log --push",
		"gh repo create --source . >|publish.log --push",
		"gh repo create --source . --push&>publish.log",
		"GH_PROMPT_DISABLED=1 GH_CONTEXT='test value' gh repo create --source . --push",
	])
		assert.equal(hasGhRepoCreatePush(command, "bash"), true, command);
	assert.equal(
		hasGhRepoCreatePush(
			"ARGS='gh repo create --push' printf 'example'",
			"bash",
		),
		false,
	);
	for (const command of [
		"git status; & 'gh.exe' repo create `\r\n --push",
		String.raw`& 'C:\Program Files\GitHub CLI\gh.exe' repo create --source . --push`,
		"gh repo create “--push”",
		"gh repo create ‘--push’",
	])
		assert.equal(hasGhRepoCreatePush(command, "powershell"), true, command);
	for (const command of [
		"Write-Output @'\ngh repo create --push\n'@",
		"gh repo create --description “document the --push option”",
		"Write-Output ‘example; gh repo create --push; example’",
	])
		assert.equal(hasGhRepoCreatePush(command, "powershell"), false, command);
});
