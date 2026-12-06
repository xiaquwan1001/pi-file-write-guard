/**
 * write-guard — read-before-write, staleness and truncation-write-back protection for the built-in
 * `write` / `edit` tools (including calls nested inside codemode scripts, which fire the same
 * `tool_call` / `tool_result` events).
 *
 * Three independent gates, cheapest first:
 *   1. `truncated_write` (shape-based, no session state): the new content is still line-aligned with
 *      the file it overwrites, only shorter — the signature of writing back a truncated read.
 *   2. `not_read`: overwriting an existing file that was never read in this session *and* whose
 *      content the new bytes do not reproduce (a high survival ratio is self-evidencing and passes).
 *   3. `modified_since_read`: the file moved on after the read, so the model's copy is stale.
 *
 * Gates 2 and 3 default to `write` only (`readGateTools`): pi's built-in `edit` re-reads the file and
 * requires a unique oldText match, so gating it costs a turn and protects nothing. Each gate has its
 * own severity (`codes`), so one rule can be downgraded without disarming the others.
 *
 * Every gate has a bounded escape (see README) so a model can never deadlock on the guard, while a
 * blind identical retry does not pass.
 *
 * Uninstall: delete this directory, then `/reload`.
 */

import { appendFileSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { isAbsolute, relative, resolve } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { ConfigCache, type CodeMode, type GateCodeName, type GuardConfig } from "../src/config.ts";
import { matchesAnyGlob } from "../src/glob.ts";
import { readKindOf, truncationReported } from "../src/readkind.ts";
import {
	ReadStateTable,
	decideReadGate,
	hashText,
	normalizeKey,
	type ReadKind,
} from "../src/readstate.ts";
import { replayReadState } from "../src/replay.ts";
import { analyzeShrink, analyzeSurvival, buildTruncationReason } from "../src/shape.ts";
import { bashMutationReason, detectBashMutation } from "../src/bashgate.ts";

/** Do not pull multi-megabyte binaries/logs into the guard. */
const MAX_INSPECT_BYTES = 32 * 1024 * 1024;
/** Re-hash after a read only for files this small (the hash is only a touch-escape). */
const MAX_HASH_BYTES = 1024 * 1024;

const table = new ReadStateTable();
/** `code|key|contentHash` -> attempts blocked so far, so the third identical attempt is released. */
const attempts = new Map<string, number>();
/** Config is cached per process but re-read when either config file's mtime moves (at most 1/s). */
const configCache = new ConfigCache();
/** One debug line per process when the host stops reporting `details.truncation` (see src/readkind.ts). */
let warnedMissingTruncation = false;

/**
 * Diagnostics must never write to stderr by default: pi's TUI does not capture console/stderr, so a bare
 * write lands raw on top of the Working status row / input area (measured 2026-12-05). Trace goes to a
 * file instead (`PI_WRITE_GUARD_LOG`), or to stderr only under `PI_WRITE_GUARD_DEBUG=1` with no log file.
 * Anything the user should actually read goes through `ctx.ui.notify` (pi renders it in the chat stream).
 */
const DEBUG = process.env.PI_WRITE_GUARD_DEBUG === "1";
const LOG_FILE = process.env.PI_WRITE_GUARD_LOG ?? "";

function diag(message: string): void {
	if (LOG_FILE) {
		try {
			appendFileSync(LOG_FILE, `${new Date().toISOString()} pid=${process.pid} ${message}\n`);
		} catch {
			/* the log is not a critical path */
		}
		return;
	}
	if (DEBUG) console.error(`[write-guard] ${message}`);
}

function configOf(ctx: ExtensionContext | undefined): GuardConfig {
	return configCache.get(ctx?.cwd ?? process.cwd());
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
function codeModeOf(code: GateCodeName, cfg: GuardConfig): CodeMode {
	if (cfg.mode === "warn") return "warn";
	return cfg.codes[code] ?? "block";
}

function releaseOrBlock(options: {
	id: string;
	code: GateCodeName;
	reason: string;
	informed: boolean;
	ctx: ExtensionContext | undefined;
}): { block: true; reason: string } | undefined {
	const cfg = configOf(options.ctx);
	const mode = codeModeOf(options.code, cfg);
	if (mode === "off") return undefined;

	const previous = attemptCount(options.id);
	if (previous >= 2 || options.informed) {
		clearAttempt(options.id);
		diag(`released ${options.code} after ${previous} block(s) (informed=${options.informed})`);
		return undefined;
	}
	countAttempt(options.id);

	if (mode === "warn") {
		options.ctx?.ui.notify(`write-guard（warn）：${options.reason.split("\n")[0]}`, "warning");
		diag(`warn-only ${options.code}: ${options.reason.split("\n")[0]}`);
		return undefined;
	}
	diag(`blocked ${options.code}`);
	return { block: true, reason: options.reason };
}

function rebuild(ctx: ExtensionContext): void {
	// Session start / tree / compaction re-read the config instead of waiting for the mtime window.
	configCache.invalidate();
	table.resetOffsets();
	table.replaceAll([]);
	try {
		const branch = ctx.sessionManager.getBranch() as unknown as Parameters<typeof replayReadState>[1];
		replayReadState(table, branch, { cwd: ctx.sessionManager.getCwd() || ctx.cwd });
	} catch (error) {
		// A session whose entries cannot be read must not break writing; start with an empty table.
		diag(`replay failed: ${(error as Error).message}`);
	}
}

export default function (pi: ExtensionAPI) {
	diag("loaded");

	pi.on("session_start", async (_event, ctx) => rebuild(ctx));
	pi.on("session_tree", async (_event, ctx) => rebuild(ctx));
	pi.on("session_compact", async (_event, ctx) => rebuild(ctx));

	pi.on("tool_call", async (event, ctx) => {
		// 0. Bash file-mutation marker: the bypass path around every gate below. Warn-only by default.
		if (event.toolName === "bash") {
			const cfgEarly = configOf(ctx);
			if (cfgEarly.enabled && codeModeOf("bash_mutation", cfgEarly) !== "off") {
				const command = (event.input as { command?: unknown } | undefined)?.command;
				if (typeof command === "string") {
					const mutation = detectBashMutation(command, { cwd: ctx?.cwd ?? process.cwd() });
					if (mutation) {
						const blocked = releaseOrBlock({
							id: `bash_mutation|${hashText(command)}`,
							code: "bash_mutation",
							reason: bashMutationReason(command, mutation),
							informed: false,
							ctx,
						});
						if (blocked) return blocked;
					}
				}
			}
		}

		const isWrite = event.toolName === "write";
		if (!isWrite && event.toolName !== "edit") return;
		const input = event.input as { path?: unknown; content?: unknown };
		if (typeof input?.path !== "string") return;

		const cfg = configOf(ctx);
		if (!cfg.enabled) return;
		// `edit` is out by default: pi's edit re-reads the file and demands a unique oldText match, so
		// a successful edit already proves the model saw the content, and a stale copy fails harmlessly.
		const readGatesApply = isWrite || cfg.readGateTools.includes(event.toolName);
		if (!readGatesApply) return;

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
		if (isWrite && typeof input.content === "string" && codeModeOf("truncated_write", cfg) !== "off") {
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
		const notReadOn = cfg.requireRead && isWrite && codeModeOf("not_read", cfg) !== "off";
		const staleOn = cfg.checkStaleness && readGatesApply && codeModeOf("modified_since_read", cfg) !== "off";
		if (notReadOn || staleOn) {
			let currentContentHash: string | undefined;
			if (staleOn && entry?.contentHash !== undefined && currentMtimeMs > entry.mtimeMs && info.size <= MAX_HASH_BYTES) {
				currentContentHash = hashText(existing);
			}
			// Self-evidencing: how much of the file the model is clearly reproducing rather than erasing.
			const keptRatio =
				!entry && notReadOn && typeof input.content === "string" ? analyzeSurvival(existing, input.content).keptRatio : undefined;
			const gate = decideReadGate({
				displayPath,
				currentMtimeMs,
				currentContentHash,
				entry,
				requireRead: notReadOn,
				checkStaleness: staleOn,
				keptRatio,
				keepRatio: cfg.keepRatio,
			});
			if (gate.action === "block" && gate.code && gate.reason) {
				const payload = typeof input.content === "string" ? input.content : JSON.stringify(event.input);
				const blocked = releaseOrBlock({
					id: `${gate.code}|${key}|${hashText(payload)}`,
					code: gate.code,
					reason: gate.reason,
					informed: false,
					ctx,
				});
				if (blocked) return blocked;
			}
		}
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

		const details = event.details;
		let kind: ReadKind = "full";
		if (name === "read") {
			kind = readKindOf(input as Record<string, unknown>, details);
			if (!truncationReported(details) && !warnedMissingTruncation) {
				warnedMissingTruncation = true;
				const note =
					"write-guard：这次 read 的结果没带截断信息，按「截断」处理（fail-closed：没证明看过全文就不能整文件覆盖）。";
				diag("read result carries no details.truncation; treating it as a truncated read (fail-closed)");
				try {
					ctx?.ui?.notify(note, "info");
				} catch {
					/* notify 不是关键路径 */
				}
			}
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
