# Changelog

## 0.3.3 — 2026-12-05

- **诊断不再往 stderr 裸写**（实机反馈：「warning 跑到输入框那一栏」）。pi 的 TUI 不接管
  `console`/`stderr`，所以 `console.error` 会直接把文字盖在 Working 状态行/输入区上；截图上那行
  `[write-guard] read result carries no details.truncation …` 就是这么来的。
  现在统一走 `diag()`：`PI_WRITE_GUARD_LOG=<file>` 落文件、或 `PI_WRITE_GUARD_DEBUG=1`（且没设文件）
  才走 stderr；用户可见的提示一律 `ctx.ui.notify`（pi 渲染在聊天流里）。
  `read` 结果缺 `details.truncation` 的那条一次性提示改成了 `info` 通知。
- 测试：`test/guard.test.ts` 新增一格（通知走 `ui.notify`、`console.error` 零调用）。

## 0.3.2 — 2026-12-05

- **响亮失败（fail-closed）**：`read` 结果没带 `details.truncation` 时按「截断」而不是「看过全文」处理。
  谁会看到：只有「`read` 之后文件又被改过、然后再 `write`」这一种情形——现在会被 `modified_since_read` 拦下来
  （此前放行，可能悄悄回退别人的修改）；首次发生时另报一行 stderr 说明原因。同一规则现在只有 `src/readkind.ts` 一份。

## 0.3.1 — 2026-12-05

- **bash_mutation 不再对引号里的 `>` 误报**：匹配前先把单/双引号正文与 heredoc 正文抹成等长空格
  （`maskQuoted`），所以 `git commit -m "fix: a > b"`、`rg "foo>bar" src/`、
  `echo "SELECT * FROM x > 3"` 不再被判成文件变异（默认 warn 也不该有这噪声；设成 block 时会拦正常命令）。
  真正的重定向照旧命中（包括紧跟在引号段后面的 `> real.txt`、以及 heredoc 自己的 `> conf.ini`），
  snippet 仍从原文切片，可读。
- `BashMutation.kind` 联合类型里重复的 `"tee"` 去掉。
- 测试 4 → 7 条（引号误报的阴性/阳性各一组）。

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
