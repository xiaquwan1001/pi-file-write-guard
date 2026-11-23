/**
 * Truncation write-back detection, and the only part of the guard that needs no session state.
 *
 * `read` caps a single call at 2000 lines / 50KB (hardcoded in pi's core/tools/truncate.js), and
 * `write` has no guard of its own, so "read whole file -> splice -> write whole file" writes back
 * only the visible head and silently deletes the tail. The shape left behind is distinctive: the
 * new content is still line-aligned with the file it is overwriting, only shorter.
 *
 * This layer survives compaction, resume and any session-state loss, which is why the very first
 * check is shape-based rather than read-state-based.
 */

/** Built-in read limits, mirrored from pi's core/tools/truncate.js. */
export const READ_MAX_LINES = 2000;
export const READ_MAX_BYTES = 50 * 1024;

/** Below this a legit rewrite is cheap to lose, and positional matching is mostly noise. */
const MIN_NEXT_LINES = 120;
const ALIGN_MIN_LINES = 200;
/** Same-position mismatch budget before the content counts as a real rewrite. */
const ALIGN_MAX_MISMATCH_RATIO = 0.02;
const ALIGN_MIN_TOLERANCE = 5;

export type ShrinkKind = "prefix" | "aligned" | "none";

export interface ShrinkAnalysis {
	kind: ShrinkKind;
	existingLines: number;
	nextLines: number;
	commonPrefixLines: number;
	mismatchedLines: number;
}

function splitLines(text: string): string[] {
	return text.split("\n");
}

function commonPrefixLineCount(a: string[], b: string[]): number {
	const limit = Math.min(a.length, b.length);
	let i = 0;
	while (i < limit && a[i] === b[i]) i++;
	return i;
}

/**
 * Count lines that differ from the existing file at the same index, with an early exit once the
 * mismatch budget is blown: a genuine rewrite diverges fast, a truncated splice does not.
 */
function alignedMismatchCount(existing: string[], next: string[]): number {
	const budget = Math.max(ALIGN_MIN_TOLERANCE, Math.floor(next.length * ALIGN_MAX_MISMATCH_RATIO));
	let mismatches = 0;
	for (let i = 0; i < next.length; i++) {
		if (next[i] !== existing[i] && ++mismatches > budget) break;
	}
	return mismatches;
}

export function analyzeShrink(existing: string, next: string): ShrinkAnalysis {
	const existingLines = splitLines(existing);
	const nextLines = splitLines(next);
	const commonPrefixLines = commonPrefixLineCount(existingLines, nextLines);
	const stats = {
		existingLines: existingLines.length,
		nextLines: nextLines.length,
		commonPrefixLines,
		mismatchedLines: 0,
	};

	if (nextLines.length >= existingLines.length) return { kind: "none", ...stats };
	// New content is exactly the first N lines of the file: pure truncation write-back.
	if (commonPrefixLines === nextLines.length) return { kind: "prefix", ...stats };
	// Splice of a truncated view: the tail is gone but surviving lines sit at the same index.
	if (nextLines.length >= MIN_NEXT_LINES && nextLines.length >= ALIGN_MIN_LINES) {
		const mismatchedLines = alignedMismatchCount(existingLines, nextLines);
		const budget = Math.max(ALIGN_MIN_TOLERANCE, Math.floor(nextLines.length * ALIGN_MAX_MISMATCH_RATIO));
		return { kind: mismatchedLines <= budget ? "aligned" : "none", ...stats, mismatchedLines };
	}
	return { kind: "none", ...stats };
}

/**
 * Line survival between the old and the new content: how much of what the file already contained is
 * still there. A model that reproduces those lines without ever reading the file had to know them,
 * so a high survival ratio is self-evidencing; a near-zero ratio is a blind clobber.
 */
export interface SurvivalAnalysis {
	/** Distinct non-blank lines in the existing file. */
	existingLines: number;
	/** How many of those still appear somewhere in the new content. */
	keptLines: number;
	/** `keptLines / existingLines`, or 1 for a file with no non-blank lines. */
	keptRatio: number;
}

export function analyzeSurvival(existing: string, next: string): SurvivalAnalysis {
	const existingSet = new Set<string>();
	for (const line of splitLines(existing)) {
		const trimmed = line.trim();
		if (trimmed.length > 0) existingSet.add(trimmed);
	}
	if (existingSet.size === 0) return { existingLines: 0, keptLines: 0, keptRatio: 1 };

	const nextSet = new Set<string>();
	for (const line of splitLines(next)) {
		const trimmed = line.trim();
		if (trimmed.length > 0) nextSet.add(trimmed);
	}

	let keptLines = 0;
	for (const line of existingSet) if (nextSet.has(line)) keptLines++;
	return { existingLines: existingSet.size, keptLines, keptRatio: keptLines / existingSet.size };
}

export function buildTruncationReason(path: string, analysis: ShrinkAnalysis): string {
	const dropped = analysis.existingLines - analysis.nextLines;
	const shape =
		analysis.kind === "prefix"
			? `the new content is exactly the first ${analysis.nextLines} lines of the ${analysis.existingLines}-line file`
			: `the new content matches ${analysis.nextLines - analysis.mismatchedLines} of ${analysis.nextLines} lines at their original positions but stops ${dropped} line(s) early (${analysis.nextLines} of ${analysis.existingLines} lines)`;
	// Point at the first line the new content would drop.
	const suggestionOffset = Math.min(Math.max(analysis.nextLines + 1, 2), Math.max(analysis.existingLines, 2));

	return [
		`write blocked by write-guard: ${shape} — ${dropped} line(s) short.`,
		`That is the signature of writing back a truncated read: read returns at most ${READ_MAX_LINES} lines / ${READ_MAX_BYTES / 1024}KB per call and its ` +
			`"[Showing lines A-B of N. Use offset=...]" notice may have been missed.`,
		"Recover like this (pick one):",
		"  1. targeted change: edit (oldText/newText), no whole-file rewrite at all;",
		"  2. rewrite a large file: build the new content with bash (python/sed/awk) or read it in offset chunks until the continuation notice disappears, then verify with \"wc -l\" before writing;",
		`  3. the shrink is genuinely intended: read the part you are dropping (read ${path} with offset=${suggestionOffset}) and re-issue this write; a third identical attempt is released anyway, so you cannot deadlock.`,
		"(write-guard: truncated_write)",
	].join("\n");
}
