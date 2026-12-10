import assert from "node:assert/strict";
import test from "node:test";
import { ReviewEvidence } from "../src/reviewer-evidence.ts";

await test("patch pages share a bounded cache and deduplicate in-flight reads", async () => {
	const evidence = new ReviewEvidence();
	let reads = 0;
	const read = async () => {
		reads++;
		return "complete patch";
	};
	assert.deepEqual(
		await Promise.all([
			evidence.patch("file:large", read),
			evidence.patch("file:large", read),
		]),
		["complete patch", "complete patch"],
	);
	assert.equal(await evidence.patch("file:large", read), "complete patch");
	assert.equal(reads, 1);
	for (let i = 0; i < 16; i++) await evidence.patch(`other:${i}`, read);
	await evidence.patch("file:large", read);
	assert.equal(reads, 18, "inactive cached patches are evicted");
});

await test("a successful retry clears only the matching acquisition failure", async () => {
	const evidence = new ReviewEvidence();
	const failed = () => Promise.reject(new Error("Missing blob"));
	await assert.rejects(evidence.patch("file:a", failed), /Missing blob/);
	await assert.rejects(evidence.patch("file:b", failed), /Missing blob/);
	await evidence.patch("file:a", () => Promise.resolve("patch a"));
	assert.throws(
		() => evidence.assertAvailable(),
		/could not obtain requested Git evidence/,
	);
	await evidence.patch("file:b", () => Promise.resolve("patch b"));
	assert.doesNotThrow(() => evidence.assertAvailable());
});
