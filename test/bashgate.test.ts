import { describe, expect, it } from "vitest";
import { detectBashMutation } from "../src/bashgate.ts";

describe("bash mutation detection", () => {
	it("flags in-place editors", () => {
		expect(detectBashMutation("sed -i 's/a/b/' f.txt")?.kind).toBe("sed_inplace");
		expect(detectBashMutation("sed -i.bak 's/a/b/' f.txt")?.kind).toBe("sed_inplace");
		expect(detectBashMutation("perl -i -pe 's/a/b/' f.txt")?.kind).toBe("perl_inplace");
		expect(detectBashMutation("cd /tmp && sed --in-place s/1/2/ x.conf")?.kind).toBe("sed_inplace");
	});

	it("flags redirections but not fd dups or /dev targets", () => {
		expect(detectBashMutation("echo hi > out.txt")?.kind).toBe("redirect");
		expect(detectBashMutation("grep x f >> log")?.kind).toBe("append_redirect");
		expect(detectBashMutation("cat <<'EOF' > conf.ini")).toMatchObject({ kind: "redirect" });
		expect(detectBashMutation("python3 gen.py > out 2>&1")?.kind).toBe("redirect");
		expect(detectBashMutation("cmd > /dev/null 2>&1")).toBeUndefined();
		expect(detectBashMutation("ls; cat f 2>&1")).toBeUndefined();
	});

	it("flags tee, dd and truncate", () => {
		expect(detectBashMutation("make | tee build.log")?.kind).toBe("tee");
		expect(detectBashMutation("dd if=img of=/dev/sdb")?.kind).toBe("dd_of");
		expect(detectBashMutation("truncate -s 0 huge.log")?.kind).toBe("truncate");
	});

	it("leaves read-only and unrelated commands alone", () => {
		expect(detectBashMutation("sed -n '10,20p' big.txt")).toBeUndefined();
		expect(detectBashMutation("grep -rn foo src/")).toBeUndefined();
		expect(detectBashMutation("npm test")).toBeUndefined();
		expect(detectBashMutation("wc -l notes.md")).toBeUndefined();
		// Legitimate writers invoked as programs are out of scope: they run builds, installs etc.
		expect(detectBashMutation("npm run build")).toBeUndefined();
		expect(detectBashMutation("echo hi | sed 's/h/H/'")).toBeUndefined();
	});

	// 2026-12-05 审计：`>` 出现在引号里不是重定向，但旧实现按整串正则匹配，把它们全判成文件变异。
	it("ignores redirection-looking text inside quotes", () => {
		expect(detectBashMutation('git commit -m "fix: a > b"')).toBeUndefined();
		expect(detectBashMutation('echo "SELECT * FROM x > 3"')).toBeUndefined();
		expect(detectBashMutation('rg "foo>bar" src/')).toBeUndefined();
		expect(detectBashMutation('grep -c x file || echo "a>b"')).toBeUndefined();
		expect(detectBashMutation("cut -d'>' -f1 x")).toBeUndefined();
		expect(detectBashMutation(`python3 - <<'PY'\nprint("a > b")\nPY`)).toBeUndefined();
	});

	it("still flags real redirections that sit next to quoted text", () => {
		expect(detectBashMutation('git commit -m "a > b" && echo done > /tmp/out.txt')?.kind).toBe("redirect");
		expect(detectBashMutation(`python3 -c 'print(1)' > out.txt`)?.kind).toBe("redirect");
		// heredoc 正文里的重定向不算，但 heredoc 自己的 `> target` 算
		expect(detectBashMutation(`cat <<'EOF' > conf.ini\nkey = a > b\nEOF`)?.kind).toBe("redirect");
	});

	it("snippet stays readable when the match sits after quoted text", () => {
		const hit = detectBashMutation('echo "a > b" > real.txt');
		expect(hit?.kind).toBe("redirect");
		expect(hit?.snippet).toBe("> real.txt");
	});
});
