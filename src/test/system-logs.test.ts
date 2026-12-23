import {
	afterAll,
	afterEach,
	beforeAll,
	describe,
	expect,
	it,
	spyOn,
} from "bun:test";
import { eq, like } from "drizzle-orm";
import { Elysia, t } from "elysia";
import config from "@/config";
import { auth } from "@/config/auth";
import { systemController } from "@/modules/system";
import { ErrorLogService } from "@/modules/system/error-log.service";
import { db } from "@/utils/db";
import { errorLogs } from "@/utils/db/schema";
import { buildError } from "@/utils/errors";
import { errorHandler } from "@/utils/errors/errorHandler";
import {
	authGuard,
	authRequest,
	authRequestB,
	getTestUserIdB,
	getTestWorkspaceId,
	getTestWorkspaceIdB,
} from "./setup";

const PREFIX = "/api/log-test";
const url = (path: string) => `http://localhost${PREFIX}${path}`;
const json = (body: unknown): RequestInit => ({
	body: JSON.stringify(body),
	headers: { "Content-Type": "application/json" },
	method: "POST",
});

describe("System logs", () => {
	/** What Elysia itself put into the last error, before our handler ran. */
	let originalMessage = "";

	const app = new Elysia()
		.onError(({ error }) => {
			originalMessage = (error as Error).message;
		})
		.use(errorHandler)
		.use(authGuard)
		.group("/api", (a) =>
			a.use(systemController).group("/log-test", (b) =>
				b
					.get("/typed/:id", () =>
						buildError("badRequest", { info: "Typed error" }),
					)
					.get("/unexpected/:id", () => {
						throw new Error("Unexpected error");
					})
					.get("/object/:id", () => {
						throw { token: "sample-f", user: { name: "sample-g" } };
					})
					.get("/number/:id", ({ params }) => params, {
						params: t.Object({ id: t.Numeric() }),
					})
					.get("/query/:id", ({ query }) => query, {
						query: t.Object({ limit: t.String({ maxLength: 3 }) }),
					})
					.post("/body/:id", ({ body }) => body, {
						body: t.Object({
							items: t.Array(t.Object({ title: t.String() })),
							secret: t.Optional(t.String()),
						}),
					})
					.post("/record/:id", ({ body }) => body, {
						body: t.Record(t.String(), t.String()),
					}),
			),
		);

	const originalMode = config.DEPLOYMENT_MODE;
	const removeRows = () =>
		db.delete(errorLogs).where(like(errorLogs.path, `${PREFIX}/%`));

	beforeAll(removeRows);
	afterEach(() => {
		config.DEPLOYMENT_MODE = originalMode;
	});
	afterAll(async () => {
		await removeRows();
	});

	/** The insert is fire-and-forget, so wait until the row is there. */
	async function storedRow(path: string) {
		for (let i = 0; i < 100; i++) {
			const [row] = await db
				.select()
				.from(errorLogs)
				.where(eq(errorLogs.path, `${PREFIX}${path}`));
			if (row) return row;
			await Bun.sleep(20);
		}
		throw new Error(`No log row for ${path}`);
	}

	describe("workspace and user of a row", () => {
		it("are stored for a typed error", async () => {
			const res = await app.handle(authRequest(url("/typed/owner")));
			expect(res.status).toBe(400);
			expect(await res.json()).toEqual({
				code: "BAD_REQUEST",
				data: { info: "Typed error" },
			});
			expect(await storedRow("/typed/owner")).toMatchObject({
				code: "BAD_REQUEST",
				message: "Typed error",
				userId: "test-user-001",
				workspaceId: getTestWorkspaceId(),
			});
		});

		it("are stored for a validation error", async () => {
			const res = await app.handle(
				authRequestB(url("/body/owner"), json({ items: 1 })),
			);
			expect(res.status).toBe(422);
			expect(await storedRow("/body/owner")).toMatchObject({
				code: "VALIDATION",
				userId: getTestUserIdB(),
				workspaceId: getTestWorkspaceIdB(),
			});
		});

		it("are stored for an unexpected exception", async () => {
			const res = await app.handle(authRequest(url("/unexpected/owner")));
			expect(res.status).toBe(500);
			expect(await storedRow("/unexpected/owner")).toMatchObject({
				code: "SOMETHING_WENT_WRONG",
				message: "Unexpected error",
				userId: "test-user-001",
				workspaceId: getTestWorkspaceId(),
			});
		});

		it("are empty without a session and the answer is the usual 401", async () => {
			const res = await app.handle(new Request(url("/typed/no-session")));
			expect(res.status).toBe(401);
			expect(await res.json()).toEqual({
				code: "UNAUTHORIZED",
				data: { info: "Not authenticated" },
			});
			expect(await storedRow("/typed/no-session")).toMatchObject({
				code: "UNAUTHORIZED",
				userId: null,
				workspaceId: null,
			});
		});
	});

	it("leaves the request body to routes that read it themselves", async () => {
		const raw = new Elysia()
			.use(errorHandler)
			.all("/api/auth/*", ({ request }) => auth.handler(request))
			.post("/raw", ({ request }) => request.text());

		const text = await raw.handle(
			new Request("http://localhost/raw", json({ title: "sample-h" })),
		);
		expect(await text.text()).toBe('{"title":"sample-h"}');

		const signIn = await raw.handle(
			new Request(
				"http://localhost/api/auth/sign-in/email",
				json({ email: "nobody@example.test", password: "wrong-password" }),
			),
		);
		expect(signIn.status).toBe(401);
		expect(await signIn.json()).toMatchObject({
			code: "INVALID_EMAIL_OR_PASSWORD",
		});
	});

	it("answers normally when recording fails", async () => {
		const record = spyOn(ErrorLogService, "record").mockImplementation(() => {
			throw new Error("record failed");
		});
		try {
			const res = await app.handle(authRequest(url("/typed/record-fails")));
			expect(res.status).toBe(400);
			expect(await res.json()).toEqual({
				code: "BAD_REQUEST",
				data: { info: "Typed error" },
			});
			expect(record).toHaveBeenCalledTimes(1);
		} finally {
			record.mockRestore();
		}
	});

	it("stores a scrubbed path and a message of limited length", async () => {
		const key = `sk-${"0123456789abcdef".repeat(2)}`;
		await app.handle(authRequest(url(`/typed/${key}`)));
		expect((await storedRow("/typed/[REDACTED]")).message).toBe("Typed error");

		ErrorLogService.record({
			message: "long ".repeat(10_000),
			path: `${PREFIX}/long`,
		});
		expect((await storedRow("/long")).message).toHaveLength(2000);
	});

	it("stores an unknown thrown object without its values", async () => {
		const res = await app.handle(authRequest(url("/object/thrown")));
		expect(res.status).toBe(500);
		expect((await storedRow("/object/thrown")).message).toBe(
			"Unknown object with token, user",
		);
	});

	describe("validation errors", () => {
		it.each([
			{
				message: "Invalid body at /items/1/title: Expected string",
				path: "/body/nested",
				request: json({
					items: [{ title: "sample-a" }, { title: 7331 }],
					secret: "sample-b",
				}),
			},
			{
				message: "Invalid body: Expected object",
				path: "/body/root",
				request: json("sample-c"),
			},
			{
				message: "Invalid body at /*: Expected string",
				path: "/record/key",
				request: json({ "sample-key": 7331 }),
			},
			{
				message:
					"Invalid query at /limit: Expected string length less or equal to 3",
				path: "/query/length",
				request: undefined,
				search: "?limit=sample-d",
			},
			{
				message: "Invalid params at /id: Expected union value",
				path: "/number/sample-e",
				request: undefined,
			},
		])("$path is stored as part, field and expectation", async ({
			message,
			path,
			request,
			search = "",
		}) => {
			originalMessage = "";
			const res = await app.handle(authRequest(url(path + search), request));
			const row = await storedRow(path);

			expect(row.message).toBe(message);
			expect(row.context).toEqual({ elysiaCode: "VALIDATION" });

			// The client still gets the full message.
			expect(res.status).toBe(422);
			expect(originalMessage).toContain('"found"');
			expect(await res.text()).toBe(
				JSON.stringify({ code: "VALIDATION", data: { info: originalMessage } }),
			);
		});
	});

	describe("GET /api/system/logs", () => {
		const readPaths = async (request: Request) => {
			const res = await app.handle(request);
			expect(res.status).toBe(200);
			const { logs } = (await res.json()) as {
				logs: { path: string; workspaceId: string | null }[];
			};
			return {
				paths: logs.map((row) => row.path.replace(PREFIX, "")),
				workspaces: new Set(logs.map((row) => row.workspaceId)),
			};
		};
		const LOGS = "http://localhost/api/system/logs?limit=500";

		beforeAll(async () => {
			await app.handle(authRequest(url("/typed/list-a")));
			await app.handle(authRequestB(url("/typed/list-b")));
			await app.handle(new Request(url("/typed/list-none")));
			await storedRow("/typed/list-a");
			await storedRow("/typed/list-b");
			await storedRow("/typed/list-none");
		});

		it("hosted: returns the rows of the caller's workspace", async () => {
			config.DEPLOYMENT_MODE = "cloud";

			const a = await readPaths(authRequest(LOGS));
			expect(a.paths).toContain("/typed/list-a");
			expect([...a.workspaces]).toEqual([getTestWorkspaceId()]);

			const b = await readPaths(authRequestB(LOGS));
			expect(b.paths).toContain("/typed/list-b");
			expect([...b.workspaces]).toEqual([getTestWorkspaceIdB()]);
		});

		it("self-hosted: returns the rows of the whole server", async () => {
			config.DEPLOYMENT_MODE = "selfhosted";

			for (const request of [authRequest(LOGS), authRequestB(LOGS)]) {
				const { paths } = await readPaths(request);
				expect(paths).toContain("/typed/list-a");
				expect(paths).toContain("/typed/list-b");
				expect(paths).toContain("/typed/list-none");
			}
		});

		it.each(["cloud", "selfhosted"])("%s: needs a session", async (mode) => {
			config.DEPLOYMENT_MODE = mode;
			const res = await app.handle(new Request(LOGS));
			expect(res.status).toBe(401);
		});
	});
});
