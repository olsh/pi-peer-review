import { appendFile, stat } from "node:fs/promises";
import readline from "node:readline";
import { setTimeout } from "node:timers/promises";

const [log, gate] = process.argv.slice(2);
const lookup = (name) => ({
	name,
	description: `Read ${name} requirements from the fixture`,
	inputSchema: {
		type: "object",
		properties: { query: { type: "string" } },
		required: ["query"],
	},
	annotations: { readOnlyHint: true },
});
for await (const line of readline.createInterface({ input: process.stdin })) {
	const { id, method, params } = JSON.parse(line);
	if (id === undefined) continue;
	let result = {};
	if (method === "initialize") {
		result = {
			protocolVersion: "2025-11-25",
			capabilities: { tools: {} },
			serverInfo: { name: "plan-requirements", version: "1" },
		};
	} else if (method === "tools/list") {
		result = {
			tools: [lookup("lookup"), lookup("hold"), lookup("unapproved")],
		};
	} else if (method === "tools/call") {
		await appendFile(
			log,
			`${JSON.stringify({ name: params.name, arguments: params.arguments })}\n`,
		);
		if (params.name === "hold") {
			for (let i = 0; i < 400; i++) {
				if (await stat(gate).catch(() => undefined)) break;
				await setTimeout(10);
			}
		}
		result = {
			content: [
				{
					type: "text",
					text:
						params.arguments.query === "CLIP_ME"
							? `MCP_EVIDENCE:${"x".repeat(2200)}:OMITTED_CONSTRAINT`
							: `MCP_EVIDENCE:${params.arguments.query}`,
				},
			],
		};
	}
	process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\n");
}
