import { describe, expect, it } from "vitest";
import { analyzeShrink, buildTruncationReason } from "../src/shape.ts";

const longFile = Array.from({ length: 2500 }, (_, i) => `line ${i + 1}`).join("\n");
const truncated = longFile.split("\n").slice(0, 2000).join("\n");

describe("truncation write-back shape", () => {
	it("detects an exact prefix", () => {
		expect(analyzeShrink(longFile, truncated).kind).toBe("prefix");
	});

	it("detects an edit inside a truncated view", () => {
		const lines = truncated.split("\n");
		lines[10] = "edited";
		expect(analyzeShrink(longFile, lines.join("\n")).kind).toBe("aligned");
	});

	it("does not flag legitimate content", () => {
		expect(analyzeShrink(longFile, `${longFile}\nnew tail`).kind).toBe("none");
		expect(analyzeShrink(longFile, longFile.replace("line 5", "LINE 5")).kind).toBe("none");
		const condensed = Array.from({ length: 1800 }, (_, i) => `rewritten ${i + 1}`).join("\n");
		expect(analyzeShrink(longFile, condensed).kind).toBe("none");
	});

	it("explains the recovery paths in the block reason", () => {
		const analysis = analyzeShrink(longFile, truncated);
		const reason = buildTruncationReason("big.txt", analysis);
		expect(reason).toContain("500 line(s) short");
		expect(reason).toContain("offset=2001");
		expect(reason.trimEnd().endsWith("(write-guard: truncated_write)")).toBe(true);
	});
});
