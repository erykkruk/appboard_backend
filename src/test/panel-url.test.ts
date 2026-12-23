import { afterEach, describe, expect, it } from "bun:test";
import config from "@/config";
import { DEFAULT_PANEL_URL } from "@/config/const";
import { panelUrl } from "@/utils/panel-url";

const { BETTER_AUTH_URL, DEPLOYMENT_MODE, PANEL_URL } = config;

afterEach(() => {
	Object.assign(config, { BETTER_AUTH_URL, DEPLOYMENT_MODE, PANEL_URL });
});

describe("panelUrl", () => {
	it("sends nobody from a self-hosted install to the hosted panel", () => {
		config.BETTER_AUTH_URL = "https://aso.example.com/";
		config.DEPLOYMENT_MODE = "selfhosted";
		config.PANEL_URL = "";
		expect(panelUrl("/dashboard")).toBe("https://aso.example.com/dashboard");

		config.PANEL_URL = "https://panel.example.com";
		expect(panelUrl()).toBe("https://panel.example.com");
	});

	it("uses the hosted panel in the cloud, where the auth address can be the API", () => {
		config.BETTER_AUTH_URL = "https://api.example.com";
		config.DEPLOYMENT_MODE = "cloud";
		config.PANEL_URL = undefined;
		expect(panelUrl("/dashboard")).toBe(`${DEFAULT_PANEL_URL}/dashboard`);
	});
});
