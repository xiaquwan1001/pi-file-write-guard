import { describe, expect, it } from "vitest";
import { globToRegExp, matchesAnyGlob } from "../src/glob.ts";

describe("glob matcher", () => {
	// The community implementation this was compared against uses node:path.matchesGlob, whose `**`
	// refuses to cross dot-prefixed segments, so `**/generated/**` silently fails under `~/.cache`.
	it("lets ** cross dot directories", () => {
		expect(matchesAnyGlob("/home/u/.cache/x/generated/a.ts", ["**/generated/**"])).toBe(true);
		expect(matchesAnyGlob("/home/u/.config/x/vendor/b.js", ["**/vendor/**"])).toBe(true);
	});

	it("anchors relative patterns anywhere in the tree", () => {
		expect(matchesAnyGlob("/repo/generated/a.ts", ["generated/**"])).toBe(true);
		expect(matchesAnyGlob("/repo/a.lock", ["*.lock"])).toBe(true);
		expect(matchesAnyGlob("/repo/src/a.ts", ["generated/**"])).toBe(false);
	});

	it("keeps absolute patterns absolute", () => {
		expect(matchesAnyGlob("/repo/generated/a.ts", ["/tmp/**"])).toBe(false);
		expect(matchesAnyGlob("/tmp/x/a.ts", ["/tmp/**"])).toBe(true);
	});

	it("compiles the documented syntax", () => {
		expect(globToRegExp("**/a/**").test("/x/a/y/z")).toBe(true);
		expect(globToRegExp("**/a").test("/a")).toBe(true);
		expect(globToRegExp("a/?/c").test("/a/b/c")).toBe(true);
		expect(globToRegExp("a/*/c").test("/a/b/d/c")).toBe(false);
	});

	it("ignores blank and malformed patterns", () => {
		expect(matchesAnyGlob("/a/b", ["", "   "])).toBe(false);
	});
});
