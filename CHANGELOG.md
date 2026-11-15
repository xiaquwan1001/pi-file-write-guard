# Changelog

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
