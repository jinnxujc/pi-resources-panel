# pi-resources-panel

常驻面板，实时展示当前 Pi 会话「已加载」的资源。

```
Context     AGENTS.md / CLAUDE.md（含祖先目录，带大小）
Skills      一行一个技能，本次会话加载过的行首打 *，未加载的变暗；右侧不显示调用次数
MCP        已连接的打 *，右侧标 tools · 传输方式；未连接的变暗
Tools       当前激活的工具名，右侧标注来源（core / extension / mcp:xxx）
Extensions  当前加载的 extension（详情里看入口文件路径）
```

所有分区共用同一套列线：**名称左对齐，说明右对齐**，说明不会再折到下一行。
Skills 也是一行一个，只是没有右侧说明；调用次数只留在详情浮层的角标里。
行首 `*` 表示“本次会话已加载（Skills）/ 已连接（MCP）”，未加载项在这些分区里变暗；
`accent` 只用于导航光标 `▸`，状态不再靠主题色表达。

## 每个分区取什么

面板只列「当前会话真的加载了的东西」，不是把磁盘上所有同名文件都算进去：

| 分区 | 数据来源 |
| --- | --- |
| Context | `<agentDir>`、cwd 及**所有祖先目录**、`<cwd>/.pi` 下的 `AGENTS.override.md` / `AGENTS.md` / `CLAUDE.md` |
| Skills | `pi.getCommands()` 里 `source: "skill"` 的命令：`<agentDir>/skills/<name>/SKILL.md`、`.pi/skills/…`、包/设置里的 skills |
| MCP | `pi.getAllTools()` 里的 `mcp__<server>__*`（判断连通与工具数）+ `pi.getMcpServers()` + `<agentDir>/mcp.json` / `.pi/mcp.json` 的声明 |
| Tools | `pi.getActiveTools()` ∩ `pi.getAllTools()`，来源按 `sourceInfo` 标成 core / extension / mcp（`core` = pi 内核自带的 `read`/`bash`/`edit` 这类，宿主内部叫 `builtin:`） |
| Extensions | 扫 `<agentDir>/extensions`、`.pi/extensions`、`settings.extensions`、`settings.packages`、CLI `-e`（列表不再标 user / package，详情里看路径） |

所以默认配置下没建 `mcp.json`、`AGENTS.md` 时，MCP / Context 就是空的：分区头仍显示
`MCP (0)` 这样的事实，但不额外占行、也不写路径（默认 32 列栏宽会把路径截成半截）。
要知道该往哪放文件，执行 `/panel`，它会把空分区和对应路径一并列出来：

```
resources-panel: dock · 栏宽 32 列 · 1 个扩展 · 3 个技能
空分区：MCP（放 ~/.pi/agent/mcp.json） · Context（放 ~/.pi/agent/AGENTS.md）
```

prompt 模板（`/review` 这类）和 `SYSTEM.md` / `APPEND_SYSTEM.md` 不再列——前者用 `/` 补全就能看到，
后者是极少数会话才用的覆盖项，为它常驻一个空分区不值得。

## 键盘

| 操作 | 效果 |
| --- | --- |
| 输入框为空时按一下 `←` | 焦点切到面板，选中项停在第一个（只是选中，不打开详情） |
| `↑` `↓`（或 `k` `j`） | 在面板里移动选中项 |
| `←` | 停留在面板：按住或连按都不会跳出 |
| `⏎` | 打开详情浮层（路径、大小、工具列表、token 账本……） |
| `esc` / `→` | 回到输入框 |

选中项超出可视高度时面板会跟着滚动，选中项始终留在屏幕内。
技能在本次会话被加载（`/skill:name` 或模型 `read` `SKILL.md`）后，那一行行首会出现 `*`；
未加载的技能变暗，和打 `*` 的行形成明暗反差。不加 ✓、不用 accent、不打底板。
MCP 也用同一套：已连接行首 `*`，未连接变暗，右侧仍标 `tools · 传输方式`。
导航选中行仍是 `▸` + accent，与加载状态互不干扰。

`⏎` 打开的详情是一张直角边框的卡片：内部有自己的底色，不会和下面的对话/面板黑底混在一起。
边框用与正文相同的文字颜色（跟随终端主题的前景色），标题行左边是名称，
右上角是角标（技能显示调用次数、文件显示大小、工具显示来源……）；
技能详情把文件/体积列在前面，**说明折行后放在最后**。`↑↓` 滚动，`⏎` / `esc` 关闭。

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
