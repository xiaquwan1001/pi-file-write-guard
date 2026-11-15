/**
 * Exempt glob matching for the write guard.
 *
 * Deliberately NOT node:path's `matchesGlob`: that matcher treats a leading dot as a hidden
 * segment and refuses to let `**` cross it, so `**\/generated/**` silently fails on
 * `/home/u/.cache/x/generated/a.ts`. The community extension this was compared against ships
 * exactly that bug (its own test fails for it). Here `**` crosses everything, dots included,
 * and the matcher is pure so it can be unit tested.
 *
 * Supported syntax: `*` (within one path segment), `?` (one non-separator char), `**`
 * (any number of segments, including none), literal text. No character classes, no braces.
 */

function escapeLiteral(char: string): string {
	return /[.*+?^${}()|[\]\\]/.test(char) ? `\\${char}` : char;
}

export function globToRegExp(pattern: string): RegExp {
	const normalized = pattern.split("\\").join("/");
	let source = "";
	for (let i = 0; i < normalized.length; i++) {
		const char = normalized.charAt(i);
		if (char === "*") {
			if (normalized[i + 1] === "*") {
				// `**/` may consume zero segments, so `**/a` matches both `a` and `x/y/a`.
				if (normalized[i + 2] === "/") {
					source += "(?:[^/]+/)*";
					i += 2;
				} else {
					source += ".*";
					i += 1;
				}
				continue;
			}
			source += "[^/]*";
			continue;
		}
		if (char === "?") {
			source += "[^/]";
			continue;
		}
		source += escapeLiteral(char);
	}
	// Patterns are anchored at the filesystem root, so an optional leading separator is accepted
	// from either the pattern or the subject.
	return new RegExp(`^/?${source}$`);
}

/**
 * Does `absolutePath` (forward-slash normalized) match any pattern?
 *
 * A relative pattern (`generated/**`, `*.lock`) is anchored as `**\/<pattern>` so it can match
 * anywhere below the tree; an absolute one is anchored at the root.
 */
export function matchesAnyGlob(absolutePath: string, patterns: readonly string[]): boolean {
	const path = absolutePath.split("\\").join("/");
	for (const pattern of patterns) {
		const normalized = pattern.trim();
		if (normalized.length === 0) continue;
		const anchored = normalized.startsWith("/") ? normalized : `**/${normalized}`;
		try {
			if (globToRegExp(anchored).test(path)) return true;
		} catch {
			// A malformed pattern must never widen or break the guard; just skip it.
		}
	}
	return false;
}
