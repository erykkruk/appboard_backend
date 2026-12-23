import { t } from "elysia";
import { API_KEY_ACCESS_LEVELS } from "@/config/const";

export const createApiKeyBody = t.Object({
	// The default is spelled out: UnionEnum would fill in its first value.
	access: t.Optional(t.UnionEnum(API_KEY_ACCESS_LEVELS, { default: "full" })),
	name: t.String({ maxLength: 255, minLength: 1 }),
});

export const apiKeyIdParams = t.Object({
	id: t.String({ format: "uuid" }),
});
