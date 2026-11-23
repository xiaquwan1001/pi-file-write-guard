/**
 * Bash file-mutation detection — the bypass path around the write/edit gates.
 *
 * A guard on `write`/`edit` does not reduce what the agent can do while `bash` can write the same
 * bytes with a heredoc or `sed -i`: the mutation just moves to a tool where neither the guard nor the
 * reviewable diff applies. This module recognises the mutating shapes in a command string so the
 * extension can at least mark them (warn by default, block when configured) and steer the model back
 * to `edit` / `write`.
 *
 * Pure module: string in, verdict out; no fs access, fully unit-testable. False negatives are
 * expected (arbitrary shell is Turing-complete); the goal is to catch the common accidental shapes,
 * not to sandbox bash.
 */

export interface BashMutation {
	/** Short machine-ish tag for the matched shape. */
	kind:
		| "redirect"
		| "append_redirect"
		| "sed_inplace"
		| "perl_inplace"
		| "tee"
		| "dd_of"
		| "truncate"
		| "tee";
	/** The fragment of the command that triggered the verdict. */
	snippet: string;
}

const REDIRECT_RE = /(?:>>?|&>>?)\s*([^\s;&|<>]+)/g;
/** Targets that are conventionally not file mutations. */
const REDIRECT_SKIP = new Set(["&1", "&2", "&-", "/dev/null", "/dev/zero", "/dev/full"]);

function tokens(command: string): string[] {
	return command.split(/\s+/).filter((t) => t.length > 0);
}

function hasFlag(toks: string[], flagExact: string, flagPrefix: string, longFlag: string): string | undefined {
	for (const t of toks) {
		if (t === flagExact || t === longFlag || (flagPrefix && t.startsWith(flagPrefix) && t.length > flagPrefix.length)) {
			return t;
		}
	}
	return undefined;
}

/** First mutating shape in the command, or undefined when nothing recognised matches. */
export function detectBashMutation(command: string): BashMutation | undefined {
	const toks = tokens(command);

	// In-place editors: `sed -i`, `sed -i.bak`, `perl -i`, `perl -i.bak`, `--in-place`.
	const toolMatch = command.match(/(?:^|[;\s|&])(sed|perl)\b/);
	if (toolMatch) {
		const flag = hasFlag(toks, "-i", "-i", "--in-place");
		if (flag) {
			const tool = toolMatch[1];
			return { kind: tool === "perl" ? "perl_inplace" : "sed_inplace", snippet: `${tool} ${flag}` };
		}
	}

	// dd of=<file> — block-level overwrite.
	const ddIdx = toks.findIndex((t) => t === "dd" || t.endsWith(";dd"));
	if (ddIdx !== -1) {
		const of = toks.find((t) => /^of=\S+/.test(t));
		if (of) return { kind: "dd_of", snippet: of };
	}

	// truncate -s …
	if (toks.some((t) => /(^|[;/|&])truncate$/.test(t))) {
		return { kind: "truncate", snippet: "truncate" };
	}

	// tee [file…] — writes its file arguments.
	const tee = toks.find((t) => /(^|[;/|&])tee$/.test(t));
	if (tee) return { kind: "tee", snippet: "tee" };

	// Output redirection: `> file`, `>> file`, `>file`, `&> file`. Skip fd dups (2>&1) and /dev/*.
	for (const match of command.matchAll(REDIRECT_RE)) {
		const target: string = match[1] ?? "";
		if (target.length === 0 || REDIRECT_SKIP.has(target) || target.startsWith("/dev/")) continue;
		return { kind: match[0].startsWith(">>") ? "append_redirect" : "redirect", snippet: match[0].trim() };
	}

	return undefined;
}

export function bashMutationReason(command: string, mutation: BashMutation): string {
	return [
		`write-guard: this bash command mutates a file outside the gated tools (${mutation.kind}: \`${mutation.snippet}\`).`,
		"File changes through bash bypass the reviewable diff and the write/edit gates, and the model's copy is never checked against what was on disk.",
		"Prefer:",
		"  1. targeted change: edit (oldText/newText);",
		"  2. create/replace a file: write;",
		"  3. the bash form is genuinely the right tool (piping, permissions, huge files): re-run the same command; a third identical attempt is released.",
		`(write-guard: bash_mutation)`,
	].join("\n");
}
