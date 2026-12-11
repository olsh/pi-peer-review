export const priorities = ["P0", "P1", "P2", "P3"] as const;
export type Priority = (typeof priorities)[number];
export function check(condition: unknown, message: string): asserts condition {
	if (!condition) throw new Error(message);
}
export function obj(value: unknown): Record<string, unknown> {
	check(
		value && typeof value === "object" && !Array.isArray(value),
		"Expected JSON object",
	);
	return value as Record<string, unknown>;
}
export function string(v: unknown): string {
	check(typeof v === "string" && v.trim(), "Expected nonempty string");
	return v;
}
export function integer(v: unknown, min: number, max: number): number {
	check(
		typeof v === "number" && Number.isInteger(v) && v >= min && v <= max,
		`Expected integer ${min}..${max}`,
	);
	return v;
}
function score(v: unknown) {
	check(typeof v === "number" && v >= 0 && v <= 1, "Invalid confidence");
	return v;
}
export interface Finding {
	id: string;
	priority: Priority;
	title: string;
	body: string;
	confidence: number;
	file: string;
	start: number;
	end: number;
	state: "open" | "confirmed" | "withdrawn" | "disputed";
}
function codexFinding(value: unknown, id: string): Finding {
	const f = obj(value),
		loc = obj(f.code_location),
		range = obj(loc.line_range),
		start = integer(range.start, 1, 1e9),
		p = priorities[integer(f.priority, 0, 3)];
	const title = string(f.title);
	check(title.startsWith(`[${p}]`), "Inconsistent priority in title");
	return {
		id,
		priority: p,
		title,
		body: string(f.body),
		confidence: score(f.confidence_score),
		file: string(loc.absolute_file_path),
		start,
		end: integer(range.end, start, 1e9),
		state: "open",
	};
}
export function findings(value: unknown, round: number) {
	const v = obj(value);
	check(Array.isArray(v.findings), "Missing findings");
	string(v.overall_explanation);
	score(v.overall_confidence_score);
	check(
		v.overall_correctness === "patch is correct" ||
			v.overall_correctness === "patch is incorrect",
		"Missing verdict",
	);
	check(
		v.findings.length || v.overall_correctness === "patch is correct",
		"Incorrect verdict without findings",
	);
	return v.findings.map((f, i) => codexFinding(f, `R${round}F${i + 1}`));
}
const simplificationLimit = 3;
export const simplificationFormat = `Optional simplifications are not findings. Keep the Codex verdict intact inside "verdict". Return {"verdict":<Codex verdict>,"simplifications":[{"title":"...","body":"...","file":"...","line":1}]}. Give up to ${simplificationLimit} concrete, behavior-preserving simplifications tied to the reviewed changes; include the trade-off briefly. This is not a second review pass. Use an empty array if none. Do not put defects here or include raw tool output or secrets.`;

export function initialReview(
	value: unknown,
	round: number,
	includeSimplifications = true,
) {
	const root = obj(value);
	// Also accept the original, unwrapped Codex verdict with no suggestions.
	const verdict = "verdict" in root ? obj(root.verdict) : root;
	const suggestions =
		includeSimplifications &&
		"verdict" in root &&
		Array.isArray(root.simplifications)
			? (root.simplifications as unknown[]).slice(0, simplificationLimit)
			: [];
	const short = (value: unknown, max: number) => {
		if (typeof value !== "string" || /[\p{C}\p{Zl}\p{Zp}]/u.test(value)) return;
		const text = value.trim();
		return text && text.length <= max ? text : undefined;
	};
	const simplifications = suggestions.flatMap((value, index) => {
		// Optional suggestions must not invalidate the independent verdict.
		if (!value || typeof value !== "object" || Array.isArray(value)) return [];
		const row = obj(value);
		const title = short(row.title, 120);
		const body = short(row.body, 500);
		const file = short(row.file, 1024);
		const line = row.line;
		if (
			!title ||
			!body ||
			!file ||
			typeof line !== "number" ||
			!Number.isInteger(line) ||
			line < 1 ||
			line > 1e9
		)
			return [];
		return [{ id: `R${round}S${index + 1}`, title, body, file, line }];
	});
	return {
		items: findings(verdict, round),
		explanation: string(verdict.overall_explanation),
		simplifications,
	};
}

export type Author = {
	id: string;
	decision: "accept" | "challenge" | "needs_evidence";
	evidence: { checked: string; establishes: string; question: string | null };
};
export type Reviewer = {
	id: string;
	decision: "confirm" | "withdraw" | "revise";
	evidence: string;
	revision?: Finding;
};
export type MessageType =
	| "REVIEW_REQUEST"
	| "REVIEW_FINDINGS"
	| "AUTHOR_RESPONSE"
	| "REVIEWER_RESPONSE"
	| "REVIEW_COMPLETED"
	| "REVIEW_FAILED";
export const message = (
	type: MessageType,
	round: number,
	payload: unknown,
) => ({ version: 1, type, round, payload });
function replyPayload(value: unknown, type: MessageType, round: number) {
	const v = obj(value);
	check(
		v.version === 1 && v.type === type && v.round === round,
		`Expected v1 ${type} round ${round}`,
	);
	return obj(v.payload);
}
function rows(
	value: unknown,
	type: MessageType,
	round: number,
	expected: readonly string[],
) {
	const p = replyPayload(value, type, round);
	check(Array.isArray(p.items), "Missing payload.items");
	const ids = new Set(expected);
	const items = p.items.map((item) => {
		const r = obj(item);
		const id = string(r.id);
		check(ids.delete(id), "Unknown or duplicate ID");
		return { row: r, id };
	});
	check(ids.size === 0, "Missing IDs");
	return items;
}
export function author(value: unknown, r: number, open: Finding[]): Author[] {
	return rows(
		value,
		"AUTHOR_RESPONSE",
		r,
		open.map(({ id }) => id),
	).map(({ row, id }) => {
		const decision = row.decision;
		check(
			decision === "accept" ||
				decision === "challenge" ||
				decision === "needs_evidence",
			"Invalid author decision",
		);
		const evidence = obj(row.evidence);
		const question =
			evidence.question === null ? null : string(evidence.question);
		check(
			decision !== "accept" || question === null,
			"accept cannot have an open evidence question",
		);
		check(
			decision !== "needs_evidence" || question !== null,
			"needs_evidence requires a specific question",
		);
		return {
			id,
			decision,
			evidence: {
				checked: string(evidence.checked),
				establishes: string(evidence.establishes),
				question,
			},
		};
	});
}
export function replies(
	value: unknown,
	r: number,
	open: Finding[],
): Reviewer[] {
	return rows(
		value,
		"REVIEWER_RESPONSE",
		r,
		open.map(({ id }) => id),
	).map(({ row, id }) => {
		const decision = row.decision;
		check(
			decision === "confirm" ||
				decision === "withdraw" ||
				decision === "revise",
			"Invalid reviewer decision",
		);
		return {
			id,
			decision,
			evidence: string(row.evidence),
			revision:
				decision === "revise" ? codexFinding(row.revision, id) : undefined,
		};
	});
}
export function resolve(
	open: Finding[],
	args: Author[],
	responses: Reviewer[],
	last: boolean,
) {
	for (const f of open) {
		const a = args.find((x) => x.id === f.id),
			b = responses.find((x) => x.id === f.id);
		check(a && b, "Incomplete exchange");
		if (b.decision === "withdraw") f.state = "withdrawn";
		else if (b.decision === "confirm" && a.decision === "accept") {
			f.state = "confirmed";
		} else {
			if (b.revision) Object.assign(f, b.revision);
			if (last) f.state = "disputed";
		}
	}
}
