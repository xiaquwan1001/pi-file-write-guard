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
| `not_read` | 目标已存在且**本会话没读过** | 覆盖没看过的文件（路径写错、凭记忆重写配置） |
| `modified_since_read` | 文件 mtime 越过读水位且内容 hash 变了（纯 `touch` 放行） | 把用户/别的工具/上一轮的改动冲掉 |

`truncated_write` 是纯内容形状判定，**不依赖会话状态**，所以 `resume`、`/tree`、压缩之后依然有效——这是它排第一的原因。

拦截文案里带恢复路径，末行是便于脚本匹配的 `(write-guard: <code>)`。

## 逃逸口（不会死锁，但盲重发不放过）

- **第三次放行**：同一 `code + 路径 + 内容` 的第三次尝试直接放行；盲目原样重发一次仍被拦。
- **读过要丢的部分**：`truncated_write` 下，做过 `offset ≥ 新内容最后一行` 的定位读，首次就放行。
- **读了就解锁**：`not_read` 读一次即解；`modified_since_read` 重读一次即解。
- **resume 回放**：`session_start` / `session_tree` / `session_compact` 从会话分支重建读态（只读结构化字段；水位取 toolResult 时间戳，偏向不误拦）。

## 配置

全局 `<agent-dir>/extensions/write-guard.json`（默认 `~/.pi/agent/extensions/write-guard.json`）与项目 `<cwd>/.pi/write-guard.json` 深合并，项目优先；坏 JSON 回落默认值。

```json
{
  "enabled": true,
  "mode": "block",
  "requireRead": true,
  "checkStaleness": true,
  "exempt": ["**/generated/**", "/var/log/**"]
}
```

| 键 | 默认 | 含义 |
| --- | --- | --- |
| `enabled` | `true` | 整体关掉 |
| `mode` | `"block"` | `"warn"` 只通知不拦（迁移期） |
| `requireRead` | `true` | 是否要求先读后写 |
| `checkStaleness` | `true` | 是否做读水位检查 |
| `exempt` | `[]` | 绝对路径 glob；相对模式自动锚定为 `**/<pattern>` |

glob 由本包自实现（`src/glob.ts`），刻意不用 `node:path.matchesGlob`：后者不让 `**` 跨点号开头的路径段，`**/generated/**` 在 `~/.cache` 下会静默失效。

## 边界

- 只覆盖内置 `write` / `edit`；`bash` 重定向、MCP 与其它扩展的文件工具不经过这里。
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
