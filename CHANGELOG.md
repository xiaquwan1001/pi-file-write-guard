# Changelog

## 0.3.0 (2026-11-23)

- `bash_mutation` gate: recognise file-mutating bash shapes (`>`, `>>`, heredoc redirect, `sed -i`,
  `perl -i`, `tee`, `dd of=`, `truncate`) and mark them. This is the bypass path that made the write/
  edit gates movable: the same bytes via bash got neither the reviewable diff nor any gate. Defaults
  to `warn` (notify and run); set `codes.bash_mutation: "block"` to stop them, with the usual
  third-identical-attempt release so nothing deadlocks. Read-only forms (`sed -n`, `2>&1`,
  `/dev/null`) are not flagged. Detection lives in the pure module `src/bashgate.ts`.

## 0.2.0 (2026-11-23)

Fixes the "only wanted to change three lines, got blocked anyway" friction. Three of the four changes
are behaviour defaults; the old behaviour is still reachable through config.

- `edit` is no longer gated by `not_read` / `modified_since_read`. pi's `edit` re-reads the file and
  requires a unique `oldText` match, so the gate protected nothing and cost a round trip; the block
  message used to advertise `edit` as the escape hatch while blocking it too. Restore with
  `readGateTools: ["write", "edit"]`.
- `not_read` is now self-evidencing: an unread overwrite that keeps at least `keepRatio` (default 0.5)
  of the file's distinct non-blank lines is allowed, because reproducing those lines proves the model
  knew them. A blind clobber and a path typo still block. Tune with `keepRatio`.
- Per-gate severity via `codes: { not_read | modified_since_read | truncated_write } = block | warn | off`;
  `off` skips the gate's file I/O and hashing too. `requireRead` / `checkStaleness` remain as aliases
  and an explicit `codes` key wins over them.
- Block messages rewritten: the `not_read` text no longer points at a gate that blocks `edit`, and it
  reports the measured survival ratio.

## 0.1.0 (2026-11-15)

- Published as `pi-file-write-guard` (`pi-write-guard` is blocked by an unrelated unpublished
  package on the registry).

- `truncated_write`: block writing back a truncated read (content-shape detection, no session state,
  survives resume/compaction).
- `not_read`: block overwriting an existing file that was never read in this session.
- `modified_since_read`: block writing a stale copy (mtime watermark + content hash, pure touch allowed).
- Read-state replay from the session branch on `session_start` / `session_tree` / `session_compact`.
- Escapes: third identical attempt released; tail read releases the first truncation block; re-read
  unlocks the other two. Blind identical retries stay blocked.
- Config via `<agent-dir>/extensions/write-guard.json` + project `.pi/write-guard.json`
  (`enabled`, `mode`, `requireRead`, `checkStaleness`, `exempt`).
- Own glob matcher whose `**` crosses dot-prefixed segments.
