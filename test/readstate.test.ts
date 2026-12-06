import { mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ReadStateTable, decideReadGate, hashText, normalizeKey } from "../src/readstate.ts";

const now = Date.now();
const entry = { kind: "full" as const, mtimeMs: now, sizeBytes: 10, contentHash: hashText("abc"), atSeq: 1 };
const base = {
	displayPath: "a.txt",
	currentMtimeMs: now,
	currentContentHash: undefined as string | undefined,
	requireRead: true,
	checkStaleness: true,
};

describe("read-before-write and staleness gate", () => {
	it("blocks an unread existing file", () => {
		expect(decideReadGate({ ...base, entry: undefined }).code).toBe("not_read");
	});

	it("honours requireRead / checkStaleness / new files", () => {
		expect(decideReadGate({ ...base, entry: undefined, requireRead: false }).action).toBe("allow");
		expect(decideReadGate({ ...base, entry: undefined, currentMtimeMs: undefined }).action).toBe("allow");
		expect(decideReadGate({ ...base, entry, currentMtimeMs: now + 1000, checkStaleness: false }).action).toBe("allow");
	});

	it("blocks a stale write but allows a pure touch", () => {
		expect(decideReadGate({ ...base, entry }).action).toBe("allow");
		expect(decideReadGate({ ...base, entry, currentMtimeMs: now + 1000 }).code).toBe("modified_since_read");
		expect(
			decideReadGate({ ...base, entry, currentMtimeMs: now + 1000, currentContentHash: entry.contentHash }).action,
		).toBe("allow");
	});

	it("normalises path keys per platform", () => {
		expect(normalizeKey("/a/b", "linux")).toBe("/a/b");
		expect(normalizeKey("C:\\Foo\\a.ts", "win32")).toBe("c:/foo/a.ts");
	});

	// 2026-12-06 审计 §2.5：只对 win32 小写化时，大小写不敏感 FS（APFS/NTFS）上 `Foo.ts` 读、`foo.ts`
	// 写会绕过 not_read。存在时用 realpath 归一，两条路径落在同一个键上。
	it("keys aliased paths to one entry through realpath", () => {
		const dir = mkdtempSync(join(tmpdir(), "write-guard-key-"));
		const real = join(dir, "real.txt");
		writeFileSync(real, "seed\n");
		const link = join(dir, "link.txt");
		symlinkSync(real, link);

		expect(normalizeKey(link)).toBe(normalizeKey(real));
		expect(normalizeKey(join(dir, ".", "real.txt"))).toBe(normalizeKey(real));

		// 阴性对照 1：不存在的路径没有可归一的真实名，退回原样（全平台一致，不能靠全局小写化「修好」）。
		expect(normalizeKey(join(dir, "Missing.ts"), "linux")).toBe(join(dir, "Missing.ts"));
		expect(normalizeKey(join(dir, "Missing.ts"), "linux")).not.toBe(normalizeKey(join(dir, "missing.ts"), "linux"));
		// 阴性对照 2：realpath 报告失败时也退回原样。
		expect(normalizeKey("/p/x.ts", "linux", () => undefined)).toBe("/p/x.ts");
	});

	it("bounds the table and tracks read offsets", () => {
		const table = new ReadStateTable(2);
		table.set("a", { kind: "full", mtimeMs: now, sizeBytes: 1 });
		table.set("b", { kind: "full", mtimeMs: now, sizeBytes: 1 });
		table.set("c", { kind: "full", mtimeMs: now, sizeBytes: 1 });
		expect(table.size).toBe(2);
		expect(table.get("a")).toBeUndefined();
		table.noteReadOffset("c", 2001);
		table.noteReadOffset("c", 10);
		expect(table.readOffsetOf("c")).toBe(2001);
	});
});
