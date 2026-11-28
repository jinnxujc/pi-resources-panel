# pi-resources-panel

常驻面板，实时展示当前 Pi 会话「已加载」的资源。

```
提示词  /review、/commit …
技能    左：技能名      右：调用次数（0× / 3×）
MCP     docs ✓ 3 tools · stdio / jira ✗ 0 tools · http
上下文  AGENTS.md / CLAUDE.md（含祖先目录，带大小）
系统    SYSTEM.md / APPEND_SYSTEM.md，并显示提示词总字符数与段数
工具    当前激活的工具名，右侧标注来源（builtin / extension / mcp:xxx）
扩展    当前加载的 extension：user / project / package / cli
```

所有分区都是同一套列线：**名称左对齐，说明右对齐**，说明不会再折到下一行。

## 键盘

| 操作 | 效果 |
| --- | --- |
| 输入框为空时按 `←` | 焦点切到面板 |
| `↑` `↓`（或 `k` `j`） | 在面板里移动 |
| `⏎` | 打开详情浮层（路径、大小、工具列表、token 账本……） |
| `esc` / `→` | 回到输入框 |

面板接管键盘时，其他按键会直接把焦点让回输入框，不会吞掉你正在打的内容。

## 技能缓存：build 用 token，用的时候不用 token

第一次调用技能（`/skill:name` 或模型自己 `read` `SKILL.md`）会正常把完整指令注入上下文，
并把这次注入的 token 成本记在面板上。同一个会话里再调用，只发一条指针（≈30 token）：

```
[skill:ego-browser] 已在本次会话完整加载（~/.pi/agent/skills/ego-browser/SKILL.md），
为省 token 不再重复注入。按上文已加载的指令继续执行。本次请求：open a page
```

- 重复 `read` 已经读过的 `SKILL.md`：结果换成一条缓存指针，不再重复返回全文。
- 带 `offset` / `limit` 的精确重读不受影响，那是你在点名看原文。
- 会话被压缩（compaction）后缓存自动失效，下一次调用重新注入完整指令。

统计存在 `<agentDir>/resources-panel-stats.json`，`/panel reset` 清零。

## 命令

| 命令 | 作用 |
| --- | --- |
| `/panel` | 查看当前模式、扩展数、技能数 |
| `/panel dock` | 终端最左侧全高竖栏，右侧仍是完整对话 + 输入（默认，需 fullscreen 模式） |
| `/panel rail` | 只占编辑器左侧（regular 模式可用） |
| `/panel widget` | 编辑器上方全宽常驻块（最保守） |
| `/panel off` | 关闭 |
| `/panel refresh` | 立即重扫 |
| `/panel width` | 查看当前栏宽 |
| `/panel width 36` | 设置栏宽（16–48 列，默认 32） |
| `/panel reset` | 清空技能调用次数与节省统计 |

模式与栏宽保存在 `<agentDir>/resources-panel.json`，重启后保持。

## 安装

```bash
# 从 git
pi install git:github.com/<you>/pi-resources-panel

# 从本地目录（开发时用，不复制、直接使用）
pi install ~/dev/pi-resources-panel
```

安装后重开 Pi，或在会话内执行 `/reload`。

## 更新

```bash
git pull                      # 本地路径安装时
pi update --extensions        # git / npm 安装时
```

然后 `/reload`。

## 依赖

只依赖 Pi 宿主提供的 `@earendil-works/pi-coding-agent` 与 `@earendil-works/pi-tui`（已声明为 peerDependencies），没有第三方运行时依赖，不会额外安装任何包。

## 注意

不要再把同一份文件放到 `~/.pi/agent/extensions/resources-panel.ts`，否则会和本包重复加载、两个面板抢同一个 widget key。
