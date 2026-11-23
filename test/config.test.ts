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

	it("maps legacy booleans and explicit codes onto per-gate severity", () => {
		expect(parseGuardConfig({ requireRead: false }).codes.not_read).toBe("off");
		expect(parseGuardConfig({ checkStaleness: false }).codes.modified_since_read).toBe("off");
		expect(parseGuardConfig({ codes: { not_read: "warn" } }).codes).toEqual({
			not_read: "warn",
			modified_since_read: "block",
			truncated_write: "block",
			bash_mutation: "warn",
		});
		// An explicit code wins over the legacy boolean.
		expect(parseGuardConfig({ requireRead: false, codes: { not_read: "block" } }).codes.not_read).toBe("block");
		expect(parseGuardConfig({ codes: { not_read: "nope" } }).codes.not_read).toBe("block");
	});

	it("defaults the read gates to write only and keeps shared defaults immutable", () => {
		const config = parseGuardConfig(null);
		expect(config.readGateTools).toEqual(["write"]);
		expect(config.keepRatio).toBe(0.5);
		config.readGateTools.push("edit");
		config.codes.not_read = "off";
		expect(DEFAULT_GUARD_CONFIG.readGateTools).toEqual(["write"]);
		expect(DEFAULT_GUARD_CONFIG.codes.not_read).toBe("block");
	});

	it("falls back to defaults on a broken file", () => {
		const config = loadConfig("/proj", { agentDir: "/agent", readText: () => "{not json" });
		expect(config).toEqual(DEFAULT_GUARD_CONFIG);
	});
});
