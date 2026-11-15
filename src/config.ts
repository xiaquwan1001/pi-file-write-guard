/**
 * Config for the write guard: global `<agent-dir>/extensions/write-guard.json` deep-merged with
 * project `<cwd>/.pi/write-guard.json`. A malformed file falls back to defaults; nothing here may
 * crash a session.
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

export type GuardMode = "block" | "warn";

export interface GuardConfig {
	enabled: boolean;
	mode: GuardMode;
	/** Block a full overwrite of an existing file that was never read in this session. */
	requireRead: boolean;
	/** Block a write to a file whose mtime moved after the last read in this session. */
	checkStaleness: boolean;
	/** Glob exemptions, matched against the absolute path (see glob.ts). */
	exempt: string[];
}

export const DEFAULT_GUARD_CONFIG: GuardConfig = {
	enabled: true,
	mode: "block",
	requireRead: true,
	checkStaleness: true,
	exempt: [],
};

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

export function parseGuardConfig(raw: unknown): GuardConfig {
	if (!isPlainObject(raw)) return { ...DEFAULT_GUARD_CONFIG };
	const config: GuardConfig = { ...DEFAULT_GUARD_CONFIG };
	if (typeof raw.enabled === "boolean") config.enabled = raw.enabled;
	if (raw.mode === "warn" || raw.mode === "block") config.mode = raw.mode;
	if (typeof raw.requireRead === "boolean") config.requireRead = raw.requireRead;
	if (typeof raw.checkStaleness === "boolean") config.checkStaleness = raw.checkStaleness;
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
