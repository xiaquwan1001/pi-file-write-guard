/**
 * write-guard — read-before-write, staleness and truncation-write-back protection for the built-in
 * `write` / `edit` tools (including calls nested inside codemode scripts, which fire the same
 * `tool_call` / `tool_result` events).
 *
 * Three independent gates, cheapest first:
 *   1. `truncated_write` (shape-based, no session state): the new content is still line-aligned with
 *      the file it overwrites, only shorter — the signature of writing back a truncated read.
 *   2. `not_read`: overwriting an existing file that was never read in this session.
 *   3. `modified_since_read`: the file moved on after the read, so the model's copy is stale.
 *
 * Every gate has a bounded escape (see README) so a model can never deadlock on the guard, while a
 * blind identical retry does not pass.
 *
 * Uninstall: delete this directory, then `/reload`.
 */

import { readFile, stat } from "node:fs/promises";
import { isAbsolute, relative, resolve } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { loadConfig, type GuardConfig } from "../src/config.ts";
import { matchesAnyGlob } from "../src/glob.ts";
import {
	ReadStateTable,
	decideReadGate,
	hashText,
	normalizeKey,
	type GateCode,
	type ReadKind,
} from "../src/readstate.ts";
import { replayReadState } from "../src/replay.ts";
import { analyzeShrink, buildTruncationReason } from "../src/shape.ts";

/** Do not pull multi-megabyte binaries/logs into the guard. */
const MAX_INSPECT_BYTES = 32 * 1024 * 1024;
/** Re-hash after a read only for files this small (the hash is only a touch-escape). */
const MAX_HASH_BYTES = 1024 * 1024;

const table = new ReadStateTable();
/** `code|key|contentHash` -> attempts blocked so far, so the third identical attempt is released. */
const attempts = new Map<string, number>();
let config: GuardConfig | undefined;

function configOf(ctx: ExtensionContext | undefined): GuardConfig {
	if (!config) config = loadConfig(ctx?.cwd ?? process.cwd());
	return config;
}

function absolutePathOf(path: string, cwd: string): string {
	return isAbsolute(path) ? path : resolve(cwd, path);
}

function displayPathOf(absolutePath: string, cwd: string): string {
	const shown = relative(cwd, absolutePath);
	return shown.startsWith("..") ? absolutePath : shown;
}

function attemptCount(id: string): number {
	return attempts.get(id) ?? 0;
}

function countAttempt(id: string): void {
	attempts.set(id, attemptCount(id) + 1);
	if (attempts.size > 500) {
		const oldest = attempts.keys().next().value;
		if (oldest !== undefined) attempts.delete(oldest);
	}
}

function clearAttempt(id: string): void {
	attempts.delete(id);
}

/**
 * Shared escape/loop-breaker: the third identical attempt is released, and callers may pass an
 * additional "the model has already looked at what it is overwriting" signal.
 */
function releaseOrBlock(options: {
	id: string;
	code: GateCode | "truncated_write";
	reason: string;
	informed: boolean;
	ctx: ExtensionContext | undefined;
}): { block: true; reason: string } | undefined {
	const previous = attemptCount(options.id);
	if (previous >= 2 || options.informed) {
		clearAttempt(options.id);
		console.error(`[write-guard] released ${options.code} after ${previous} block(s) (informed=${options.informed})`);
		return undefined;
	}
	countAttempt(options.id);

	const cfg = configOf(options.ctx);
	if (cfg.mode === "warn") {
		options.ctx?.ui.notify(`write-guard（warn）：${options.reason.split("\n")[0]}`, "warning");
		console.error(`[write-guard] warn-only ${options.code}: ${options.reason.split("\n")[0]}`);
		return undefined;
	}
	console.error(`[write-guard] blocked ${options.code}`);
	return { block: true, reason: options.reason };
}

function rebuild(ctx: ExtensionContext): void {
	config = loadConfig(ctx.cwd);
	table.resetOffsets();
	table.replaceAll([]);
	try {
		const branch = ctx.sessionManager.getBranch() as unknown as Parameters<typeof replayReadState>[1];
		replayReadState(table, branch, { cwd: ctx.sessionManager.getCwd() || ctx.cwd });
	} catch (error) {
		// A session whose entries cannot be read must not break writing; start with an empty table.
		console.error(`[write-guard] replay failed: ${(error as Error).message}`);
	}
}

export default function (pi: ExtensionAPI) {
	if (process.env.PI_WRITE_GUARD_DEBUG === "1") console.error("[write-guard] loaded");

	pi.on("session_start", async (_event, ctx) => rebuild(ctx));
	pi.on("session_tree", async (_event, ctx) => rebuild(ctx));
	pi.on("session_compact", async (_event, ctx) => rebuild(ctx));

	pi.on("tool_call", async (event, ctx) => {
		if (event.toolName !== "write" && event.toolName !== "edit") return;
		const input = event.input as { path?: unknown; content?: unknown };
		if (typeof input?.path !== "string") return;

		const cfg = configOf(ctx);
		if (!cfg.enabled) return;

		const cwd = ctx?.cwd ?? process.cwd();
		const absolutePath = absolutePathOf(input.path, cwd);
		const displayPath = displayPathOf(absolutePath, cwd);
		if (matchesAnyGlob(absolutePath, cfg.exempt)) return;

		let info;
		try {
			info = await stat(absolutePath);
		} catch {
			return; // a new file cannot clobber anything
		}
		if (!info.isFile() || info.size > MAX_INSPECT_BYTES) return;
		let existing: string;
		try {
			existing = await readFile(absolutePath, "utf-8");
		} catch {
			return;
		}
		if (existing.includes("\u0000")) return; // binary-ish, not our failure mode

		const key = normalizeKey(absolutePath);
		const currentMtimeMs = Math.floor(info.mtimeMs);
		const entry = table.get(key);

		// 1. Truncation write-back: shape-based, needs no session state, so it also works after
		//    resume/compaction where read records may be gone.
		if (event.toolName === "write" && typeof input.content === "string") {
			const shape = analyzeShrink(existing, input.content);
			if (shape.kind !== "none") {
				const blocked = releaseOrBlock({
					id: `truncated_write|${key}|${hashText(input.content)}`,
					code: "truncated_write",
					reason: buildTruncationReason(displayPath, shape),
					// A positional read that starts at or past the last kept line means the model has
					// already seen the region it is about to drop.
					informed: table.readOffsetOf(key) >= shape.nextLines,
					ctx,
				});
				if (blocked) return blocked;
			}
		}

		// 2 + 3. Read-before-write and staleness.
		let currentContentHash: string | undefined;
		if (entry?.contentHash !== undefined && currentMtimeMs > entry.mtimeMs && info.size <= MAX_HASH_BYTES) {
			currentContentHash = hashText(existing);
		}
		const gate = decideReadGate({
			displayPath,
			currentMtimeMs,
			currentContentHash,
			entry,
			requireRead: cfg.requireRead,
			checkStaleness: cfg.checkStaleness,
		});
		if (gate.action === "allow" || !gate.code || !gate.reason) return;

		const payload = typeof input.content === "string" ? input.content : JSON.stringify(event.input);
		return releaseOrBlock({
			id: `${gate.code}|${key}|${hashText(payload)}`,
			code: gate.code,
			reason: gate.reason,
			informed: false,
			ctx,
		});
	});

	// Record what the model has actually seen / written, so the gates above stay honest.
	pi.on("tool_result", async (event, ctx) => {
		if (event.isError) return;
		const cfg = configOf(ctx);
		if (!cfg.enabled) return;
		const input = event.input as { path?: unknown; content?: unknown; offset?: unknown };
		if (typeof input?.path !== "string") return;
		const name = event.toolName;
		if (name !== "read" && name !== "write" && name !== "edit") return;

		const cwd = ctx?.cwd ?? process.cwd();
		const absolutePath = absolutePathOf(input.path, cwd);
		const key = normalizeKey(absolutePath);

		if (name === "read" && typeof input.offset === "number" && input.offset >= 2) {
			table.noteReadOffset(key, input.offset);
		}

		let info;
		try {
			info = await stat(absolutePath);
		} catch {
			return;
		}
		if (!info.isFile()) return;

		const details = event.details as { truncation?: { truncated?: unknown } } | undefined;
		let kind: ReadKind = "full";
		if (name === "read") {
			if (details?.truncation?.truncated === true) kind = "truncated";
			else if (input.offset !== undefined || (input as { limit?: unknown }).limit !== undefined) kind = "ranged";
		}

		let contentHash: string | undefined;
		if (name === "write" && typeof input.content === "string") contentHash = hashText(input.content);
		if (name === "read" && kind === "full" && info.size <= MAX_HASH_BYTES) {
			try {
				contentHash = hashText(await readFile(absolutePath, "utf-8"));
			} catch {
				contentHash = undefined;
			}
		}
		table.set(key, { kind, mtimeMs: Math.floor(info.mtimeMs), sizeBytes: info.size, ...(contentHash ? { contentHash } : {}) });
	});
}
