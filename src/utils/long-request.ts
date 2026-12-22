import type { Server } from "bun";

/** Elysia's default for Bun: a silent connection is closed after this. */
const IDLE_TIMEOUT_SECONDS = 30;

/**
 * Keep the connection open while `work` runs. Pushing 40 languages takes longer
 * than the idle timeout, and a client that was cut off cannot know that its
 * publish went through. The timeout is put back afterwards, or the kept-alive
 * connection would never be closed. `server` is null when the app is called
 * without a socket (tests, MCP).
 */
export async function keepConnection<T>(
	{ request, server }: { request: Request; server: Server<unknown> | null },
	work: () => Promise<T>,
): Promise<T> {
	server?.timeout(request, 0);
	try {
		return await work();
	} finally {
		server?.timeout(request, IDLE_TIMEOUT_SECONDS);
	}
}
