import config from "@/config";
import { DEFAULT_PANEL_URL } from "@/config/const";
import { isSelfHosted } from "@/config/deployment";

/** Address of a panel page for a person to open; no path gives the panel root. */
export function panelUrl(path = ""): string {
	// The panel passes the sign-in on, so a self-hosted install without a
	// PANEL_URL is reached at its auth address and never at the hosted panel.
	const base =
		config.PANEL_URL ||
		(isSelfHosted() && config.BETTER_AUTH_URL) ||
		DEFAULT_PANEL_URL;
	return `${base.replace(/\/+$/, "")}${path}`;
}
