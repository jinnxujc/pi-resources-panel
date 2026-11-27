/**
 * resources-panel — 常驻展示当前会话「已加载」的资源
 *
 * 面板顶部是 pi 的 logo 与版本号，下面按分区列资源：
 *   提示词  /review、/commit …（带 description）
 *   技能    只列名字，不显示 description
 *   MCP     docs ✓ 3 tools · stdio / jira ✗ 0 tools · http
 *   上下文   AGENTS.md·CLAUDE.md（含祖先目录），带大小
 *   系统     SYSTEM.md / APPEND_SYSTEM.md，带大小；另显提示词总字符数与段数
 *   工具   当前激活的工具名
 *
 * 命令：
 *   /panel              查看当前模式
 *   /panel dock         整个终端左侧一条全高竖栏，右侧仍是完整对话+输入（默认；需 fullscreen 模式）
 *   /panel rail         只占编辑器左侧（regular 模式也能用，高度有限）
 *   /panel widget       编辑器上方全宽常驻块（最保守，不接管任何布局）
 *   /panel off          关闭
 *   /panel refresh      立即重扫
 *   /panel width         查看当前栏宽
 *   /panel width 20      把栏宽设为 20 列（16–48，默认 26）
 *
 * dock 的实现：fullscreen 下 TUI 是 ViewportTUI，用 setLayoutRoot() 把
 * 原来的布局根（transcript + 输入区）包进 HStack 的右半边，左边自己画全高栏。
 * 非 fullscreen（regular）降级为 rail。
 *
 * 模式会存到 <agentDir>/resources-panel.json，重启后保持。
 *
 * 注意：数据来自 pi.getCommands() / pi.getAllTools() / pi.getMcpServers() 这类
 * 真实运行时接口，再加少量目录扫描；没有公开 API 能枚举"已加载资源"，所以
 * 上下文文件那一行是扫出来的。
 */
import { existsSync, statSync, writeFileSync, readFileSync, realpathSync } from "node:fs";
import { join, dirname } from "node:path";
import { homedir } from "node:os";
import {
	CustomEditor,
	getAgentDir,
	VERSION,
	type ExtensionAPI,
	type ExtensionContext,
	type KeybindingsManager,
	type Theme,
} from "@earendil-works/pi-coding-agent";
import { HStack } from "@earendil-works/pi-tui";
import type { Component, EditorTheme, TUI } from "@earendil-works/pi-tui";
import { truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";

type Mode = "dock" | "rail" | "widget" | "off";

const WIDGET_KEY = "resources-panel";
const STATE_FILE = () => join(getAgentDir(), "resources-panel.json");

// 栏宽（列）。默认比原来（30–56 列、约 30% 屏宽）窄不少，可按需再调。
const DEFAULT_WIDTH = 26;
const MIN_WIDTH = 16;
const MAX_WIDTH = 48;

function clampWidth(width: number): number {
	return Math.min(MAX_WIDTH, Math.max(MIN_WIDTH, Math.round(width)));
}

const CONTEXT_NAMES = ["AGENTS.override.md", "AGENTS.md", "AGENTS.MD", "CLAUDE.md", "CLAUDE.MD"];
const SYSTEM_NAMES = ["SYSTEM.md", "APPEND_SYSTEM.md"];

interface NamedEntry {
	name: string;
	description?: string;
}

interface McpEntry {
	name: string;
	transport: string;
	connected: boolean;
	tools: number;
}

interface FileEntry {
	path: string;
	size: number;
}

interface Snapshot {
	prompts: NamedEntry[];
	skills: NamedEntry[];
	mcp: McpEntry[];
	contextFiles: FileEntry[];
	systemFiles: FileEntry[];
	toolNames: string[];
	toolCount: number;
	promptChars: number;
	promptSections: string[];
	error?: string;
}

const EMPTY: Snapshot = {
	prompts: [],
	skills: [],
	mcp: [],
	contextFiles: [],
	systemFiles: [],
	toolNames: [],
	toolCount: 0,
	promptChars: 0,
	promptSections: [],
};

// ---------------------------------------------------------------- 工具函数

interface PanelState {
	mode: Mode;
	width: number;
}

function loadState(): PanelState {
	try {
		const raw = JSON.parse(readFileSync(STATE_FILE(), "utf8")) as { mode?: string; width?: unknown };
		const mode =
			raw.mode === "dock" || raw.mode === "rail" || raw.mode === "widget" || raw.mode === "off"
				? raw.mode
				: "dock";
		const width = typeof raw.width === "number" && Number.isFinite(raw.width) ? clampWidth(raw.width) : DEFAULT_WIDTH;
		return { mode, width };
	} catch {
		// 首次运行没有状态文件
	}
	return { mode: "dock", width: DEFAULT_WIDTH };
}

function saveState(state: PanelState): void {
	try {
		writeFileSync(STATE_FILE(), `${JSON.stringify({ mode: state.mode, width: state.width }, null, 2)}\n`);
	} catch {
		// 写不进去不影响使用
	}
}

function humanSize(bytes: number): string {
	if (bytes < 1024) return `${bytes}B`;
	return `${(bytes / 1024).toFixed(1)}k`;
}

function pathSize(path: string): FileEntry | undefined {
	try {
		const st = statSync(path);
		if (!st.isFile()) return undefined;
		return { path, size: st.size };
	} catch {
		return undefined;
	}
}

/** 把绝对路径缩成 ~/x 或 ./x，面板里尽量短（Windows 用 \\，且大小写不敏感） */
function shortPath(path: string, cwd: string): string {
	const norm = (text: string) => text.replace(/\\/g, "/").toLowerCase();
	const display = (text: string) => text.replace(/\\/g, "/");
	const home = homedir();
	const cwdNorm = norm(cwd);
	const pathNorm = norm(path);
	if (cwd && pathNorm.startsWith(`${cwdNorm}/`)) return `.${display(path.slice(cwd.length)).replace(/^\//, "/")}`;
	if (home && pathNorm.startsWith(`${norm(home)}/`)) return `~${display(path.slice(home.length)).replace(/^\//, "/")}`;
	return path;
}

function listContextFiles(cwd: string, dirs: string[], names: string[]): FileEntry[] {
	const out: FileEntry[] = [];
	// Windows/macOS 文件系统大小写不敏感，AGENTS.md 和 AGENTS.MD 会命中同一个文件
	const seen = new Set<string>();
	for (const dir of dirs) {
		for (const name of names) {
			const full = join(dir, name);
			const entry = pathSize(full);
			if (!entry) continue;
			let key = full;
			try {
				key = realpathSync.native(full);
			} catch {
				// 保持原路径作 key
			}
			key = process.platform === "win32" ? key.toLowerCase() : key;
			if (seen.has(key)) continue;
			seen.add(key);
			out.push(entry);
		}
	}
	return out;
}

function readMcpDeclarations(cwd: string): McpEntry[] {
	const files = [join(getAgentDir(), "mcp.json"), join(cwd, ".pi", "mcp.json")];
	const out: McpEntry[] = [];
	for (const file of files) {
		if (!existsSync(file)) continue;
		try {
			const parsed = JSON.parse(readFileSync(file, "utf8")) as {
				mcpServers?: Record<string, { command?: string; url?: string; enabled?: boolean }>;
			};
			for (const [name, cfg] of Object.entries(parsed.mcpServers ?? {})) {
				if (cfg?.enabled === false) continue;
				out.push({ name, transport: cfg?.url ? "http" : "stdio", connected: false, tools: 0 });
			}
		} catch {
			// 语法错误留给 /mcp 去报
		}
	}
	return out;
}

// ---------------------------------------------------------------- 采集

function collect(pi: ExtensionAPI, ctx: ExtensionContext, previous?: Snapshot): Snapshot {
	const snap: Snapshot = {
		...EMPTY,
		promptChars: previous?.promptChars ?? 0,
		promptSections: previous?.promptSections ?? [],
	};

	try {
		const commands = pi.getCommands();
		snap.prompts = commands
			.filter((c) => c.source === "prompt")
			.map((c) => ({ name: c.name, description: c.description }))
			.sort((a, b) => a.name.localeCompare(b.name));
		// 技能的 slash 命令名带 "skill:" 前缀，展示时去掉
		snap.skills = commands
			.filter((c) => c.source === "skill")
			.map((c) => ({ name: c.name.replace(/^skill:/, ""), description: c.description }))
			.sort((a, b) => a.name.localeCompare(b.name));
	} catch (error) {
		snap.error = `commands: ${(error as Error).message}`;
	}

	// MCP：已连接（有 mcp__server__tool 工具）+ 已注册 + mcp.json 里声明的
	const toolCounts = new Map<string, number>();
	try {
		for (const tool of pi.getAllTools()) {
			if (!tool.name.startsWith("mcp__")) continue;
			const server = tool.name.split("__")[1];
			if (server) toolCounts.set(server, (toolCounts.get(server) ?? 0) + 1);
		}
	} catch {
		// 忽略
	}
	const registered = new Set<string>();
	try {
		for (const server of pi.getMcpServers()) registered.add(server.name);
	} catch {
		// 忽略
	}

	const mcp = new Map<string, McpEntry>();
	for (const entry of readMcpDeclarations(ctx.cwd)) mcp.set(entry.name, entry);
	for (const name of registered) {
		const existing = mcp.get(name);
		mcp.set(name, { name, transport: existing?.transport ?? "ext", connected: false, tools: existing?.tools ?? 0 });
	}
	for (const [name, entry] of mcp) {
		const tools = toolCounts.get(name) ?? 0;
		mcp.set(name, { ...entry, tools, connected: tools > 0 });
	}
	snap.mcp = [...mcp.values()].sort((a, b) => a.name.localeCompare(b.name));

	try {
		snap.toolNames = pi.getActiveTools();
		snap.toolCount = snap.toolNames.length;
	} catch {
		// 忽略
	}

	// 上下文文件：agent dir + cwd 及所有祖先目录 + <cwd>/.pi
	const dirs: string[] = [getAgentDir()];
	let dir = ctx.cwd;
	for (;;) {
		dirs.push(dir);
		const parent = dirname(dir);
		if (parent === dir) break;
		dir = parent;
	}
	dirs.push(join(ctx.cwd, ".pi"));

	snap.contextFiles = listContextFiles(ctx.cwd, dirs, CONTEXT_NAMES);
	snap.systemFiles = listContextFiles(ctx.cwd, dirs, SYSTEM_NAMES);

	return snap;
}

// ---------------------------------------------------------------- 渲染

function padTo(text: string, width: number): string {
	const visible = visibleWidth(text);
	if (visible === width) return text;
	if (visible > width) return truncateToWidth(text, width, "");
	return text + " ".repeat(width - visible);
}

interface PanelItem {
	label: string;
	note?: string;
	mark?: "ok" | "bad";
}

function renderSection(
	theme: Theme,
	title: string,
	items: PanelItem[],
	labelWidth: number,
	width?: number,
): string[] {
	const paint = paintWith(theme);

	const out = [paint("accent", `${title} ${paint("dim", `(${items.length})`)}`)];
	if (items.length === 0) {
		out.push(paint("dim", "  —"));
		return out;
	}
	for (const item of items) {
		const mark = item.mark === "ok" ? `${paint("success", "✓")} ` : item.mark === "bad" ? `${paint("error", "✗")} ` : "";
		const head = `  ${mark}${item.label}`;
		if (!item.note) {
			out.push(head);
			continue;
		}

		const padding = Math.max(1, labelWidth - visibleWidth(head) + 2);
		const line = `${head}${" ".repeat(padding)}${paint("dim", item.note)}`;
		if (width === undefined || visibleWidth(line) <= width) {
			out.push(line);
			continue;
		}

		// 一行放不下：说明另起一行并折行，名字不被截掉
		out.push(head);
		const indent = "    ";
		const available = Math.max(8, (width ?? 80) - visibleWidth(indent));
		for (const piece of wrapTextWithAnsi(item.note, available)) {
			out.push(paint("dim", indent + piece));
		}
	}
	return out;
}

// 面板顶部的 pi 标志：三行块字符画一个 π，右边跟名字与版本号
const LOGO = ["██████", "▀█  █▀", " █  █"];

function paintWith(theme: Theme): (token: string, text: string) => string {
	const fg = (theme as { fg?: (token: string, text: string) => string } | undefined)?.fg;
	return (token, text) => (typeof fg === "function" ? fg.call(theme, token, text) : text);
}

function renderHeader(theme: Theme, width?: number): string[] {
	const paint = paintWith(theme);
	const logoCols = Math.max(...LOGO.map((line) => visibleWidth(line)));
	const label = "pi";
	const version = `v${VERSION}`;
	const labelCols = Math.max(visibleWidth(label), visibleWidth(version));
	// 栏太窄时只留标志，不把名字/版本号挤成半个
	const showLabel = width === undefined || width >= logoCols + 2 + labelCols;
	return LOGO.map((line, index) => {
		const art = paint("accent", line);
		if (!showLabel) return art;
		if (index === 0) return `${padTo(art, logoCols)} ${paint("accent", label)}`;
		if (index === 1) return `${padTo(art, logoCols)} ${paint("dim", version)}`;
		return art;
	});
}

function maxLabelWidth(groups: PanelItem[][]): number {
	let max = 0;
	for (const items of groups) for (const item of items) max = Math.max(max, visibleWidth(item.label) + 4);
	return Math.min(24, max);
}

/**
 * 把快照换成面板行。每个资源类型一个分区，分区下逐条列出。
 * maxLines 为 undefined 时不截断；否则超出部分折叠成一行提示。
 */
interface PanelOptions {
	width?: number;
	maxLines?: number;
}

/**
 * 把快照换成面板行。每个资源类型一个分区，分区下逐条列出。
 * width：栏宽，用于决定“说明文字是同行还是换行”；maxLines：高度不够时折叠。
 */
function buildLines(theme: Theme, snap: Snapshot, cwd: string, options: PanelOptions = {}): string[] {
	const { width, maxLines } = options;
	const paint = paintWith(theme);

	const promptItems: PanelItem[] = snap.prompts.map((p) => ({
		label: `/${p.name}`,
		note: p.description,
	}));
	// 技能只列名字：description 往往很长，在窄栏里只会把面板拉高
	const skillItems: PanelItem[] = snap.skills.map((s) => ({ label: s.name }));
	const mcpItems: PanelItem[] = snap.mcp.map((m) => ({
		label: m.name,
		mark: m.connected ? "ok" : "bad",
		note: `${m.tools} tools · ${m.transport}`,
	}));
	const contextItems: PanelItem[] = snap.contextFiles.map((f) => ({
		label: shortPath(f.path, cwd),
		note: humanSize(f.size),
	}));
	const systemItems: PanelItem[] = snap.systemFiles.map((f) => ({
		label: shortPath(f.path, cwd),
		note: humanSize(f.size),
	}));
	if (snap.promptChars > 0) {
		systemItems.push({
			label: "prompt",
			note: `${(snap.promptChars / 1000).toFixed(1)}k${snap.promptSections.length ? ` · ${snap.promptSections.length} 段` : ""}`,
		});
	}
	const toolItems: PanelItem[] = snap.toolNames.map((name) => ({ label: name }));

	const labelWidth = maxLabelWidth([promptItems, skillItems, mcpItems, contextItems, systemItems]);
	const sections: string[][] = [
		renderSection(theme, "提示词", promptItems, labelWidth, width),
		renderSection(theme, "技能", skillItems, labelWidth, width),
		renderSection(theme, "MCP", mcpItems, labelWidth, width),
		renderSection(theme, "上下文", contextItems, labelWidth, width),
		renderSection(theme, "系统", systemItems, labelWidth, width),
		renderSection(theme, "工具", toolItems, labelWidth, width),
	];

	const rows: string[] = [...renderHeader(theme, width), ""];
	if (width !== undefined) rows.push(paint("dim", "─".repeat(Math.max(8, Math.min(width, 40)))));
	rows.push("");
	rows.push(paint("accent", "◆ 已加载资源"));
	sections.forEach((section, index) => {
		if (index > 0) rows.push("");
		rows.push(...section);
	});
	if (snap.promptSections.length) {
		rows.push("");
		rows.push(paint("accent", "提示词结构"));
		for (const heading of snap.promptSections) rows.push(paint("dim", `  ${heading}`));
	}	if (snap.error) rows.push(paint("error", `! ${snap.error}`));

	if (maxLines !== undefined && rows.length > maxLines) {
		const kept = Math.max(1, maxLines - 1);
		const hidden = rows.length - kept;
		return [...rows.slice(0, kept), paint("dim", `… 还有 ${hidden} 行`)].slice(0, maxLines);
	}
	return rows;
}

class WidgetPanel implements Component {
	constructor(private readonly lines: (width: number) => string[]) {}

	render(width: number): string[] {
		try {
			return this.lines(width).map((line) => truncateToWidth(line, width, ""));
		} catch {
			return [];
		}
	}

	invalidate(): void {
		// 每次 render 都重算，无需缓存
	}
}

class EmptyWidget implements Component {
	render(): string[] {
		return [];
	}

	invalidate(): void {}
}

/**
 * 全高左栏。它直接渲染 terminal.rows 行，右边缘画一条竖线，
 * 所以是贯穿整个终端高度的一条栏，而不是贴在某一块上面。
 */
class DockPanel implements Component {
	constructor(
		private readonly tui: TUI,
		private readonly theme: () => Theme,
		private readonly rows: (width: number, height: number) => string[],
	) {}

	render(width: number): string[] {
		try {
			const height = Math.max(3, this.tui.terminal?.rows ?? 30);
			const inner = Math.max(8, width - 2);
			const content = this.rows(inner, height);
			const bar = this.theme().fg("dim", "│");
			const out: string[] = [];
			for (let index = 0; index < height; index += 1) {
				const text = content[index] ?? "";
				out.push(`${padTo(truncateToWidth(text, inner, ""), inner)} ${bar}`);
			}
			return out;
		} catch {
			return [];
		}
	}

	invalidate(): void {}
}

/**
 * 接管编辑器：把编辑器缩窄到右边，左边一栏画资源。
 * 高度取 body 与 rail 的较大者（最多 16 行），所以栏比输入框高时也能显示。
 */
class RailEditor extends CustomEditor {
	constructor(
		tui: TUI,
		theme: EditorTheme,
		keybindings: KeybindingsManager,
		private readonly railLines: (width: number) => string[],
		private readonly preferredWidth: () => number,
	) {
		super(tui, theme, keybindings, { paddingX: 0 });
	}

	render(width: number): string[] {
		// 窄终端直接放弃侧栏，别把编辑器挤死
		if (width < 60) return super.render(width);

		// 栏宽用 /panel width 设的值，但要给对话区留够地方
		const railWidth = Math.max(MIN_WIDTH, Math.min(this.preferredWidth(), width - 34, MAX_WIDTH));
		const bodyWidth = width - railWidth - 1;
		const body = super.render(bodyWidth);

		// 侧栏里的任何异常都不能把整个 TUI 带下水：出错就退回普通编辑器
		let rail: string[];
		try {
			rail = this.railLines(railWidth);
		} catch {
			return super.render(width);
		}
		const height = Math.max(body.length, Math.min(rail.length, 20));

		const out: string[] = [];
		for (let i = 0; i < height; i += 1) {
			const left = padTo(rail[i] ?? "", railWidth);
			const right = body[i] ?? "";
			const line = `${left} ${right}`;
			out.push(visibleWidth(line) > width ? truncateToWidth(line, width, "") : line);
		}
		return out;
	}
}

// ---------------------------------------------------------------- 扩展入口

export default function (pi: ExtensionAPI) {
	let state: PanelState = loadState();
	let mode: Mode = state.mode;
	let panelWidth: number = state.width;
	let snap: Snapshot = { ...EMPTY };
	let activeTui: TUI | undefined;
	let sessionCwd = process.cwd();

	// 全屏模式（ViewportTUI）下我们把布局根换成 HStack：[全高左栏 | 原来的整个 UI]
	let dockTui: TUI | undefined;
	let dockWrapper: Component | undefined;
	let dockOriginal: Component | undefined;
	let dockWidth = 0;
	// /panel width 设的列数；终端太窄时再按屏幕宽度收一下
	const dockPanelWidth = (cols: number): number =>
		Math.max(MIN_WIDTH, Math.min(panelWidth, MAX_WIDTH, Math.round(cols * 0.4)));

	const repaint = () => {
		activeTui?.requestRender();
	};

	const mountedRoot = (tui: TUI): Component | undefined => {
		try {
			const anyTui = tui as unknown as { getMountedRoots?: () => readonly Component[] };
			return anyTui.getMountedRoots?.()[0];
		} catch {
			return undefined;
		}
	};

	const removeDock = (): void => {
		try {
			const anyTui = dockTui as unknown as { setLayoutRoot?: (component?: Component) => void } | undefined;
			if (anyTui?.setLayoutRoot && dockTui && dockWrapper && dockOriginal && mountedRoot(dockTui) === dockWrapper) {
				anyTui.setLayoutRoot(dockOriginal);
			}
		} catch {
			// 忽略
		}
		dockTui = undefined;
		dockWrapper = undefined;
		dockOriginal = undefined;
		dockWidth = 0;
	};

	const installDock = (tui: TUI, ctx: ExtensionContext): boolean => {
		// fullscreen 模式下 TUI 是 ViewportTUI，有这三个东西；regular 模式没有
		const anyTui = tui as unknown as {
			setLayoutRoot?: (component?: Component) => void;
			getMountedRoots?: () => readonly Component[];
		};
		if (typeof anyTui.setLayoutRoot !== "function" || typeof anyTui.getMountedRoots !== "function") return false;

		const root = mountedRoot(tui);
		if (!root) return false;
		if (dockWrapper && root === dockWrapper) {
			// 已经装好（或 pi 只是重新渲染）
			dockTui = tui;
			return true;
		}

		// pi 切过模式 / 重新挂载过，根又变回去了 → 重新包一层
		dockOriginal = root;
		const cols = tui.terminal?.cols ?? 120;
		const panelWidth = dockPanelWidth(cols);
		dockWidth = panelWidth;
		const panel = new DockPanel(tui, () => ctx.ui.theme, (width, height) =>
			buildLines(ctx.ui.theme, snap, sessionCwd, { width, maxLines: height }),
		);
		const wrapper = new HStack(
			[
				{
					component: panel,
					basis: panelWidth,
					shrink: 1,
					minSize: MIN_WIDTH,
					maxSize: MAX_WIDTH,
					visible: (viewport: { width: number }) => viewport.width >= 80,
				},
				{ component: root, basis: 0, grow: 1, shrink: 1, minSize: 30 },
			],
			{ gap: 1 },
		);
		anyTui.setLayoutRoot(wrapper);
		dockTui = tui;
		dockWrapper = wrapper;
		return true;
	};

	const installRail = (ctx: ExtensionContext): void => {
		ctx.ui.setWidget(WIDGET_KEY, undefined);
		ctx.ui.setEditorComponent(
			(tui, theme, keybindings) => {
				activeTui = tui;
				// 注意：编辑器工厂拿到的是 EditorTheme（只有边框色），
				// 要取带 fg/bg 的全局主题必须用 ctx.ui.theme
				return new RailEditor(
					tui,
					theme,
					keybindings,
					(railWidth) => buildLines(ctx.ui.theme, snap, sessionCwd, { width: railWidth, maxLines: 20 }),
					() => panelWidth,
				);
			},
		);
	};

	const applyUi = (ctx: ExtensionContext): void => {
		if (ctx.mode !== "tui") return;

		try {
			applyUiUnsafe(ctx);
		} catch (error) {
			// UI 装不上也不能拦住 pi 启动
			snap = { ...snap, error: `ui: ${(error as Error).message}` };
		}
	};

	const applyUiUnsafe = (ctx: ExtensionContext): void => {
		if (mode !== "dock") removeDock();

		if (mode === "off") {
			ctx.ui.setWidget(WIDGET_KEY, undefined);
			ctx.ui.setEditorComponent(undefined);
			repaint();
			return;
		}

		if (mode === "dock") {
			ctx.ui.setEditorComponent(undefined);
			ctx.ui.setWidget(
				WIDGET_KEY,
				(tui) => {
					activeTui = tui;
					if (!installDock(tui, ctx)) {
						// 非 fullscreen 模式没有布局根可换，降级成编辑器侧栏
						queueMicrotask(() => {
							try {
								installRail(ctx);
							} catch {
								// 忽略
							}
						});
					}
					return new EmptyWidget();
				},
				{ placement: "aboveEditor" },
			);
			return;
		}

		if (mode === "widget") {
			ctx.ui.setEditorComponent(undefined);
			ctx.ui.setWidget(
				WIDGET_KEY,
				(tui) => {
					activeTui = tui;
					return new WidgetPanel((width) => buildLines(ctx.ui.theme, snap, sessionCwd, { width, maxLines: 26 }));
				},
				{ placement: "aboveEditor" },
			);
			return;
		}

		installRail(ctx);
	};

	const refresh = (ctx: ExtensionContext, initial = false): void => {
		try {
			sessionCwd = ctx.cwd;
			snap = collect(pi, ctx, snap);
		} catch (error) {
			snap = { ...snap, error: `collect: ${(error as Error).message}` };
		}
		if (initial) {
			applyUi(ctx);
		} else if (mode === "dock" && dockTui) {
			// pi 切过 tuiMode 或重新挂载后，我们的 HStack 可能被换掉了；终端宽度变了也重算栏宽
			try {
				const cols = dockTui.terminal?.cols ?? 120;
				if (dockWrapper && dockPanelWidth(cols) !== dockWidth) removeDock();
				installDock(dockTui, ctx);
			} catch {
				// 忽略
			}
		}
		repaint();
	};

	// 所有事件处理器都包一层：面板挂掉不能影响 pi 本身
	const safe = (name: string, handler: (ctx: ExtensionContext) => void) => (event: unknown, ctx: ExtensionContext) => {
		try {
			handler(ctx);
		} catch (error) {
			snap = { ...snap, error: `${name}: ${(error as Error).message}` };
			repaint();
		}
		return undefined;
	};

	pi.on(
		"session_start",
		safe("session_start", (ctx) => {
			state = loadState();
			mode = state.mode;
			panelWidth = state.width;
			refresh(ctx, true);
		}),
	);

	pi.on(
		"resources_discover",
		safe("resources_discover", (ctx) => {
			if (ctx.mode === "tui") refresh(ctx);
		}),
	);

	pi.on(
		"mcp_servers_change",
		safe("mcp_servers_change", (ctx) => {
			if (ctx.mode === "tui") refresh(ctx);
		}),
	);

	// 每轮结束顺手重扫：别人中途装了技能/MCP 也能看到
	pi.on(
		"agent_settled",
		safe("agent_settled", (ctx) => {
			if (ctx.mode === "tui") refresh(ctx);
		}),
	);

	pi.on("before_agent_start", async (event, _ctx) => {
		try {
			// 系统提示词每次开始新的一轮都会重建，顺便取一下结构
			const prompt = event.systemPrompt ?? "";
			const sections = prompt
				.split("\n")
				.map((line) => /^#{1,2} (.+?)\s*$/.exec(line)?.[1])
				.filter((heading): heading is string => Boolean(heading))
				.slice(0, 6);
			snap = { ...snap, promptChars: prompt.length, promptSections: sections };
			repaint();
		} catch {
			// 忽略
		}
	});

	pi.on("session_shutdown", async () => {
		removeDock();
		activeTui = undefined;
	});

	pi.registerCommand("panel", {
		description: "资源面板：/panel [dock|rail|widget|off|refresh|width N]",
		handler: async (args, ctx) => {
			const want = (args ?? "").trim().toLowerCase();

			if (!want) {
				ctx.ui.notify(`resources-panel: ${mode} · 栏宽 ${panelWidth} 列`, "info");
				return;
			}
			if (want === "refresh") {
				refresh(ctx);
				ctx.ui.notify("resources-panel refreshed", "info");
				return;
			}
			// /panel width [N]：不带数字只报当前值，带数字就改栏宽并立即重装
			if (want === "width" || want.startsWith("width ")) {
				const raw = want.slice(5).trim();
				if (!raw) {
					ctx.ui.notify(`栏宽：${panelWidth} 列（${MIN_WIDTH}–${MAX_WIDTH}）`, "info");
					return;
				}
				const next = Number.parseInt(raw, 10);
				if (!Number.isFinite(next)) {
					ctx.ui.notify(`用法：/panel width ${MIN_WIDTH}–${MAX_WIDTH}`, "error");
					return;
				}
				panelWidth = clampWidth(next);
				state = { mode, width: panelWidth };
				saveState(state);
				// 栏宽进了 HStack 的 basis，必须拆掉重装才会生效
				removeDock();
				refresh(ctx, true);
				ctx.ui.notify(`栏宽：${panelWidth} 列`, "info");
				return;
			}
			if (want !== "dock" && want !== "rail" && want !== "widget" && want !== "off") {
				ctx.ui.notify("用法：/panel dock | rail | widget | off | refresh | width N", "error");
				return;
			}
			mode = want;
			state = { mode, width: panelWidth };
			saveState(state);
			refresh(ctx, true);
			ctx.ui.notify(`resources-panel: ${mode}`, "info");
		},
	});
}
