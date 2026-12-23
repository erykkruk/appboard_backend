import { describe, expect, it } from "bun:test";
import { ArkErrors, type } from "arktype";
import { DrizzleQueryError } from "drizzle-orm";
import { scrubSecrets } from "@/modules/system/error-log.service";

describe("scrubSecrets", () => {
	it("redacts a PEM private key block", () => {
		const input =
			"connect failed -----BEGIN PRIVATE KEY-----\nMIGTAg1234\nabcd==\n-----END PRIVATE KEY----- rest";
		const out = scrubSecrets(input);
		expect(out).not.toContain("MIGTAg1234");
		expect(out).toContain("[REDACTED]");
		expect(out).toContain("connect failed");
		expect(out).toContain("rest");
	});

	it("redacts a bearer token", () => {
		const out = scrubSecrets("Authorization: Bearer abc123.DEF-456_ghi failed");
		expect(out).not.toContain("abc123.DEF-456_ghi");
		expect(out).toContain("[REDACTED]");
	});

	it("redacts sk-/pk- style API keys", () => {
		const out = scrubSecrets("key sk-or-v1-0123456789abcdef0123 used");
		expect(out).not.toContain("sk-or-v1-0123456789abcdef0123");
		expect(out).toContain("[REDACTED]");
	});

	it("redacts a service-account private_key field", () => {
		const out = scrubSecrets(
			'{"private_key":"-----BEGIN...secret...END-----"}',
		);
		expect(out).not.toContain("secret");
		expect(out).toContain("[REDACTED]");
	});

	it("redacts a JWT", () => {
		const jwt =
			"eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signature";
		const out = scrubSecrets(`token ${jwt} here`);
		expect(out).not.toContain(jwt);
		expect(out).toContain("[REDACTED]");
	});

	it("redacts a PEM block that was cut off", () => {
		const out = scrubSecrets(
			"upload failed -----BEGIN PRIVATE KEY-----\nMIGTAg1234\nab",
		);
		expect(out).toBe("upload failed [REDACTED]");
	});

	it("redacts the parameters of a failed query and keeps the query", () => {
		const { message } = new DrizzleQueryError("insert into t values ($1, $2)", [
			"first\nvalue",
			"second",
		]);
		expect(scrubSecrets(`Sync failed: ${message}`)).toBe(
			"Sync failed: Failed query: insert into t values ($1, $2)[REDACTED]",
		);
	});

	it("redacts the received value of an ArkType message", () => {
		const result = type({ id: "string>9", key: "string<5" })({
			id: "id (1)",
			key: "sample\nvalue)",
		});
		expect(result).toBeInstanceOf(ArkErrors);
		const out = scrubSecrets(String(result));
		expect(out).toContain("key must be at most length 4 [REDACTED]");
		expect(out).not.toContain("sample");
		expect(out).not.toContain("id (1)");
	});

	it("redacts the text a JSON parse error quotes", () => {
		let message = "";
		try {
			JSON.parse("samplevalue rest");
		} catch (err) {
			message = (err as Error).message;
		}
		expect(message).toContain("samplevalue");
		expect(scrubSecrets(message)).not.toContain("samplevalue");
	});

	it("leaves ordinary error text untouched", () => {
		const input = "App not found (id 6d02da86)";
		expect(scrubSecrets(input)).toBe(input);
	});
});
