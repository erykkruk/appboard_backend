import config from "@/config";
import { DEFAULT_PANEL_URL } from "@/config/const";

/** Address of a panel page for a person to open; no path gives the panel root. */
export function panelUrl(path = ""): string {
	return `${(config.PANEL_URL || DEFAULT_PANEL_URL).replace(/\/+$/, "")}${path}`;
}
