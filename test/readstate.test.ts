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
