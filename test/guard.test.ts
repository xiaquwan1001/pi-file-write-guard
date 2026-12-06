/**
 * End-to-end behaviour of the guard through its real `tool_call` / `tool_result` handlers.
 * One scenario per test, each with its own temp workspace and a fresh session_start (which is
 * also what resets the cached config).
 */

import { mkdirSync, mkdtempSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import register from "../extensions/write-guard.ts";
import { ctxFor, mount } from "./harness.ts";

const LINES = Array.from({ length: 2500 }, (_, i) => `file line ${i + 1}`);
const ALL = `${LINES.join("\n")}\n`;
const HEAD2000 = `${LINES.slice(0, 2000).join("\n")}\n`;
const SMALL = "one\ntwo\nthree\n";

const { fire } = mount(register);
let dir = "";

const bootstrap = (cwd: string, branch: unknown[] = []) => fire("session_start", { reason: "startup" }, ctxFor(cwd, branch));
const call = (name: string, input: unknown) => fire("tool_call", { toolName: name, input }, ctxFor(dir));
const result = (name: string, input: unknown, extra: Record<string, unknown> = {}) =>
	fire("tool_result", { toolName: name, input, isError: false, details: undefined, ...extra }, ctxFor(dir));

function newWorkspace(): string {
	dir = mkdtempSync(join(tmpdir(), "write-guard-"));
	return dir;
}

beforeEach(() => {
	newWorkspace();
});

// Must stay first in this file: the notice is once per process, and any earlier read result without
// `details.truncation` would consume it.
describe("diagnostics surface", () => {
	it("reports the missing details.truncation through ui.notify, never raw stderr", async () => {
		const file = join(dir, "big.txt");
		writeFileSync(file, ALL);
		const notes: string[] = [];
		const stderr = vi.spyOn(console, "error").mockImplementation(() => {});
		await bootstrap(dir);
		await fire("tool_result", { toolName: "read", input: { path: file }, isError: false, details: undefined }, ctxFor(dir, [], notes));

		expect(notes.join("\n")).toContain("截断");
		expect(stderr).not.toHaveBeenCalled();
		stderr.mockRestore();
	});
});

describe("truncation write-back", () => {
	it("blocks a truncated read written back, blocks a blind retry, releases the third attempt", async () => {
		const file = join(dir, "big.txt");
		writeFileSync(file, ALL);
		await bootstrap(dir);
		await result("read", { path: file });

		const first = await call("write", { path: file, content: HEAD2000 });
		expect(first).toMatchObject({ block: true });
		expect((first as { reason: string }).reason).toContain("truncated_write");
		expect(readFileSync(file, "utf8")).toBe(ALL);

		expect(await call("write", { path: file, content: HEAD2000 })).toMatchObject({ block: true });
		expect(await call("write", { path: file, content: HEAD2000 })).toBeUndefined();
	});

	it("releases the first attempt when the model already read the part it is dropping", async () => {
		const file = join(dir, "big.txt");
		writeFileSync(file, ALL);
		await bootstrap(dir);
		await result("read", { path: file });
		await result("read", { path: file, offset: 2001 });

		expect(await call("write", { path: file, content: HEAD2000 })).toBeUndefined();
	});

	it("does not flag a genuine rewrite after a truncated read", async () => {
		const file = join(dir, "big.txt");
		writeFileSync(file, ALL);
		await bootstrap(dir);
		await result("read", { path: file });
		const rewritten = `${Array.from({ length: 300 }, (_, i) => `rewritten ${i + 1}`).join("\n")}\n`;

		expect(await call("write", { path: file, content: rewritten })).toBeUndefined();
	});
});

describe("read-before-write", () => {
	it("blocks an overwrite of a file that was never read, then allows it after a read", async () => {
		const file = join(dir, "cfg.txt");
		writeFileSync(file, SMALL);
		await bootstrap(dir);

		// Keeps only one of the three existing lines, so it is a blind clobber, not a small change.
		const blocked = await call("write", { path: file, content: "ONE\ntwo-and-a-half\nother\n" });
		expect(blocked).toMatchObject({ block: true });
		expect((blocked as { reason: string }).reason).toContain("not_read");

		await result("read", { path: file });
		expect(await call("write", { path: file, content: "ONE\ntwo-and-a-half\nother\n" })).toBeUndefined();
	});

	it("does not gate edit: pi's edit already re-reads the file and requires a unique oldText match", async () => {
		const file = join(dir, "code.ts");
		writeFileSync(file, "const a = 1;\n");
		await bootstrap(dir);

		expect(await call("edit", { path: file, edits: [{ oldText: "1", newText: "2" }] })).toBeUndefined();
	});

	it("does not gate edit even when the file moved on after it was read", async () => {
		const file = join(dir, "stale.ts");
		writeFileSync(file, "const a = 1;\n");
		await bootstrap(dir);
		await result("read", { path: file });
		writeFileSync(file, "const a = 1; // touched\n");
		const later = new Date(Date.now() + 5000);
		utimesSync(file, later, later);

		expect(await call("edit", { path: file, edits: [{ oldText: "1", newText: "2" }] })).toBeUndefined();
	});

	it("allows a small change written through write when it keeps the file's content", async () => {
		const file = join(dir, "small-change.ts");
		writeFileSync(file, SMALL);
		await bootstrap(dir);

		// Never read in this session, but the new content reproduces what is there: self-evidencing.
		expect(await call("write", { path: file, content: "one\ntwo!\nthree\n" })).toBeUndefined();
	});

	it("still blocks a blind clobber that keeps nothing", async () => {
		const file = join(dir, "victim.sh");
		writeFileSync(file, "#!/bin/sh\necho one\necho two\necho three\n");
		await bootstrap(dir);

		const blocked = await call("write", { path: file, content: "totally\ndifferent\n" });
		expect(blocked).toMatchObject({ block: true });
		expect((blocked as { reason: string }).reason).toContain("not_read");
	});
});

describe("staleness", () => {
	it("blocks a write based on a stale read, allows it after re-reading", async () => {
		const file = join(dir, "doc.md");
		writeFileSync(file, SMALL);
		await bootstrap(dir);
		await result("read", { path: file });

		writeFileSync(file, `${SMALL}external\n`);
		const bumped = new Date(Date.now() + 5000);
		utimesSync(file, bumped, bumped);

		const blocked = await call("write", { path: file, content: SMALL });
		expect(blocked).toMatchObject({ block: true });
		expect((blocked as { reason: string }).reason).toContain("modified_since_read");

		await result("read", { path: file });
		expect(await call("write", { path: file, content: SMALL })).toBeUndefined();
	});

	it("allows a pure touch (mtime moved, content identical)", async () => {
		const file = join(dir, "touched.txt");
		writeFileSync(file, SMALL);
		await bootstrap(dir);
		// Only a read the host *reported* as untruncated may claim a full view (and record a content hash).
		await result("read", { path: file }, { details: { truncation: { truncated: false } } });

		const later = new Date(Date.now() + 5000);
		utimesSync(file, later, later);
		expect(await call("write", { path: file, content: "one\ntwo!\nthree\n" })).toBeUndefined();
	});

	it("fails closed when the read result carries no truncation details", async () => {
		const file = join(dir, "unproven.txt");
		writeFileSync(file, SMALL);
		await bootstrap(dir);
		// Synthesised read result without `details`: the contract does not promise the field, so the guard
		// must not treat it as "the model saw the whole file".
		await result("read", { path: file });

		const later = new Date(Date.now() + 5000);
		utimesSync(file, later, later);
		const blocked = await call("write", { path: file, content: "one\ntwo!\nthree\n" });
		expect(blocked).toMatchObject({ block: true });
		expect((blocked as { reason: string }).reason).toContain("modified_since_read");
	});

	it("still blocks not_read for a file that only has an unread-path history", async () => {
		const read = join(dir, "read.txt");
		const write = join(dir, "never-read.txt");
		writeFileSync(read, SMALL);
		writeFileSync(write, SMALL);
		await bootstrap(dir);
		await result("read", { path: read });

		const blocked = await call("write", { path: write, content: "ONE\ntwo-and-a-half\nother\n" });
		expect(blocked).toMatchObject({ block: true });
		expect((blocked as { reason: string }).reason).toContain("not_read");
	});
});

describe("scope and escapes", () => {
	it("allows new files and skips binaries", async () => {
		await bootstrap(dir);
		expect(await call("write", { path: join(dir, "fresh.txt"), content: "new\n" })).toBeUndefined();

		const binary = join(dir, "blob.bin");
		writeFileSync(binary, Buffer.from([0x00, 0x01, 0x02]));
		expect(await call("write", { path: binary, content: "x" })).toBeUndefined();
	});

	it("counts the guard's own writes as reads, so a second write is not blocked", async () => {
		const file = join(dir, "own.txt");
		writeFileSync(file, "start\n");
		await bootstrap(dir);
		await result("read", { path: file });
		expect(await call("write", { path: file, content: "rewritten\n" })).toBeUndefined();
		await result("write", { path: file, content: "rewritten\n" });
		expect(await call("write", { path: file, content: "rewritten twice\n" })).toBeUndefined();
	});

	it("replays branch read state on session_start (no not_read after resume)", async () => {
		const file = join(dir, "resumed.txt");
		writeFileSync(file, "hello\n");
		// A resumed session reads a file that has not changed since: mtime predates the read entry.
		const old = new Date(Date.now() - 120_000);
		utimesSync(file, old, old);
		const readAt = new Date(Date.now() - 60_000).toISOString();
		const branch = [
			{ type: "message", timestamp: readAt, message: { role: "assistant", content: [{ type: "toolCall", id: "c1", name: "read", arguments: { path: "resumed.txt" } }] } },
			{ type: "message", timestamp: readAt, message: { role: "toolResult", toolCallId: "c1", toolName: "read" } },
		];
		await bootstrap(dir, branch);
		expect(await call("write", { path: file, content: "hello!\n" })).toBeUndefined();
	});

	it("respects exempt globs, warn mode and enabled:false", async () => {
		const generated = join(dir, ".cache", "generated");
		mkdirSync(generated, { recursive: true });
		const generatedFile = join(generated, "a.ts");
		writeFileSync(generatedFile, "generated\n");
		mkdirSync(join(dir, ".pi"), { recursive: true });
		const configPath = join(dir, ".pi", "write-guard.json");

		writeFileSync(configPath, JSON.stringify({ exempt: ["**/generated/**"] }));
		await bootstrap(dir);
		expect(await call("write", { path: generatedFile, content: "x\n" })).toBeUndefined();

		const other = join(dir, "warned.txt");
		writeFileSync(other, "a\n");
		writeFileSync(configPath, JSON.stringify({ mode: "warn" }));
		await bootstrap(dir);
		expect(await call("write", { path: other, content: "b\n" })).toBeUndefined();

		writeFileSync(configPath, JSON.stringify({ enabled: false }));
		await bootstrap(dir);
		expect(await call("write", { path: other, content: "c\n" })).toBeUndefined();
	});

	it("honours per-gate severity: not_read off leaves staleness armed", async () => {
		const file = join(dir, "per-code.txt");
		writeFileSync(file, SMALL);
		mkdirSync(join(dir, ".pi"), { recursive: true });
		const configPath = join(dir, ".pi", "write-guard.json");
		writeFileSync(configPath, JSON.stringify({ codes: { not_read: "off" } }));
		await bootstrap(dir);

		// not_read is off, so an unread blind clobber passes...
		expect(await call("write", { path: file, content: "totally\ndifferent\n" })).toBeUndefined();

		// ...but staleness still fires for a file read before an external change.
		writeFileSync(file, SMALL);
		await result("read", { path: file });
		writeFileSync(file, `${SMALL}external\n`);
		const bumped = new Date(Date.now() + 5000);
		utimesSync(file, bumped, bumped);
		const blocked = await call("write", { path: file, content: SMALL });
		expect((blocked as { reason: string }).reason).toContain("modified_since_read");
	});

	it("honours codes.not_read: warn (notifies, still writes)", async () => {
		const file = join(dir, "warned-code.txt");
		writeFileSync(file, "alpha\nbeta\n");
		mkdirSync(join(dir, ".pi"), { recursive: true });
		writeFileSync(join(dir, ".pi", "write-guard.json"), JSON.stringify({ codes: { not_read: "warn" } }));
		await bootstrap(dir);

		expect(await call("write", { path: file, content: "gamma\ndelta\n" })).toBeUndefined();
	});

	it("marks bash file mutations (warn by default), and can block them per config", async () => {
		const file = join(dir, "out.txt");
		writeFileSync(file, "keep\n");
		await bootstrap(dir);

		// Default severity for bash_mutation is warn: notify, still run.
		expect(await call("bash", { command: `echo x > ${file}` })).toBeUndefined();
		expect(readFileSync(file, "utf8")).toBe("keep\n");

		// Flipping the gate to block stops the same command.
		mkdirSync(join(dir, ".pi"), { recursive: true });
		const configPath = join(dir, ".pi", "write-guard.json");
		writeFileSync(configPath, JSON.stringify({ codes: { bash_mutation: "block" } }));
		await bootstrap(dir);
		const blocked = await call("bash", { command: `echo x > ${file}` });
		expect(blocked).toMatchObject({ block: true });
		expect((blocked as { reason: string }).reason).toContain("bash_mutation");
		expect(readFileSync(file, "utf8")).toBe("keep\n");
	});

	it("never touches files itself and passes other tools through", async () => {
		const file = join(dir, "untouched.txt");
		writeFileSync(file, "keep\n");
		await bootstrap(dir);
		expect(await call("read", { path: file })).toBeUndefined();
		expect(await call("bash", { command: "true" })).toBeUndefined();
		expect(readFileSync(file, "utf8")).toBe("keep\n");
	});
});
