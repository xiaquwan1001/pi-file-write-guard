/**
 * The read-kind rule itself: `details` is `unknown` in the extension contract, so anything short of an
 * explicit `truncation.truncated: false` must not be read as "the model saw the whole file".
 */

import { describe, expect, it } from "vitest";
import { readKindOf, truncationReported } from "../src/readkind.ts";

describe("readKindOf", () => {
	it("reports the host's truncation verdict when there is one", () => {
		expect(readKindOf({}, { truncation: { truncated: true } })).toBe("truncated");
		expect(readKindOf({}, { truncation: { truncated: false } })).toBe("full");
	});

	it("calls an untruncated slice ranged, not full", () => {
		expect(readKindOf({ offset: 10 }, { truncation: { truncated: false } })).toBe("ranged");
		expect(readKindOf({ limit: 20 }, { truncation: { truncated: false } })).toBe("ranged");
	});

	it("pinned: truncated === false with offset/limit is ranged, not full", () => {
		expect(readKindOf({ offset: 10 }, { truncation: { truncated: false } })).toBe("ranged");
	});

	it("pinned: an empty details object is truncated (contract-check C13)", () => {
		expect(readKindOf({}, {})).toBe("truncated");
	});

	it("falls back to truncated whenever the field is missing or unusable", () => {
		expect(readKindOf({}, undefined)).toBe("truncated");
		expect(readKindOf({}, {})).toBe("truncated");
		expect(readKindOf({}, { truncation: {} })).toBe("truncated");
		expect(readKindOf({}, { truncation: { truncated: "false" } })).toBe("truncated");
		expect(readKindOf({}, "full")).toBe("truncated");
		// A ranged read with no details is the same unknown, not a licence to overwrite.
		expect(readKindOf({ offset: 10 }, undefined)).toBe("truncated");
		expect(readKindOf({ offset: 10, limit: 5 }, {})).toBe("truncated");
	});
});

describe("truncationReported", () => {
	it("is true only when truncated is an actual boolean", () => {
		expect(truncationReported({ truncation: { truncated: false } })).toBe(true);
		expect(truncationReported({ truncation: { truncated: true } })).toBe(true);
		expect(truncationReported({ truncation: { truncated: 0 } })).toBe(false);
		expect(truncationReported({ truncation: null })).toBe(false);
		expect(truncationReported(undefined)).toBe(false);
	});
});
