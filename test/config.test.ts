import { describe, expect, it } from "vitest";
import {
	CONFIG_RELOAD_MIN_INTERVAL_MS,
	ConfigCache,
	DEFAULT_GUARD_CONFIG,
	loadConfig,
	parseGuardConfig,
} from "../src/config.ts";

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

// 2026-12-06 审计 §2.4：config 只 memo 不重读，改 `.pi/write-guard.json` 后不 `/reload` 不生效。
describe("config hot reload", () => {
	function countingCache(startMtime: number) {
		const state = { clock: 1_000_000, mtime: startMtime, loads: 0 };
		const cache = new ConfigCache({
			now: () => state.clock,
			mtimeOf: () => state.mtime,
			load: () => {
				state.loads += 1;
				// 每次重载都换一个可观测的值，看调用方拿到的是新旧哪一份。
				return parseGuardConfig({ keepRatio: state.loads === 1 ? 0.5 : 0.9 });
			},
		});
		return { cache, state };
	}

	it("reloads when a config file's mtime moves, at most once per second", () => {
		const { cache, state } = countingCache(1);
		expect(cache.get("/proj").keepRatio).toBe(0.5);
		expect(state.loads).toBe(1);

		// 阴性对照 1：文件改了，但限频窗口内不重载（每秒最多一次）。
		state.mtime = 2;
		state.clock += CONFIG_RELOAD_MIN_INTERVAL_MS - 1;
		expect(cache.get("/proj").keepRatio).toBe(0.5);
		expect(state.loads).toBe(1);

		// 阳性：窗口过去 + mtime 变了 ⇒ 重载。
		state.clock += 1;
		expect(cache.get("/proj").keepRatio).toBe(0.9);
		expect(state.loads).toBe(2);

		// 阴性对照 2：窗口过去但 mtime 没变 ⇒ 不重复解析（静态解析成本不随调用次数增长）。
		state.clock += CONFIG_RELOAD_MIN_INTERVAL_MS * 3;
		expect(cache.get("/proj").keepRatio).toBe(0.9);
		expect(state.loads).toBe(2);
	});

	it("re-parses eagerly on invalidate (session_start / tree / compact)", () => {
		const { cache, state } = countingCache(1);
		expect(cache.get("/proj").keepRatio).toBe(0.5);
		cache.invalidate();
		expect(cache.get("/proj").keepRatio).toBe(0.9);
		expect(state.loads).toBe(2);
	});

	it("reloads when only the global config file changes", () => {
		// 全局那份是唯一带 extensions/ 段的配置路径；只动它的 mtime 也要触发重载。
		let globalMtime = 10;
		let clock = 0;
		let loads = 0;
		const cache = new ConfigCache({
			now: () => clock,
			mtimeOf: (path) => (path.includes("extensions") ? globalMtime : undefined),
			load: () => {
				loads += 1;
				return parseGuardConfig(null);
			},
		});
		expect(cache.get("/proj").keepRatio).toBe(DEFAULT_GUARD_CONFIG.keepRatio);
		globalMtime = 11;
		clock += CONFIG_RELOAD_MIN_INTERVAL_MS;
		expect(cache.get("/proj").keepRatio).toBe(DEFAULT_GUARD_CONFIG.keepRatio);
		expect(loads).toBe(2);
	});
});
