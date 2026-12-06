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
 *
 * 2026-12-05：匹配前先把「引号内容」和 heredoc 正文抹成空格（保留偏移），否则
 * `git commit -m "fix: a > b"`、`rg "foo>bar" src/` 都会被当成文件重定向（审计实测）。
 *
 * 2026-12-06（审计 §2.6）：重定向目标只在「可能覆盖别人的既有文件」时才算变异——
 * 落在 `os.tmpdir()`/`$TMPDIR` 下（日志、临时输出）或目标本来就不存在（新建文件）都放行，
 * 与 `not_read`「新文件不可能覆盖别人」同口径。已存在的非临时文件照旧检出。
 *
 * 2026-12-06（复核 p1-2，修 §2.6 引入的回归）：上面两条放行都要求目标**能静态解析**。
 * 带 `~`/`$VAR`/反引号/glob 的目标要由 shell 展开，静态拼出来的 `<cwd>/~/…` 不是 shell 真正写的
 * 那个文件，`exists()` 必然为假 ⇒ `echo hi > ~/.bashrc`、`> $HOME/.bashrc` 被整条放过。
 * 现在先判「能否静态解析」，判不了就按变异处理（fail-closed：展开后可能落在一个既有文件上）。
 */

import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, resolve } from "node:path";

export interface BashMutation {
	/** Short machine-ish tag for the matched shape. */
	kind: "redirect" | "append_redirect" | "sed_inplace" | "perl_inplace" | "tee" | "dd_of" | "truncate";
	/** The fragment of the command that triggered the verdict. */
	snippet: string;
}

const REDIRECT_RE = /(?:>>?|&>>?)\s*([^\s;&|<>]+)/g;
/** Targets that are conventionally not file mutations. */
const REDIRECT_SKIP = new Set(["&1", "&2", "&-", "/dev/null", "/dev/zero", "/dev/full"]);
/**
 * 需要 shell 展开的目标写法：`~`（家目录）、`$VAR`/`$(…)`、反引号、glob 元字符（`*?[`）。
 * 命中即无法静态判定落点，`exists()` / 临时目录两条豁免都不再可信。
 */
const SHELL_EXPANDED_TARGET = /[~$`*?[]/;

export interface RedirectTargetOptions {
	/** 相对目标按此目录解析（extension 传 `ctx.cwd`）。 */
	cwd?: string;
	/** 目标是否存在；缺省 `fs.existsSync`，测试可注入。 */
	exists?: (absolutePath: string) => boolean;
	/** 视为临时目录的前缀；缺省 `[os.tmpdir()]`（posix 下即 `$TMPDIR`）。 */
	tmpDirs?: string[];
}

/** win32 与 posix 的路径分隔符都归一成 `/` 再比前缀。 */
function posixPath(path: string): string {
	return path.split("\\").join("/");
}

function underDir(absolutePath: string, dir: string): boolean {
	const base = posixPath(dir).replace(/\/+$/, "");
	const target = posixPath(absolutePath);
	return target === base || target.startsWith(`${base}/`);
}

/**
 * 把不可能是 shell 语法的部分抹成等长空格：
 *   - 单引号 / 双引号里的正文（`echo "a > b"` 的 `>` 不是重定向）；
 *   - heredoc 正文（`cat <<'EOF' ... EOF`）。
 * 抹成等长空格是为了让下面的正则命中的偏移能直接回切原文当 snippet。
 */
export function maskQuoted(command: string): string {
	const out: string[] = [];
	let i = 0;
	let quote: "'" | '"' | null = null;
	const heredocs: string[] = [];
	const blank = (ch: string) => (ch === "\n" ? "\n" : " ");

	while (i < command.length) {
		const ch = command[i] as string;

		if (quote) {
			if (ch === "\\" && quote === '"' && i + 1 < command.length) {
				out.push(" ", " ");
				i += 2;
				continue;
			}
			if (ch === quote) {
				quote = null;
				out.push(blank(ch));
				i += 1;
				continue;
			}
			out.push(blank(ch));
			i += 1;
			continue;
		}

		if (ch === "\\" && i + 1 < command.length) {
			out.push(ch, command[i + 1] as string);
			i += 2;
			continue;
		}

		if (ch === "'" || ch === '"') {
			quote = ch;
			out.push(" ");
			i += 1;
			continue;
		}

		// heredoc 起始：<<[-]?['"]?WORD['"]?  → 记下终止词，正文整段抹掉
		if (ch === "<" && command[i + 1] === "<") {
			const rest = command.slice(i);
			const m = /^<<-?\s*(['"]?)([A-Za-z_][A-Za-z0-9_]*)\1/.exec(rest);
			if (m) {
				heredocs.push(m[2] as string);
				out.push(" ".repeat(m[0].length));
				i += m[0].length;
				continue;
			}
		}

		if (ch === "\n" && heredocs.length > 0) {
			out.push("\n");
			i += 1;
			// 直接跳到该 heredoc 的终止行（含终止行本身一起抹掉）
			const lines = command.slice(i).split("\n");
			let consumed = 0;
			for (let n = 0; n < lines.length; n++) {
				const line = lines[n] ?? "";
				const isEnd = line.trim() === heredocs[0] || line.trim() === heredocs[0]?.replace(/^-/, "");
				consumed += line.length + 1;
				if (isEnd) break;
				out.push(" ".repeat(line.length), "\n");
			}
			heredocs.shift();
			i += consumed;
			continue;
		}

		out.push(ch);
		i += 1;
	}
	return out.join("");
}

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
export function detectBashMutation(command: string, options: RedirectTargetOptions = {}): BashMutation | undefined {
	const masked = maskQuoted(command);
	const toks = tokens(masked);

	// In-place editors: `sed -i`, `sed -i.bak`, `perl -i`, `perl -i.bak`, `--in-place`.
	const toolMatch = masked.match(/(?:^|[;\s|&])(sed|perl)\b/);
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

	// Output redirection: `> file`, `>> file`, `>file`, `&> file`. Skip fd dups (2>&1) and /dev/*,
	// plus targets a write cannot clobber: temp-dir scratch files and files that do not exist yet.
	// Targets the shell must expand (`~`, `$VAR`, backticks, globs) get no such exemption.
	const cwd = options.cwd ?? process.cwd();
	const tmpDirs = options.tmpDirs ?? [tmpdir()];
	const exists = options.exists ?? existsSync;
	for (const match of masked.matchAll(REDIRECT_RE)) {
		const target: string = match[1] ?? "";
		if (target.length === 0 || REDIRECT_SKIP.has(target) || target.startsWith("/dev/")) continue;
		const start = match.index ?? 0;
		const snippet = command.slice(start, start + match[0].length).trim();
		const kind = match[0].startsWith(">>") ? "append_redirect" : "redirect";
		// 展开前解析得到的路径不是落点：`> ~/.bashrc` 会被当成 `<cwd>/~/.bashrc`（必然不存在）。
		// 所以这两条豁免之前先判可解析性，判不了按变异处理（fail-closed）。
		if (SHELL_EXPANDED_TARGET.test(target)) return { kind, snippet };
		// 相对目标按 cwd 解析后查真实路径：临时目录与新文件都放行，既有文件照旧拦。
		const resolved = isAbsolute(target) ? target : resolve(cwd, target);
		if (tmpDirs.some((dir) => underDir(resolved, dir))) continue;
		if (!exists(resolved)) continue;
		return { kind, snippet };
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
