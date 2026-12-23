import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { DEFAULT_PANEL_URL } from "@/config/const";
import { createClient, loadClientConfig } from "./client";
import { buildMcpServer, SERVER_NAME, SERVER_VERSION } from "./server";
import { tools } from "./tools";

async function main(): Promise<void> {
	const panelUrl = process.env.APPBOARD_PANEL_URL?.trim() || DEFAULT_PANEL_URL;
	const server = buildMcpServer({
		client: createClient(loadClientConfig(), { parseDate: false }),
		panelUrl: panelUrl.replace(/\/+$/, ""),
	});
	const transport = new StdioServerTransport();
	await server.connect(transport);
	// Never log to stdout: it is the MCP transport. Diagnostics go to stderr.
	process.stderr.write(
		`${SERVER_NAME} v${SERVER_VERSION} ready (${tools.length} tools)\n`,
	);
}

main().catch((error) => {
	const message = error instanceof Error ? error.message : String(error);
	process.stderr.write(`Failed to start ${SERVER_NAME}: ${message}\n`);
	process.exit(1);
});
