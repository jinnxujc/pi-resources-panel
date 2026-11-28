# Changelog

## [0.2.0]

- 技能区：左侧技能名，右侧右对齐显示调用次数。
- 技能缓存（build 用 token，用的时候不用 token）：首次调用注入完整指令并记账，之后只发一条指针；
  重复 `read` 同一份 `SKILL.md` 会返回缓存指针，`offset`/`limit` 精确重读除外；压缩后缓存自动失效。
- 全部资源区改成同一列线：名称左对齐、说明右对齐，说明不再折到下一行。
- 新增「扩展」分区：列出当前加载的 extension（user / project / package / cli），`⏎` 看入口文件。
- 键盘导航：空输入框按 `←` 聚焦面板，`↑↓` 移动，`⏎` 打开详情浮层，`esc`/`→` 回到输入框。
- 新增 `/panel reset` 清空技能统计。
- 默认栏宽 26 → 32 列（左右两列对齐需要一点宽度）。

## [0.1.0]

- 首个打包版本，内容与本地 `~/.pi/agent/extensions/resources-panel.ts` 一致。
- `/panel dock | rail | widget | off | refresh | width N` 全部可用。
