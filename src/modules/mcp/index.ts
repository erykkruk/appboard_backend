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

/** The message in the body, or the refusal when it is not a single one. */
async function readMessage(
	request: Request,
): Promise<{ message: unknown } | { refusal: Response }> {
	const tooLarge = () => ({
		// The rest of the body is not read, so the connection cannot be used again.
		refusal: refuse(413, "PAYLOAD_TOO_LARGE", "The request is too large.", {
			connection: "close",
		}),
	});
	// The panel's proxy passes on 10 MB at most, so a larger body never ends here
	// and counting alone would wait for the rest.
	if (Number(request.headers.get("content-length")) > MAX_BODY_BYTES) {
		return tooLarge();
	}
	const chunks: Uint8Array[] = [];
	const reader = request.body?.getReader();
	let message: unknown;
	try {
		// Counted while reading: a chunked body comes without a length.
		let size = 0;
		for (
			let part = await reader?.read();
			part?.value;
			part = await reader?.read()
		) {
			size += part.value.byteLength;
			if (size > MAX_BODY_BYTES) {
				await reader?.cancel();
				return tooLarge();
			}
			chunks.push(part.value);
		}
		message = JSON.parse(Buffer.concat(chunks).toString("utf8"));
	} catch {
		// Not JSON, or the client went away while sending.
		return {
			refusal: refuse(400, "BAD_REQUEST", "The request body is not JSON."),
		};
	}
	// MCP has no batches since 2025-06-18, and the transport would answer all
	// messages of one at the same time.
	if (Array.isArray(message)) {
		return {
			refusal: refuse(400, "BAD_REQUEST", "Send one message per request."),
		};
	}
	return { message };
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
				const body = await readMessage(request);
				if ("refusal" in body) return body.refusal;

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
				return transport.handleRequest(request, { parsedBody: body.message });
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
