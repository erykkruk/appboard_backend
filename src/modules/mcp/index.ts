import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import Elysia from "elysia";
import { createClient } from "@/mcp/client";
import { buildMcpServer } from "@/mcp/server";
import { ApiKeysService } from "@/modules/auth/api-keys.service";
import { panelUrl } from "@/utils/panel-url";

/** The API of this process. Passed in, because the API mounts this module. */
export type ApiHandler = (request: Request) => Promise<Response>;

/** Never resolved: the requests stay in this process. */
const API_ORIGIN = "http://appboard.internal";

/** A tool call is short; the largest one carries a screenshot to check. */
const MAX_BODY_BYTES = 10 * 1024 * 1024;

const AGENTS_PAGE = "/settings/agents";

function refuse(
	status: number,
	code: string,
	info: string,
	headers?: Record<string, string>,
): Response {
	return Response.json(
		{ code, data: { info, url: panelUrl(AGENTS_PAGE) } },
		{ headers, status },
	);
}

/** The key of a valid `Authorization: Bearer` header, or null. */
async function validKey(request: Request): Promise<string | null> {
	const [, key] =
		request.headers.get("authorization")?.match(/^Bearer +(\S+)$/i) ?? [];
	return key && (await ApiKeysService.resolveToken(key)) ? key : null;
}

/**
 * The hosted MCP server: Streamable HTTP without sessions, so every request
 * brings its key and gets its own server. The tools call the API of this very
 * process with that key and nothing else of the request, which leaves every
 * decision about access to the guards of the API.
 */
export function mcpController(api: ApiHandler) {
	return new Elysia({ name: "mcp" })
		.post(
			"/mcp",
			async ({ request }) => {
				const apiKey = await validKey(request);
				if (!apiKey) {
					return refuse(
						401,
						"UNAUTHORIZED",
						"A valid AppBoard API key is needed in the header Authorization: Bearer ab_... The user creates one on the page behind the link.",
						{ "WWW-Authenticate": "Bearer" },
					);
				}
				if (Number(request.headers.get("content-length")) > MAX_BODY_BYTES) {
					return refuse(413, "PAYLOAD_TOO_LARGE", "The request is too large.");
				}

				const server = buildMcpServer({
					client: createClient(
						{ apiKey, apiUrl: API_ORIGIN },
						{
							fetcher: Object.assign(
								(input: RequestInfo | URL, init?: RequestInit) =>
									api(new Request(input, init)),
								{ preconnect: fetch.preconnect },
							),
							parseDate: false,
						},
					),
					panelUrl: panelUrl(),
				});
				const transport = new WebStandardStreamableHTTPServerTransport({
					sessionIdGenerator: undefined,
				});
				await server.connect(transport);
				return transport.handleRequest(request);
			},
			{ detail: { hide: true }, parse: "none" },
		)
		.all(
			"/mcp",
			() =>
				new Response(
					`This address is for AI agents, not for a browser. Connect yours here: ${panelUrl(AGENTS_PAGE)}\n`,
					{
						headers: {
							Allow: "POST",
							"Content-Type": "text/plain; charset=utf-8",
						},
						status: 405,
					},
				),
			{ detail: { hide: true } },
		);
}
