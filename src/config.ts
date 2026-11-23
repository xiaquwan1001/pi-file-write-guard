/**
 * Config for the write guard: global `<agent-dir>/extensions/write-guard.json` deep-merged with
 * project `<cwd>/.pi/write-guard.json`. A malformed file falls back to defaults; nothing here may
 * crash a session.
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

export type GuardMode = "block" | "warn";
/** Per-gate severity: `warn` notifies and allows, `off` skips the gate (and its work) entirely. */
export type CodeMode = "block" | "warn" | "off";
export type GateCodeName = "not_read" | "modified_since_read" | "truncated_write" | "bash_mutation";

export interface GuardConfig {
	enabled: boolean;
	/** Legacy global override: `warn` downgrades every gate at once. */
	mode: GuardMode;
	/** Legacy alias for `codes.not_read !== "off"`. */
	requireRead: boolean;
	/** Legacy alias for `codes.modified_since_read !== "off"`. */
	checkStaleness: boolean;
	/** Per-gate severity; an explicit key here wins over the legacy aliases. */
	codes: Record<GateCodeName, CodeMode>;
	/**
	 * Tools the read-state gates apply to. `edit` is deliberately absent: pi's edit reads the file and
	 * requires every oldText to match a unique region, so a successful edit is its own proof that
	 * the model saw the content (and a stale copy fails harmlessly).
	 */
	readGateTools: string[];
	/**
	 * Self-evidencing threshold: an overwrite of an unread file that still contains this share of the
	 * file's existing lines is allowed — the model had to know them to reproduce them, so `not_read`
	 * would be friction rather than protection.
	 */
	keepRatio: number;
	/** Glob exemptions, matched against the absolute path (see glob.ts). */
	exempt: string[];
}

export const DEFAULT_GUARD_CONFIG: GuardConfig = {
	enabled: true,
	mode: "block",
	requireRead: true,
	checkStaleness: true,
	codes: { not_read: "block", modified_since_read: "block", truncated_write: "block", bash_mutation: "warn" },
	readGateTools: ["write"],
	keepRatio: 0.5,
	exempt: [],
};

function parseCodeMode(value: unknown): CodeMode | undefined {
	return value === "block" || value === "warn" || value === "off" ? value : undefined;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function deepMerge<T extends Record<string, unknown>>(base: T, override: Record<string, unknown>): T {
	const result: Record<string, unknown> = { ...base };
	for (const [key, value] of Object.entries(override)) {
		const current = result[key];
		result[key] = isPlainObject(current) && isPlainObject(value) ? deepMerge(current, value) : value;
	}
	return result as T;
}

/** Arrays/records are copied so callers can never mutate the shared defaults. */
function freshDefaultConfig(): GuardConfig {
	return {
		...DEFAULT_GUARD_CONFIG,
		codes: { ...DEFAULT_GUARD_CONFIG.codes },
		readGateTools: [...DEFAULT_GUARD_CONFIG.readGateTools],
		exempt: [...DEFAULT_GUARD_CONFIG.exempt],
	};
}

export function parseGuardConfig(raw: unknown): GuardConfig {
	if (!isPlainObject(raw)) return freshDefaultConfig();
	const config: GuardConfig = freshDefaultConfig();
	if (typeof raw.enabled === "boolean") config.enabled = raw.enabled;
	if (raw.mode === "warn" || raw.mode === "block") config.mode = raw.mode;
	if (typeof raw.requireRead === "boolean") config.requireRead = raw.requireRead;
	if (typeof raw.checkStaleness === "boolean") config.checkStaleness = raw.checkStaleness;
	if (Array.isArray(raw.readGateTools)) {
		config.readGateTools = raw.readGateTools.filter((value): value is string => typeof value === "string");
	}
	if (typeof raw.keepRatio === "number" && raw.keepRatio >= 0 && raw.keepRatio <= 1) config.keepRatio = raw.keepRatio;

	// Legacy booleans act as defaults; explicit per-gate severities override them.
	const codes: Record<GateCodeName, CodeMode> = {
		not_read: config.requireRead ? config.codes.not_read : "off",
		modified_since_read: config.checkStaleness ? config.codes.modified_since_read : "off",
		truncated_write: config.codes.truncated_write,
		bash_mutation: config.codes.bash_mutation,
	};
	if (isPlainObject(raw.codes)) {
		for (const key of ["not_read", "modified_since_read", "truncated_write", "bash_mutation"] as const) {
			const parsed = parseCodeMode(raw.codes[key]);
			if (parsed) codes[key] = parsed;
		}
	}
	config.codes = codes;
	if (Array.isArray(raw.exempt)) {
		config.exempt = raw.exempt.filter((value): value is string => typeof value === "string");
	}
	return config;
}

/** pi resolves its agent dir from `PI_CODING_AGENT_DIR`, falling back to `~/.pi/agent`. */
export function resolveAgentDir(env: NodeJS.ProcessEnv = process.env): string {
	const fromEnv = env.PI_CODING_AGENT_DIR;
	if (typeof fromEnv === "string" && fromEnv.trim().length > 0) return fromEnv;
	return join(env.HOME?.trim() || "/root", ".pi", "agent");
}

export interface LoadConfigOptions {
	agentDir?: string;
	env?: NodeJS.ProcessEnv;
	/** File-system read, injectable for tests. Returns undefined when the file is absent. */
	readText?: (path: string) => string | undefined;
}

export function loadConfig(cwd: string, options: LoadConfigOptions = {}): GuardConfig {
	const readText =
		options.readText ??
		((path: string): string | undefined => (existsSync(path) ? readFileSync(path, "utf8") : undefined));
	const agentDir = options.agentDir ?? resolveAgentDir(options.env);
	const parse = (path: string): Record<string, unknown> => {
		const text = readText(path);
		if (text === undefined) return {};
		try {
			const parsed: unknown = JSON.parse(text);
			return isPlainObject(parsed) ? parsed : {};
		} catch {
			return {};
		}
	};
	const globalRaw = parse(join(agentDir, "extensions", "write-guard.json"));
	const projectRaw = parse(join(cwd, ".pi", "write-guard.json"));
	return parseGuardConfig(deepMerge(globalRaw, projectRaw));
}
