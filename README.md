# pi-resources-panel

常驻面板，实时展示当前 Pi 会话「已加载」的资源。

```
提示词  /review、/commit …
技能    只列名字
MCP     docs ✓ 3 tools · stdio / jira ✗ 0 tools · http
上下文  AGENTS.md / CLAUDE.md（含祖先目录，带大小）
系统    SYSTEM.md / APPEND_SYSTEM.md，并显示提示词总字符数与段数
工具    当前激活的工具名
```

## 命令

| 命令 | 作用 |
| --- | --- |
| `/panel` | 查看当前模式 |
| `/panel dock` | 终端最左侧全高竖栏，右侧仍是完整对话 + 输入（默认，需 fullscreen 模式） |
| `/panel rail` | 只占编辑器左侧（regular 模式可用） |
| `/panel widget` | 编辑器上方全宽常驻块（最保守） |
| `/panel off` | 关闭 |
| `/panel refresh` | 立即重扫 |
| `/panel width` | 查看当前栏宽 |
| `/panel width 20` | 设置栏宽（16–48 列，默认 26） |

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
