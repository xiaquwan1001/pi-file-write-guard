import { describe, expect, it } from "vitest";
import { DEFAULT_GUARD_CONFIG, loadConfig, parseGuardConfig } from "../src/config.ts";

describe("config", () => {
	it("parses and filters raw values", () => {
		const config = parseGuardConfig({ mode: "warn", exempt: ["**/gen/**", 42], requireRead: false });
		expect(config.mode).toBe("warn");
		expect(config.exempt).toEqual(["**/gen/**"]);
		expect(config.requireRead).toBe(false);
	});

	it("falls back on invalid values", () => {
		expect(parseGuardConfig({ mode: "nope" }).mode).toBe(DEFAULT_GUARD_CONFIG.mode);
		expect(parseGuardConfig(null)).toEqual(DEFAULT_GUARD_CONFIG);
	});

	it("deep-merges project config over global config", () => {
		const config = loadConfig("/proj", {
			agentDir: "/agent",
			readText: (path) =>
				path === "/agent/extensions/write-guard.json"
					? JSON.stringify({ checkStaleness: false, exempt: ["a/**"] })
					: path === "/proj/.pi/write-guard.json"
						? JSON.stringify({ exempt: ["b/**"] })
						: undefined,
		});
		expect(config.checkStaleness).toBe(false);
		expect(config.exempt).toEqual(["b/**"]);
	});

	it("falls back to defaults on a broken file", () => {
		const config = loadConfig("/proj", { agentDir: "/agent", readText: () => "{not json" });
		expect(config).toEqual(DEFAULT_GUARD_CONFIG);
	});
});
