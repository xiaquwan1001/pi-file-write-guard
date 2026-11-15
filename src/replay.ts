/**
 * Rebuild read state from the session branch (resume, fork, /tree, compaction).
 *
 * The session file carries no "mtime at read time", so the timestamp of the tool-result entry is
 * the watermark. The bias is safe: an unchanged file has an older mtime, so it passes; a file
 * changed while the session was suspended and stamped before that entry reads as fresh, which is
 * the looser direction (no false block).
 *
 * Only structured fields are used — never the rendered tool text, whose wording can change.
 */

import { isAbsolute, resolve } from "node:path";
import { normalizeKey, hashText, type ReadEntry, type ReadKind, type ReadStateTable } from "./readstate.ts";

export interface SessionEntryLike {
	id?: string;
	type?: string;
	timestamp?: string;
	message?: unknown;
	[key: string]: unknown;
}

interface ToolCallInput {
	name: string;
	arguments: Record<string, unknown>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

function messageOf(entry: SessionEntryLike): Record<string, unknown> | undefined {
	return isRecord(entry.message) ? entry.message : undefined;
}

function collectToolCalls(entries: readonly SessionEntryLike[]): Map<string, ToolCallInput> {
	const calls = new Map<string, ToolCallInput>();
	for (const entry of entries) {
		if (entry.type !== "message") continue;
		const message = messageOf(entry);
		if (!message || message.role !== "assistant" || !Array.isArray(message.content)) continue;
		for (const block of message.content) {
			if (!isRecord(block) || block.type !== "toolCall") continue;
			if (typeof block.id !== "string" || typeof block.name !== "string") continue;
			calls.set(block.id, { name: block.name, arguments: isRecord(block.arguments) ? block.arguments : {} });
		}
	}
	return calls;
}

function timestampOf(entry: SessionEntryLike, message: Record<string, unknown>): number | undefined {
	const candidate =
		typeof entry.timestamp === "string" ? entry.timestamp : typeof message.timestamp === "number" ? message.timestamp : undefined;
	if (candidate === undefined) return undefined;
	const parsed = typeof candidate === "number" ? candidate : Date.parse(candidate);
	return Number.isFinite(parsed) ? Math.floor(parsed) : undefined;
}

function readKindOf(arguments_: Record<string, unknown>, details: unknown): ReadKind {
	const truncation = isRecord(details) && isRecord(details.truncation) ? details.truncation : undefined;
	if (truncation?.truncated === true) return "truncated";
	return arguments_.offset !== undefined || arguments_.limit !== undefined ? "ranged" : "full";
}

export interface ReplayOptions {
	cwd: string;
	platform?: string;
}

/** Replace the table's contents with what the branch says about each path. */
export function replayReadState(
	table: ReadStateTable,
	branch: readonly SessionEntryLike[],
	options: ReplayOptions,
): void {
	const calls = collectToolCalls(branch);
	const byKey = new Map<string, ReadEntry>();
	let seq = 0;

	const record = (absolutePath: string, entry: Omit<ReadEntry, "atSeq">) => {
		const key = normalizeKey(absolutePath, options.platform);
		byKey.delete(key);
		byKey.set(key, { ...entry, atSeq: ++seq });
	};

	for (const entry of branch) {
		if (entry.type !== "message") continue;
		const message = messageOf(entry);
		if (!message || message.role !== "toolResult") continue;
		if (message.isError === true) continue;
		const toolCallId = typeof message.toolCallId === "string" ? message.toolCallId : undefined;
		const call = toolCallId ? calls.get(toolCallId) : undefined;
		if (!call) continue;
		const rawPath = call.arguments.path;
		if (typeof rawPath !== "string") continue;
		const absolutePath = isAbsolute(rawPath) ? rawPath : resolve(options.cwd, rawPath);
		const mtimeMs = timestampOf(entry, message);
		if (mtimeMs === undefined) continue;

		if (call.name === "read") {
			const kind = readKindOf(call.arguments, message.details);
			record(absolutePath, { kind, mtimeMs, sizeBytes: 0 });
			const offset = call.arguments.offset;
			if (typeof offset === "number" && offset >= 2) table.noteReadOffset(normalizeKey(absolutePath, options.platform), offset);
			continue;
		}
		if (call.name === "write") {
			const content = typeof call.arguments.content === "string" ? call.arguments.content : undefined;
			record(absolutePath, {
				kind: "full",
				mtimeMs,
				sizeBytes: content?.length ?? 0,
				...(content === undefined ? {} : { contentHash: hashText(content) }),
			});
			continue;
		}
		if (call.name === "edit") {
			record(absolutePath, { kind: "full", mtimeMs, sizeBytes: 0 });
		}
	}

	table.replaceAll(byKey.entries());
}
