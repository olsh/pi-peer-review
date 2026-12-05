// Minimal read-only stdio MCP server for the SDK integration test; never installed as a Pi resource.
import readline from "node:readline";
for await (const line of readline.createInterface({ input: process.stdin })) {
	const { id, method, params } = JSON.parse(line);
	if (id === undefined) continue;
	const result =
		method === "initialize"
			? {
					protocolVersion: "2025-11-25",
					capabilities: { tools: {} },
					serverInfo: { name: "fixture", version: "1" },
				}
			: method === "tools/list"
				? {
						tools: [
							{
								name: "lookup",
								description: "Look up fixture requirement",
								inputSchema: { type: "object", properties: {} },
								annotations: { readOnlyHint: true },
							},
							{
								name: "update",
								description:
									"Unannotated fixture tool that should not be shared",
								inputSchema: { type: "object", properties: {} },
							},
						],
					}
				: method === "tools/call" && params.name === "lookup"
					? { content: [{ type: "text", text: "REQUIREMENT_42" }] }
					: {};
	process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\n");
}
