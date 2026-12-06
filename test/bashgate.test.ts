import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { detectBashMutation } from "../src/bashgate.ts";

// 重定向的放行判据要看真实路径（审计 §2.6：临时目录 / 新文件），所以每个用例在自己的临时 cwd 里跑。
let cwd = "";
beforeEach(() => {
	cwd = mkdtempSync(join(tmpdir(), "write-guard-bash-"));
});

// 工作区本身就在 os.tmpdir() 下，默认判据会把它当临时目录；这里把「临时目录」挪到一个不会用到的子目录，
// 好让被测目标算「非临时目录里的已存在文件」。真正验默认值的那两条用例会显式不传 tmpDirs。
const NOT_TMP = join(tmpdir(), "write-guard-not-a-tmpdir");

/** 造一个「已存在、非临时目录」的目标文件，并返回它相对 cwd 的路径。 */
function existing(name: string): string {
	const path = join(cwd, name);
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, "");
	return name;
}

const detect = (command: string) => detectBashMutation(command, { cwd, tmpDirs: [NOT_TMP] });
const detectWithDefaults = (command: string) => detectBashMutation(command, { cwd });

describe("bash mutation detection", () => {
	it("flags in-place editors", () => {
		expect(detect("sed -i 's/a/b/' f.txt")?.kind).toBe("sed_inplace");
		expect(detect("sed -i.bak 's/a/b/' f.txt")?.kind).toBe("sed_inplace");
		expect(detect("perl -i -pe 's/a/b/' f.txt")?.kind).toBe("perl_inplace");
		expect(detect("cd /tmp && sed --in-place s/1/2/ x.conf")?.kind).toBe("sed_inplace");
	});

	it("flags redirections but not fd dups or /dev targets", () => {
		expect(detect(`echo hi > ${existing("out.txt")}`)?.kind).toBe("redirect");
		expect(detect(`grep x f >> ${existing("log")}`)?.kind).toBe("append_redirect");
		expect(detect(`cat <<'EOF' > ${existing("conf.ini")}`)).toMatchObject({ kind: "redirect" });
		expect(detect(`python3 gen.py > ${existing("out")} 2>&1`)?.kind).toBe("redirect");
		expect(detect("cmd > /dev/null 2>&1")).toBeUndefined();
		expect(detect("ls; cat f 2>&1")).toBeUndefined();
	});

	it("flags tee, dd and truncate", () => {
		expect(detect("make | tee build.log")?.kind).toBe("tee");
		expect(detect("dd if=img of=/dev/sdb")?.kind).toBe("dd_of");
		expect(detect("truncate -s 0 huge.log")?.kind).toBe("truncate");
	});

	it("leaves read-only and unrelated commands alone", () => {
		expect(detect("sed -n '10,20p' big.txt")).toBeUndefined();
		expect(detect("grep -rn foo src/")).toBeUndefined();
		expect(detect("npm test")).toBeUndefined();
		expect(detect("wc -l notes.md")).toBeUndefined();
		// Legitimate writers invoked as programs are out of scope: they run builds, installs etc.
		expect(detect("npm run build")).toBeUndefined();
		expect(detect("echo hi | sed 's/h/H/'")).toBeUndefined();
	});

	// 2026-12-05 审计：`>` 出现在引号里不是重定向，但旧实现按整串正则匹配，把它们全判成文件变异。
	it("ignores redirection-looking text inside quotes", () => {
		expect(detect('git commit -m "fix: a > b"')).toBeUndefined();
		expect(detect('echo "SELECT * FROM x > 3"')).toBeUndefined();
		expect(detect('rg "foo>bar" src/')).toBeUndefined();
		expect(detect('grep -c x file || echo "a>b"')).toBeUndefined();
		expect(detect("cut -d'>' -f1 x")).toBeUndefined();
		expect(detect(`python3 - <<'PY'\nprint("a > b")\nPY`)).toBeUndefined();
	});

	it("still flags real redirections that sit next to quoted text", () => {
		const real = existing("real.txt");
		expect(detect(`git commit -m "a > b" && echo done > ${existing("done.txt")}`)?.kind).toBe("redirect");
		expect(detect(`python3 -c 'print(1)' > ${existing("out.txt")}`)?.kind).toBe("redirect");
		// heredoc 正文里的重定向不算，但 heredoc 自己的 `> target` 算
		expect(detect(`cat <<'EOF' > ${real}\nkey = a > b\nEOF`)?.kind).toBe("redirect");
	});

	it("snippet stays readable when the match sits after quoted text", () => {
		const real = existing("real.txt");
		const hit = detect(`echo "a > b" > ${real}`);
		expect(hit?.kind).toBe("redirect");
		expect(hit?.snippet).toBe(`> ${real}`);
	});

	// 2026-12-06 审计 §2.6：`node bench.mjs > /tmp/x.log` 这类正常流程不该被 bash_mutation: block 拦。
	it("does not flag redirects into the temp dir", () => {
		expect(detectWithDefaults(`cmd > ${join(tmpdir(), "wg-scratch.log")}`)).toBeUndefined();
		// 目标已存在也一样放行：临时目录里的落盘不是绕门禁改仓库文件。
		const scratch = join(tmpdir(), "wg-scratch-existing.log");
		writeFileSync(scratch, "seed\n");
		expect(detectWithDefaults(`node bench.mjs > ${scratch}`)).toBeUndefined();
	});

	// 同口径的另一半：目标不存在 = 新建文件，不可能覆盖别人的内容（与 not_read 一致）。
	it("does not flag a redirect that creates a new file", () => {
		expect(detect("node bench.mjs > out.txt")).toBeUndefined();
		expect(detect(`cargo build > ${join(cwd, "logs", "build.log")} 2>&1`)).toBeUndefined();
		expect(detect("node bench.mjs >> out.txt")).toBeUndefined();
	});

	// 2026-12-06 复核 p1-2：“新文件不算变异”对带 `~`/`$VAR`/glob 的目标是安全回归：
	// 它们解析成 `<cwd>/~/…`（必然不存在）被整条放过，而 shell 会展开到一个可能属于别人的文件。
	it("flags redirect targets the shell must expand (~ / $VAR / glob)", () => {
		expect(detect("echo hi > ~/.bashrc")?.kind).toBe("redirect");
		expect(detect("echo hi >> ~/.bashrc")?.kind).toBe("append_redirect");
		expect(detect("echo hi > ~/.ssh/authorized_keys")?.kind).toBe("redirect");
		expect(detect("echo hi > $HOME/.bashrc")?.kind).toBe("redirect");
		expect(detect("echo hi > ${HOME}/.bashrc")?.kind).toBe("redirect");
		expect(detect("echo hi > $(mktemp)")?.kind).toBe("redirect");
		expect(detect("echo hi > `pwd`/x")?.kind).toBe("redirect");
		expect(detect("echo hi > *.json")?.kind).toBe("redirect");
		expect(detect("echo hi > src/?oo.ts")?.kind).toBe("redirect");
		expect(detect("echo hi > src/[ab].ts")?.kind).toBe("redirect");
		// 临时目录里的 glob 也一样：豁免要查真实路径，而这里根本不知道落点。
		expect(detectWithDefaults(`cmd > ${join(tmpdir(), "wg-*.log")}`)?.kind).toBe("redirect");
	});

	// 阴性对照：可静态解析的新文件与临时文件仍放行（否则上一条就等于关掉整个重定向判据）。
	it("keeps allowing statically resolvable new-file and temp-dir targets", () => {
		expect(detect("node bench.mjs > fresh-out.txt")).toBeUndefined();
		expect(detect("node bench.mjs >> fresh-out.txt")).toBeUndefined();
		expect(detectWithDefaults(`cmd > ${join(tmpdir(), "wg-l11-scratch.log")}`)).toBeUndefined();
	});

	// 阴性对照：非临时目录里已经存在的文件照旧检出，否则 §2.6 就变成了关掉整个重定向判据。
	it("still flags existing files outside the temp dir", () => {
		const tracked = existing("dist/app.js");
		expect(detect(`esbuild src.ts > ${tracked}`)?.kind).toBe("redirect");
		expect(detect(`echo x >> ${tracked}`)?.kind).toBe("append_redirect");
		// 绝对路径的目标也要查真实路径（相对 cwd 解析），不能因为写法不同就放过。
		expect(detect(`echo x > ${join(cwd, tracked)}`)?.kind).toBe("redirect");
	});
});
