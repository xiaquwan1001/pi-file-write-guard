# pi-file-write-guard

阻止 pi 的 agent 把「只看到一半的文件」写回去。

pi 内置 `read` 单次最多返回 **2000 行 / 50KB**（硬编码，无设置项），而内置 `write` 是**无任何前置检查**的整文件覆盖。于是最常见的

> 读全文 → 改一处 → 整文件写回

会静默删掉第 2000 行（或字节帽）之后的全部内容——那部分从未进过模型手里。同一处缺失的检查也让 agent 能覆盖它根本没读过的文件，或把旧拷贝写回去、覆盖掉别人后来的修改。

本扩展给内置 `write` / `edit` 补上这层防护（含 `codemode` 里嵌套的调用）。

```bash
pi install npm:pi-file-write-guard
```

## 拦什么

| code | 判据 | 防的是什么 |
| --- | --- | --- |
| `truncated_write` | 目标已存在、新内容更短，且与原文件**逐行同位置吻合**（整段前缀，或 ≤2% 位置不一致） | 写回截断内容、静默丢尾 |
| `not_read` | 目标已存在、**本会话没读过**，且新内容保留的既有行**低于 `keepRatio`** | 覆盖没看过的文件（路径写错、凭记忆重写配置） |
| `modified_since_read` | 文件 mtime 越过读水位且内容 hash 变了（纯 `touch` 放行） | 把用户/别的工具/上一轮的改动冲掉 |
| `bash_mutation` | `bash` 命令命中改写文件的形状（`>`、`>>`、heredoc 重定向、`sed -i`、`perl -i`、`tee`、`dd of=`、`truncate`） | 绕过受闸工具改文件：既没有可审的 diff，也逃过所有读态检查 |

**`bash_mutation` 默认 `warn`**：只通知、照常执行。信得过这份模式清单后在 `codes` 里改成 `"block"`；拦下来的文案永远给重发这条退路（第三次相同尝试放行），不会死锁。只读形式（`sed -n`、`2>&1`、`/dev/null`）不标记；重定向目标落在 `os.tmpdir()`/`$TMPDIR` 下、或目标本来就不存在（新建文件）也不标记——临时输出和新文件不可能覆盖别人的内容（与 `not_read` 同口径），非临时目录里的既有文件照旧标记。这两条放行都要求目标**能静态解析**：要由 shell 展开的目标（`~`、`$VAR`、反引号、glob 元字符）一律照标记，因为 `> ~/.bashrc`、`> $HOME/.bashrc` 写的是真实文件，而展开前解析出的路径永远不存在。任意 shell 是图灵完备的——这是常见误用形状的绊线，不是沙箱。

`truncated_write` 是纯内容形状判定，**不依赖会话状态**，所以 `resume`、`/tree`、压缩之后依然有效——这是它排第一的原因。

**读态类 gate 默认只管 `write`**（`readGateTools`）。pi 的 `edit` 每次都会重新读文件、且要求每个 `oldText` 唯一精确命中，所以一次成功的 edit 本身就是“模型看过这块内容”的证明，读到旧副本也只会在匹配失败时无害报错。拦 `edit` 的收益为 0，代价是一次完整往返。

**`not_read` 是自证判据**：没读文件却能把它的绝大多数既有行原样写出来，只说明模型本来就掌握这些内容，所以保留 ≥ `keepRatio`（默认 50%）既有**去重非空行**的覆盖直接放行；`/tmp/x` 被不相干内容冲掉、或路径写错，照旧拦。判据按行集合比较，与位置无关，重排/重排版不误伤。

**路径键取文件的 realpath**（路径不存在时退回原样）：软链、`./` 写法、以及在大小写不敏感文件系统（APFS/NTFS）上的 `Foo.ts` / `foo.ts` 都落在同一个键上，所以用一种写法读过、用另一种写法写不会绕过 `not_read`。

拦截文案里带恢复路径，末行是便于脚本匹配的 `(write-guard: <code>)`。

## 逃逸口（不会死锁，但盲重发不放过）

- **第三次放行**：同一 `code + 路径 + 内容` 的第三次尝试直接放行；盲目原样重发一次仍被拦。
- **读过要丢的部分**：`truncated_write` 下，做过 `offset ≥ 新内容最后一行` 的定位读，首次就放行。
- **读了就解锁**：`not_read` 读一次即解；`modified_since_read` 重读一次即解。
- **小改用 `edit`**：`edit` 完全不受读态 gate 约束——逃出 `not_read` 最便宜的方式就是定点替换，而不是整文件重写。
- **resume 回放**：`session_start` / `session_tree` / `session_compact` 从会话分支重建读态（只读结构化字段；水位取 toolResult 时间戳，偏向不误拦）。

## 配置

全局 `<agent-dir>/extensions/write-guard.json`（默认 `~/.pi/agent/extensions/write-guard.json`）与项目 `<cwd>/.pi/write-guard.json` 深合并，项目优先；坏 JSON 回落默认值。两份文件按 mtime 重读（最多 1 次/秒），所以改配置不必 `/reload`；`session_start`、`/tree`、压缩时立即重读。

```json
{
  "enabled": true,
  "mode": "block",
  "codes": { "not_read": "block", "modified_since_read": "block", "truncated_write": "block" },
  "readGateTools": ["write"],
  "keepRatio": 0.5,
  "exempt": ["**/generated/**", "/var/log/**"]
}
```

| 键 | 默认 | 含义 |
| --- | --- | --- |
| `enabled` | `true` | 整体关掉 |
| `mode` | `"block"` | `"warn"` 把所有 gate 降级为通知（迁移期） |
| `codes` | 除 `bash_mutation: "warn"` 外全 `"block"` | 单 gate 严重度：`block` / `warn` / `off`（off 连计算都跳过） |
| `readGateTools` | `["write"]` | 读态 gate 作用在哪些工具上；要严格老行为就加 `"edit"` |
| `keepRatio` | `0.5` | 超过这个既有行保留率，未读覆盖视为自证、放行 |
| `requireRead` | `true` | 旧别名：`false` 等价 `codes.not_read: "off"` |
| `checkStaleness` | `true` | 旧别名：`false` 等价 `codes.modified_since_read: "off"` |
| `exempt` | `[]` | 绝对路径 glob；相对模式自动锚定为 `**/<pattern>` |

显式写了 `codes` 里的键，一律盖过旧布尔量。

glob 由本包自实现（`src/glob.ts`），刻意不用 `node:path.matchesGlob`：后者不让 `**` 跨点号开头的路径段，`**/generated/**` 在 `~/.cache` 下会静默失效。

## 边界

- 只覆盖内置 `write` / `edit`；`bash` 重定向、MCP 与其它扩展的文件工具不经过这里。特别是**用 `bash`（`cat` / `sed -n`）看文件不算“读过”**，这是 `not_read` 绝大多数误报的来源，也是它让位给“保留率自证”而不是死等一次 `read` 的原因。
- 二进制（含 NUL）、>32MB 的文件跳过。
- 内容 hash 只对 `write` 与 ≤1MB 的完整读记录；`edit` 不记，所以 edit 后紧接着 write 同一文件只能靠 mtime 相等放行。
- 有意取舍：截断判据看内容形状，所以「截断读之后写一份完全不同的内容」放行（读态判据会误拦），「在截断视图上追加」也不拦。

## 开发

```bash
npm install
npm run check     # tsc --noEmit + vitest
npm run pack:check
```

结构：`extensions/write-guard.ts` 接 pi 事件；`src/` 是纯决策层（`config`、`glob`、`shape`、`readstate`、`replay`）；`test/` 覆盖每条规则与端到端处理器行为。

发布：手工 `npm publish`（从 tag 的提交）。见 `CHANGELOG.md`。

## 许可

MIT
