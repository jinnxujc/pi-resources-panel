/**
 * resources-panel — 常驻展示当前会话「已加载」的资源
 *
 * 面板顶部是 pi 的 logo 与版本号，下面按分区列资源（分区名统一英文）：
 *   Context   AGENTS.md·CLAUDE.md（含祖先目录），带大小
 *   Skills    一行一个技能；本次会话加载过的行首打 *，未加载的变暗，右侧不再显示调用次数
 *   MCP       已连接的服务器行首打 *，未连接的变暗：* docs 3 tools · stdio / jira 0 tools · http
 *   Tools     当前激活的工具名，右侧标注来源（core / extension / mcp）
 *   Extensions 当前加载的 extension（user / project / package / cli）
 *
 * 行首 * = 本次会话已加载（Skills）/ 已连接（MCP）。未加载项在 Skills / MCP 里变暗，
 * accent 只留给导航光标（▸），状态不靠主题色表达。
 *
 * 各分区都是「左对齐名称 + 右对齐说明」的同一套列线，说明不再落到下一行。
 *
 * 技能缓存（build 用 token，用的时候不用 token）：
 *   技能第一次被 /skill:name 或 read 命中时正常注入完整指令，并记录≈token 成本；
 *   同一会话内再次调用只注入一行指针（约三十 token），不再重复塞 SKILL.md；
 *   会话被压缩（compaction）后缓存失效，下一次调用重新注入。
 *
 * 键盘：编辑器为空时按一下 ← 就停在面板上（选中第一项）→ ↑↓ 选 → Enter 看详情 → Esc/→ 回编辑器。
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
 *   /panel reset        清空技能调用次数与节省统计
 *
 * dock 的实现：fullscreen 下 TUI 是 ViewportTUI，用 setLayoutRoot() 把
 * 原来的布局根（transcript + 输入区）包进 HStack 的右半边，左边自己画全高栏。
 * 非 fullscreen（regular）降级为 rail。
 *
 * 模式会存到 <agentDir>/resources-panel.json，重启后保持。
 * 技能统计会存到 <agentDir>/resources-panel-stats.json。
 *
 * 注意：数据来自 pi.getCommands() / pi.getAllTools() / pi.getMcpServers() 这类
 * 真实运行时接口，再加少量目录扫描；没有公开 API 能枚举"已加载资源"和"已加载扩展"，
 * 所以上下文文件、扩展那一节是扫出来的。
 */
import { existsSync, readdirSync, statSync, writeFileSync, readFileSync, realpathSync } from "node:fs";
import { join, dirname, basename } from "node:path";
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
import { matchesKey, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";

/**
 * 支持 kitty 协议的终端会把「松开按键」也当成一个事件送进来（形如 \x1b[1;1:3D），
 * 而 matchesKey 只看序列形状、不区分按下/松开。
 * 导航必须只认按下，否则按一次 ← 会被「按下进入 + 松开退出」抵消掉，
 * 表现就是必须一直按住 ← 面板才停住。
 * 这里自己认 kitty 的事件类型（:1 按下 / :2 重复 / :3 松开），不依赖宿主版本。
 */
const isReleaseEvent = (data: string): boolean => /:\d*3(?:u|~|[A-Z])/.test(data);

type Mode = "dock" | "rail" | "widget" | "off";

const WIDGET_KEY = "resources-panel";
const STATE_FILE = () => join(getAgentDir(), "resources-panel.json");
const STATS_FILE = () => join(getAgentDir(), "resources-panel-stats.json");

// 栏宽（列）。左右两列要对齐，太窄会让说明只剩下半截省略号，默认给到 32。
const DEFAULT_WIDTH = 32;
const MIN_WIDTH = 16;
const MAX_WIDTH = 48;
// 没有传入真实栏宽时（widget 头部、单元测试）用的对齐基准
const FALLBACK_WIDTH = 40;
// 面板里说明列的右边界距离，至少留一列空隙
const MIN_GAP = 2;
// 说明列可用宽度少于这个值就干脆不显示，别只留一个「bu…」
const MIN_NOTE_WIDTH = 7;

function clampWidth(width: number): number {
	return Math.min(MAX_WIDTH, Math.max(MIN_WIDTH, Math.round(width)));
}

const CONTEXT_NAMES = ["AGENTS.override.md", "AGENTS.md", "AGENTS.MD", "CLAUDE.md", "CLAUDE.MD"];
const EXTENSION_FILE = /\.(ts|tsx|js|mjs|cjs)$/i;

interface NamedEntry {
	name: string;
	description?: string;
	path?: string;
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

interface ToolEntry {
	name: string;
	source: string;
	description?: string;
}

type ExtensionKind = "user" | "project" | "package" | "cli";

interface ExtensionEntry {
	name: string;
	kind: ExtensionKind;
	path?: string;
	files?: string[];
}

interface SkillEntry extends NamedEntry {
	/** SKILL.md 的文件大小（字节），用来估算首次注入的 token */
	size: number;
	/** 首次注入的 token 估算值 */
	firstTokens: number;
}

/** 每个技能的累计统计，跨会话保存 */
interface SkillStat {
	calls: number;
	saved: number;
}

type SkillStats = Record<string, SkillStat>;

interface Snapshot {
	skills: SkillEntry[];
	mcp: McpEntry[];
	contextFiles: FileEntry[];
	tools: ToolEntry[];
	toolCount: number;
	extensions: ExtensionEntry[];
	error?: string;
}

const EMPTY: Snapshot = {
	skills: [],
	mcp: [],
	contextFiles: [],
	tools: [],
	toolCount: 0,
	extensions: [],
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

function loadStats(): SkillStats {
	try {
		const raw = JSON.parse(readFileSync(STATS_FILE(), "utf8")) as Record<string, { calls?: unknown; saved?: unknown }>;
		const out: SkillStats = {};
		for (const [name, value] of Object.entries(raw)) {
			const calls = typeof value?.calls === "number" && Number.isFinite(value.calls) ? value.calls : 0;
			const saved = typeof value?.saved === "number" && Number.isFinite(value.saved) ? value.saved : 0;
			out[name] = { calls, saved };
		}
		return out;
	} catch {
		return {};
	}
}

function saveStats(stats: SkillStats): void {
	try {
		writeFileSync(STATS_FILE(), `${JSON.stringify(stats, null, 2)}\n`);
	} catch {
		// 忽略
	}
}

function humanSize(bytes: number): string {
	if (bytes < 1024) return `${bytes}B`;
	return `${(bytes / 1024).toFixed(1)}k`;
}

/** 粗略 token 估算：英文约 4 字符/token，CJK 更密，取 3.5 折中 */
function estimateTokens(text: string | number): number {
	const length = typeof text === "number" ? text : text.length;
	return Math.max(1, Math.round(length / 3.5));
}

function humanTokens(tokens: number): string {
	if (tokens >= 1000) return `${(tokens / 1000).toFixed(1)}k`;
	return `${tokens}`;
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

function readdirSafe(dir: string): string[] {
	try {
		return readdirSync(dir, { withFileTypes: true })
			.filter((entry) => entry.isFile())
			.map((entry) => join(dir, entry.name));
	} catch {
		return [];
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

/** 用 realpath 做 key，避免大小写/符号链接造成同一个文件算两条 */
function pathKey(path: string): string {
	let key = path;
	try {
		key = realpathSync.native(path);
	} catch {
		// 保持原路径作 key
	}
	return process.platform === "win32" ? key.toLowerCase() : key;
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
			const key = pathKey(full);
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

/** settings.packages / settings.extensions 可能是字符串，也可能是 { source, extensions } 对象 */
interface SettingsShape {
	packages?: Array<string | { source?: string }>;
	extensions?: string[];
}

/** 从 package.json 里读出 pi 包的扩展入口，拿不到就当普通目录处理 */
function packageInfo(dir: string): { name?: string; extensions: string[] } {
	try {
		const raw = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as {
			name?: string;
			pi?: { extensions?: string[] };
		};
		const list = Array.isArray(raw.pi?.extensions) ? raw.pi!.extensions!.map(String) : [];
		return { name: raw.name, extensions: list.map((entry) => join(dir, entry)) };
	} catch {
		return { extensions: [] };
	}
}

/**
 * 枚举"当前正在加载的扩展"。
 * 没有公开 API，只能按 pi 自己的加载顺序扫：
 *   <agentDir>/extensions、<cwd>/.pi/extensions、settings.extensions、settings.packages、CLI -e。
 */
function discoverExtensions(pi: ExtensionAPI, cwd: string): ExtensionEntry[] {
	const out: ExtensionEntry[] = [];
	const seen = new Set<string>();

	const add = (entry: ExtensionEntry) => {
		const key = entry.path ? pathKey(entry.path) : `${entry.kind}:${entry.name}`;
		if (seen.has(key)) return;
		seen.add(key);
		out.push(entry);
	};

	// 用户级 / 项目级目录里的单文件扩展
	for (const file of readdirSafe(join(getAgentDir(), "extensions"))) {
		if (!EXTENSION_FILE.test(file)) continue;
		add({ name: basename(file).replace(EXTENSION_FILE, ""), kind: "user", path: file, files: [file] });
	}
	for (const file of readdirSafe(join(cwd, ".pi", "extensions"))) {
		if (!EXTENSION_FILE.test(file)) continue;
		add({ name: basename(file).replace(EXTENSION_FILE, ""), kind: "project", path: file, files: [file] });
	}

	let settings: SettingsShape = {};
	try {
		settings = pi.getSettings() as unknown as SettingsShape;
	} catch {
		// 忽略
	}

	// settings.extensions：直接列出的扩展文件
	for (const entry of settings.extensions ?? []) {
		const full = entry.startsWith("~") ? join(homedir(), entry.slice(1)) : entry;
		if (!existsSync(full)) continue;
		add({ name: basename(full).replace(EXTENSION_FILE, ""), kind: "user", path: full, files: [full] });
	}

	// settings.packages：pi 包，读它的 package.json 拿真实名字和入口
	for (const entry of settings.packages ?? []) {
		const source = typeof entry === "string" ? entry : entry?.source;
		if (!source) continue;
		const local = source.startsWith("file:") ? source.slice(5) : source;
		const isDir = existsSync(local) && statSync(local).isDirectory();
		if (!isDir) {
			// npm / git 源：本地缓存路径拿不到，只显示来源
			add({ name: source, kind: "package" });
			continue;
		}
		const info = packageInfo(local);
		const files = info.extensions.filter((file) => existsSync(file));
		add({ name: info.name ?? basename(local), kind: "package", path: local, files });
	}

	// CLI -e / --extension
	const argv = process.argv;
	for (let index = 0; index < argv.length; index += 1) {
		if (argv[index] !== "-e" && argv[index] !== "--extension") continue;
		const value = argv[index + 1];
		if (!value) continue;
		add({ name: basename(value).replace(EXTENSION_FILE, ""), kind: "cli", path: value, files: [value] });
	}

	return out.sort((a, b) => a.name.localeCompare(b.name));
}

// ---------------------------------------------------------------- 采集

function collectSkills(
	pi: ExtensionAPI,
): SkillEntry[] {
	try {
		return pi
			.getCommands()
			.filter((command) => command.source === "skill")
			.map((command) => {
				const path = command.sourceInfo?.path;
				const size = path ? (pathSize(path)?.size ?? 0) : 0;
				return {
					// 技能的 slash 命令名带 "skill:" 前缀，展示时去掉
					name: command.name.replace(/^skill:/, ""),
					description: command.description,
					path,
					size,
					firstTokens: estimateTokens(size),
				};
			})
			.sort((a, b) => a.name.localeCompare(b.name));
	} catch {
		return [];
	}
}

function toolSource(tool: { name: string; sourceInfo?: { path?: string } }): string {
	const path = tool.sourceInfo?.path ?? "";
	// pi 内核自带的工具（sourceInfo.path = "builtin:<name>"），面板上显示为 core
	if (path.startsWith("builtin:")) return "core";
	if (tool.name.startsWith("mcp__")) {
		const server = tool.name.split("__")[1];
		return server ? `mcp:${server}` : "mcp";
	}
	if (path) return basename(path).replace(EXTENSION_FILE, "");
	return "ext";
}

function collect(pi: ExtensionAPI, ctx: ExtensionContext): Snapshot {
	const snap: Snapshot = {
		...EMPTY,
	};
	snap.skills = collectSkills(pi);

	// MCP：已连接（有 mcp__server__tool 工具）+ 已注册 + mcp.json 里声明的
	const toolCounts = new Map<string, number>();
	let allTools: ReturnType<ExtensionAPI["getAllTools"]> = [];
	try {
		allTools = pi.getAllTools();
		for (const tool of allTools) {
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
		const active = new Set(pi.getActiveTools());
		snap.tools = allTools
			.filter((tool) => active.has(tool.name))
			.map((tool) => ({ name: tool.name, source: toolSource(tool), description: tool.description }))
			.sort((a, b) => a.name.localeCompare(b.name));
		snap.toolCount = snap.tools.length;
	} catch {
		// 忽略
	}

	try {
		snap.extensions = discoverExtensions(pi, ctx.cwd);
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

	return snap;
}

// ---------------------------------------------------------------- 渲染

interface RenderItem {
	label: string;
	note?: string;
	/** 已加载/已连接：行首打 *，不占主题色（accent 只给光标） */
	emphasis?: boolean;
	/** 未加载/未连接：变暗，和打了 * 的行形成明暗反差 */
	quiet?: boolean;
	/** 详情浮层右上角的角标（默认不显示） */
	corner?: () => string | undefined;
	/** 进入详情（Enter）时展示的内容；width 是浮层内部可用宽度，用来折行 */
	detail: (width?: number) => string[];
}

interface RenderSection {
	title: string;
	items: RenderItem[];
}

function paintWith(theme: Theme): (token: string, text: string) => string {
	const fg = (theme as { fg?: (token: string, text: string) => string } | undefined)?.fg;
	return (token, text) => (typeof fg === "function" ? fg.call(theme, token, text) : text);
}

function padTo(text: string, width: number): string {
	const visible = visibleWidth(text);
	if (visible === width) return text;
	if (visible > width) return truncateToWidth(text, width, "");
	return text + " ".repeat(width - visible);
}

/**
 * 一行 = 左对齐名称 + 右对齐说明。
 * 说明放不下时先截说明（名称优先完整），只有名称本身就超宽才截名称。
 */
function alignRow(
	theme: Theme,
	head: string,
	note: string | undefined,
	width: number,
	active: boolean,
): string {
	const paint = paintWith(theme);
	const inner = Math.max(8, width);
	if (!note) return active ? paint("accent", head) : head;

	const available = inner - visibleWidth(head) - MIN_GAP;
	if (available < MIN_NOTE_WIDTH) {
		// 栏太窄：名称优先，说明直接不上屏
		return active ? paint("accent", truncateToWidth(head, inner, "")) : truncateToWidth(head, inner, "");
	}
	const shortNote = truncateToWidth(note, available, "…");
	const gap = Math.max(MIN_GAP, inner - visibleWidth(head) - visibleWidth(shortNote));
	const line = `${head}${" ".repeat(gap)}${paint(active ? "accent" : "dim", shortNote)}`;
	return visibleWidth(line) > inner ? truncateToWidth(line, inner, "") : line;
}

// 面板顶部的 pi 标志：三行块字符画一个 π，右边跟名字与版本号
const LOGO = ["██████", "▀█  █▀", " █  █"];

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

interface NavState {
	/** 面板是否接管键盘 */
	active: boolean;
	/** 当前选中项在扁平列表里的下标 */
	cursor: number;
}

interface PanelOptions {
	width?: number;
	maxLines?: number;
	nav?: NavState;
	/** 本次会话已加载（调用过）的技能名，用于在行首打 * */
	loadedSkills?: ReadonlySet<string>;
}

interface PanelModel {
	lines: string[];
	/** 扁平可选条目，顺序与渲染顺序一致 */
	items: RenderItem[];
}

/**
 * 把快照换成面板行。所有分区共用「名称左 / 说明右」的列线。
 */
function buildPanel(theme: Theme, snap: Snapshot, cwd: string, stats: SkillStats, options: PanelOptions = {}): PanelModel {
	const { maxLines, nav } = options;
	const width = options.width ?? FALLBACK_WIDTH;
	const paint = paintWith(theme);
	const loadedSkills = options.loadedSkills ?? new Set<string>();

	// 技能：一行一个，不再显示调用次数；本次会话加载过的行首打 *，未加载的变暗
	const skillItems: RenderItem[] = snap.skills.map((skill) => {
		const stat = stats[skill.name];
		const calls = stat?.calls ?? 0;
		const loaded = loadedSkills.has(skill.name);
		return {
			label: skill.name,
			emphasis: loaded,
			quiet: !loaded,
			// 角落只放一句话：调用次数
			corner: () => `${calls} 次调用`,
			detail: (width) => {
				// 说明是这张卡最重要的信息，折成多行放在最后
				const textWidth = Math.max(20, (width ?? 60) - 2);
				return [
					...(skill.path ? [`文件    ${shortPath(skill.path, cwd)}`, `完整路径 ${skill.path}`] : []),
					`体积    ${humanSize(skill.size)}（≈ ${humanTokens(skill.firstTokens)} tok）`,
					...(skill.description
						? ["", "说明", ...wrapTextWithAnsi(skill.description, textWidth).map((part) => `  ${part}`)]
						: []),
				];
			},
		};
	});

	const mcpItems: RenderItem[] = snap.mcp.map((server) => ({
		label: server.name,
		// 和 Skills 同一套：连上的打 *，没连上的变暗
		emphasis: server.connected,
		quiet: !server.connected,
		note: `${server.tools} tools · ${server.transport}`,
		corner: () => `${server.tools} tools`,
		detail: () => [
			`状态    ${server.connected ? "已连接" : "未连接（没有注册出工具）"}`,
			`传输    ${server.transport}`,
			`工具    ${server.tools}`,
			...(toolCountsFor(snap, server.name).length
				? ["", "工具列表", ...toolCountsFor(snap, server.name).map((name) => `  ${name}`)]
				: []),
			"",
			`配置    ${shortPath(join(getAgentDir(), "mcp.json"), cwd)} 或 .pi/mcp.json`,
		],
	}));

	const contextItems: RenderItem[] = snap.contextFiles.map((file) => ({
		label: shortPath(file.path, cwd),
		note: humanSize(file.size),
		corner: () => humanSize(file.size),
		detail: () => [`路径    ${file.path}`, `大小    ${humanSize(file.size)}`, "", "内容会拼进系统提示词。"],
	}));

	const toolItems: RenderItem[] = snap.tools.map((tool) => ({
		label: tool.name,
		note: tool.source,
		corner: () => tool.source,
		detail: () => [
			`来源    ${tool.source}`,
			...(tool.description ? [`说明    ${tool.description}`] : []),
			"",
			"这是当前声明给模型的工具集合。",
		],
	}));

	const extensionItems: RenderItem[] = snap.extensions.map((extension) => ({
		label: extension.name,
		// 列表里不标 user / package：来源类型只在详情里出现
		detail: () => [
			...(extension.path ? [`路径    ${shortPath(extension.path, cwd)}`, `完整路径 ${extension.path}`] : []),
			...(extension.files?.length
				? ["", "入口文件", ...extension.files.map((file) => `  ${shortPath(file, cwd)}`)]
				: []),
			"",
			"扩展在启动时加载，改动后需要 /reload。",
		],
	}));

	// 上下文放最上面：它是每个会话最可能有的东西
	const sections: RenderSection[] = [
		{ title: "Context", items: contextItems },
		{ title: "Skills", items: skillItems },
		{ title: "MCP", items: mcpItems },
		{ title: "Tools", items: toolItems },
		{ title: "Extensions", items: extensionItems },
	];

	const items: RenderItem[] = sections.flatMap((section) => section.items);
	/** items[i] 在 lines 里的行号，用来把选中项滚进可视区 */
	const itemLines: number[] = [];
	const lines: string[] = [...renderHeader(theme, options.width), ""];
	if (options.width !== undefined) lines.push(paint("dim", "─".repeat(Math.max(8, Math.min(width, 40)))));
	lines.push("");
	lines.push(paint("accent", "◆ Loaded Resources"));

	let index = 0;
	sections.forEach((section, sectionIndex) => {
		if (sectionIndex > 0) lines.push("");
		lines.push(paint("accent", `${section.title} ${paint("dim", `(${section.items.length})`)}`));
		if (section.items.length === 0) {
			// 空分区只留标题 + (0)：能看出“这一类加载了但为空”，不占额外行、不写会被截断的路径
			return;
		}
		for (const item of section.items) {
			itemLines[index] = lines.length;
			const active = Boolean(nav?.active && nav.cursor === index);
			// 行首 * = 本次会话已加载（Skills）/ 已连接（MCP）；未加载的星号位也占位，名字才能对齐
			const marker = active ? `${paint("accent", "▸")} ` : "  ";
			const mark = item.emphasis ? "* " : "  ";
			const label = active ? item.label : item.quiet ? paint("dim", item.label) : item.label;
			const head = `${marker}${mark}${label}`;
			// accent 只给光标：加载/连接状态靠 * 和明暗，不抢选中色
			lines.push(alignRow(theme, head, item.note, width, active));
			index += 1;
		}
	});

	if (snap.error) {
		lines.push("");
		lines.push(paint("error", `! ${snap.error}`));
	}

	if (nav?.active) {
		lines.push("");
		lines.push(paint("accent", "↑↓ 选择 · ⏎ 详情 · esc 退出"));
	}

	if (maxLines !== undefined && lines.length > maxLines) {
		// 导航中要跟着光标滚：否则选中项掉到屏幕外，↑↓ 就像没反应
		if (nav?.active && items.length > 0) {
			const room = Math.max(1, maxLines - 2);
			const focus = itemLines[nav.cursor] ?? 0;
			const start = Math.max(0, Math.min(focus - Math.floor(room / 2), lines.length - room));
			const out: string[] = [];
			if (start > 0) out.push(paint("dim", `… 上面还有 ${start} 行`));
			out.push(...lines.slice(start, start + room));
			const below = lines.length - start - room;
			if (below > 0) out.push(paint("dim", `… 还有 ${below} 行`));
			return { lines: out, items };
		}
		const kept = Math.max(1, maxLines - 1);
		return { lines: [...lines.slice(0, kept), paint("dim", `… 还有 ${lines.length - kept} 行`)], items };
	}
	return { lines, items };
}

/** 某个 MCP server 注册出来的工具名，用于详情页 */
function toolCountsFor(snap: Snapshot, server: string): string[] {
	return snap.tools.filter((tool) => tool.name.startsWith(`mcp__${server}__`)).map((tool) => tool.name);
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
	let stats: SkillStats = loadStats();

	// 键盘导航：面板被 ← 聚焦后接管上下箭头与回车
	const nav: NavState = { active: false, cursor: 0 };
	let navItems: RenderItem[] = [];
	let navTui: TUI | undefined;
	let detailOpen = false;

	// 本会话已经完整注入过指令的技能（key = SKILL.md 的 realpath）
	const delivered = new Set<string>();
	// 本次会话已加载的技能名：面板里对应那一行行首打 *
	const loadedThisSession = new Set<string>();
	// 记录"重复读 SKILL.md"的调用，result 阶段把它们换成指针，省 token
	const repeatReads = new Map<string, SkillEntry>();

	// 全屏模式（ViewportTUI）下我们把布局根换成 HStack：[全高左栏 | 原来的整个 UI]
	let dockTui: TUI | undefined;
	let dockWrapper: Component | undefined;
	let dockOriginal: Component | undefined;
	let dockWidth = 0;
	// /panel width 设的列数；终端太窄时再按屏幕宽度收一下
	const dockPanelWidth = (cols: number): number =>
		Math.max(MIN_WIDTH, Math.min(panelWidth, MAX_WIDTH, Math.round(cols * 0.4)));

	const repaint = () => {
		(activeTui ?? navTui)?.requestRender();
	};

	const buildModel = (theme: Theme, width: number | undefined, maxLines?: number): PanelModel => {
		const model = buildPanel(theme, snap, sessionCwd, stats, { width, maxLines, nav, loadedSkills: loadedThisSession });
		navItems = model.items;
		const count = model.items.length;
		if (count === 0) nav.cursor = 0;
		else nav.cursor = Math.min(nav.cursor, count - 1);
		return model;
	};

	const findSkillByPath = (rawPath: string): SkillEntry | undefined => {
		if (!rawPath) return undefined;
		let key: string;
		try {
			key = pathKey(rawPath);
		} catch {
			return undefined;
		}
		return snap.skills.find((skill) => skill.path && pathKey(skill.path) === key);
	};

	const bumpSkill = (skill: SkillEntry, savedTokens: number): void => {
		const stat = stats[skill.name] ?? { calls: 0, saved: 0 };
		stat.calls += 1;
		stat.saved += savedTokens;
		stats[skill.name] = stat;
		saveStats(stats);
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
		const width = dockPanelWidth(cols);
		dockWidth = width;
		const panel = new DockPanel(tui, () => ctx.ui.theme, (inner, height) =>
			buildModel(ctx.ui.theme, inner, height).lines,
		);
		const wrapper = new HStack(
			[
				{
					component: panel,
					basis: width,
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
		ctx.ui.setEditorComponent((tui, theme, keybindings) => {
			activeTui = tui;
			navTui = tui;
			ensureInput(tui, ctx);
			// 注意：编辑器工厂拿到的是 EditorTheme（只有边框色），
			// 要取带 fg/bg 的全局主题必须用 ctx.ui.theme
			return new RailEditor(
				tui,
				theme,
				keybindings,
				(railWidth) => buildModel(ctx.ui.theme, railWidth, 20).lines,
				() => panelWidth,
			);
		});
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
					navTui = tui;
					ensureInput(tui, ctx);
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
					navTui = tui;
					ensureInput(tui, ctx);
					return new WidgetPanel((width) => buildModel(ctx.ui.theme, width, 30).lines);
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
			snap = collect(pi, ctx);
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

	// ------------------------------------------------------------ 键盘导航

	const exitNav = (): void => {
		if (!nav.active) return;
		nav.active = false;
		repaint();
	};

	/** 按一下 ← 就停在面板上：接管键盘，并把选择停在第一个条目（只是选中，不打开详情） */
	const enterNav = (): void => {
		if (mode === "off" || nav.active || navItems.length === 0) return;
		nav.active = true;
		nav.cursor = 0;
		repaint();
	};

	const moveCursor = (delta: number): void => {
		const count = navItems.length;
		if (count === 0) return;
		nav.cursor = ((nav.cursor + delta) % count + count) % count;
		repaint();
	};

	/** 当前聚焦组件是不是空编辑器（这时 ← 才有"去面板"的含义） */
	const focusedEditorIsEmpty = (tui: TUI): boolean => {
		try {
			const focused = tui.getFocusedComponent?.() as { getText?: () => string } | null | undefined;
			if (!focused || typeof focused.getText !== "function") return false;
			return (focused.getText() ?? "").length === 0;
		} catch {
			return false;
		}
	};

	const openDetail = async (ctx: ExtensionContext, item: RenderItem | undefined): Promise<void> => {
		if (!item || ctx.mode !== "tui" || detailOpen) return;
		detailOpen = true;
		try {
			await ctx.ui.custom<void>(
				(tui, theme, keybindings, done) => {
					let offset = 0;
					let lines: string[] = [];
					let wrappedAt = -1;
					/** 按浮层内宽重新折行（说明这类长文本需要知道可用宽度） */
					const relayout = (inner: number): void => {
						if (inner === wrappedAt) return;
						wrappedAt = inner;
						try {
							lines = item.detail(inner);
						} catch (error) {
							lines = [`详情生成失败：${(error as Error).message}`];
						}
						const max = Math.max(0, lines.length - 1);
						offset = Math.min(offset, max);
					};
					// 浮层最高占 80% 行，去掉边框、标题行、两条分隔线、提示行，剩下的才是正文
					const viewport = (): number =>
						Math.max(4, Math.min(lines.length, Math.floor((tui.terminal?.rows ?? 24) * 0.8) - 8));
					return {
						render(width: number): string[] {
							const paint = paintWith(theme);
							const boxWidth = Math.max(24, width);
							const inner = Math.max(10, boxWidth - 4);
							relayout(inner);
							// 铺一层不透明的底：浮层和终端黑底同色会糊成一片，有底色才看得出是“浮在上面”
							const surface = (line: string): string => {
								try {
									return typeof theme.bg === "function" ? theme.bg("toolPendingBg", line) : line;
								} catch {
									// 主题里没这个底色 token 也别拖垮渲染，退回无底色；边框仍然把浮层和背景分开
									return line;
								}
							};
							// 边框跟正文同色（主题里 text 通常是终端默认前景色），不另外引入一种颜色
							const edge = (text: string): string => paint("text", text);
							const rule = (left: string, right: string): string =>
								surface(`${edge(left)}${edge("─".repeat(Math.max(0, boxWidth - 2)))}${edge(right)}`);

							// 标题行：左对齐名称，右上角放角标（技能就是调用次数）
							const cornerText = truncateToWidth(item.corner?.() ?? "", Math.max(0, Math.floor(inner * 0.4)), "…");
							const cornerWidth = visibleWidth(cornerText);
							const head = truncateToWidth(item.label, Math.max(4, inner - cornerWidth - 2), "…");
							const gap = Math.max(1, inner - visibleWidth(head) - cornerWidth - 1);
							const header = `${paint("accent", head)}${paint("dim", " ".repeat(gap) + cornerText)} `;

							const out: string[] = [
								rule("┌", "┐"),
								surface(`${edge("│")} ${padTo(header, inner)} ${edge("│")}`),
								rule("├", "┤"),
							];
							for (const line of lines.slice(offset, offset + viewport())) {
								out.push(surface(`${edge("│")} ${padTo(truncateToWidth(line, inner, "…"), inner)} ${edge("│")}`));
							}
							const more = lines.length > offset + viewport();
							const hint = more ? "↑↓ 滚动 · ⏎/esc 关闭（还有内容）" : "⏎/esc 关闭";
							out.push(rule("├", "┤"));
							out.push(surface(`${edge("│")} ${paint("dim", padTo(hint, inner))} ${edge("│")}`));
							out.push(rule("└", "┘"));
							return out;
						},
						handleInput(data: string): void {
							if (matchesKey(data, "up") || data === "k") offset = Math.max(0, offset - 1);
							else if (matchesKey(data, "down") || data === "j")
								offset = Math.min(Math.max(0, lines.length - viewport()), offset + 1);
							else if (matchesKey(data, "pageup")) offset = Math.max(0, offset - viewport());
							else if (matchesKey(data, "pagedown"))
								offset = Math.min(Math.max(0, lines.length - viewport()), offset + viewport());
							else if (
								matchesKey(data, "enter") ||
								matchesKey(data, "escape") ||
								data === "q"
							) {
								done();
								return;
							} else {
								return;
							}
							tui.requestRender();
						},
						invalidate(): void {},
					};
				},
				{
					overlay: true,
					overlayOptions: {
						anchor: "center",
						width: "72%",
						minWidth: 40,
						maxHeight: "80%",
						margin: 2,
					},
				},
			);
		} catch (error) {
			ctx.ui.notify(`面板详情打不开：${(error as Error).message}`, "error");
		} finally {
			detailOpen = false;
			repaint();
		}
	};

	/**
	 * 全局输入监听：比焦点组件先拿到按键。
	 * 面板聚焦时接管 ↑↓ / Enter / Esc；否则在空编辑器上按 ← 进入面板。
	 */
	const onTerminalInput = (ctx: ExtensionContext, tui: TUI) => {
		return (data: string): { consume?: boolean } | undefined => {
			try {
				if (mode === "off" || detailOpen) return undefined;
				// 松开按键不是一次新按键：不当作导航输入（pi 自己会给聚焦组件过滤掉）
				if (isReleaseEvent(data)) return undefined;
				navTui = tui;

				if (nav.active) {
					if (matchesKey(data, "up") || data === "k") {
						moveCursor(-1);
						return { consume: true };
					}
					if (matchesKey(data, "down") || data === "j") {
						moveCursor(1);
						return { consume: true };
					}
					if (matchesKey(data, "enter")) {
						void openDetail(ctx, navItems[nav.cursor]);
						return { consume: true };
					}
					// ← 在面板里保持停留（否则连按/按住会来回进出闪烁）；退出用 esc 或 →
					if (matchesKey(data, "left")) return { consume: true };
					if (matchesKey(data, "escape") || matchesKey(data, "right")) {
						exitNav();
						return { consume: true };
					}
					// 其他键：让出焦点，正常输入，别把用户的话吞掉
					exitNav();
					return undefined;
				}

				// 光标在空输入框时按 ← 才切走，否则 ← 就是移动光标
				if (matchesKey(data, "left") && focusedEditorIsEmpty(tui)) {
					if (navItems.length > 0) {
						enterNav();
						return { consume: true };
					}
				}
			} catch {
				// 输入监听里绝不能抛
			}
			return undefined;
		};
	};

	let unsubscribeInput: (() => void) | undefined;

	/** TUI 工厂第一次拿到实例时注册全局输入监听（只注册一次） */
	const ensureInput = (tui: TUI, ctx: ExtensionContext): void => {
		if (unsubscribeInput || ctx.mode !== "tui") return;
		try {
			unsubscribeInput = ctx.ui.onTerminalInput(onTerminalInput(ctx, tui));
		} catch {
			// 注册不上就只损失键盘导航，面板本身照旧
		}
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
			stats = loadStats();
			delivered.clear();
			loadedThisSession.clear();
			repeatReads.clear();
			nav.active = false;
			nav.cursor = 0;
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

	// 每轮结束顺手重扫：别人中途装了技能/MCP/扩展也能看到
	pi.on(
		"agent_settled",
		safe("agent_settled", (ctx) => {
			if (ctx.mode === "tui") refresh(ctx);
		}),
	);

	// ------------------------------------------------------------ 技能缓存

	/**
	 * build 用 token，用的时候不用 token：
	 * 第一次 /skill:name 正常展开完整指令；之后只发一条指针，省掉重复注入。
	 */
	pi.on("input", (event) => {
		try {
			const text = (event.text ?? "").trim();
			const match = /^\/skill:([a-z0-9][a-z0-9._-]*)(?:\s+([\s\S]*))?$/i.exec(text);
			if (!match) return undefined;
			const name = match[1] ?? "";
			const args = (match[2] ?? "").trim();
			const skill = snap.skills.find((entry) => entry.name === name);
			if (!skill) return undefined;
			const key = skill.path ? pathKey(skill.path) : `name:${name}`;

			if (!delivered.has(key)) {
				// 首次：放行，让 pi 正常把完整指令注入上下文
				delivered.add(key);
				loadedThisSession.add(skill.name);
				bumpSkill(skill, 0);
				repaint();
				return undefined;
			}

			// 再次调用：只发指针，不重复塞全文
			delivered.add(key);
			bumpSkill(skill, skill.firstTokens);
			const where = skill.path ? shortPath(skill.path, sessionCwd) : name;
			const pointer = [
				`[skill:${name}] 已在本次会话完整加载（${where}），为省 token 不再重复注入。`,
				"按上文已加载的指令继续执行。",
				args ? `本次请求：${args}` : "",
				"若上文已被压缩或你确实需要原文，read 该文件后再继续。",
			]
				.filter(Boolean)
				.join(" ");
			repaint();
			return { action: "transform", text: pointer };
		} catch {
			return undefined;
		}
	});

	// 模型自己 read SKILL.md 也算一次技能调用
	pi.on("tool_call", (event) => {
		try {
			if (event.toolName !== "read") return undefined;
			const input = event.input as { path?: unknown; offset?: unknown; limit?: unknown } | undefined;
			const rawPath = typeof input?.path === "string" ? input.path : "";
			const skill = findSkillByPath(rawPath);
			if (!skill) return undefined;
			const key = skill.path ? pathKey(skill.path) : `name:${skill.name}`;
			// 带 offset/limit 的局部重读不参与缓存：那是用户在点名看原文
			const explicitSlice = input?.offset !== undefined || input?.limit !== undefined;

			if (!delivered.has(key)) {
				delivered.add(key);
				loadedThisSession.add(skill.name);
				bumpSkill(skill, 0);
				repaint();
				return undefined;
			}
			bumpSkill(skill, explicitSlice ? 0 : skill.firstTokens);
			if (!explicitSlice) repeatReads.set(event.toolCallId, skill);
			repaint();
			return undefined;
		} catch {
			return undefined;
		}
	});

	// 重复 read 换成指针：内容还在上文，没必要再花一次 token
	pi.on("tool_result", (event) => {
		try {
			if (event.toolName !== "read") return undefined;
			const skill = repeatReads.get(event.toolCallId);
			if (!skill) return undefined;
			repeatReads.delete(event.toolCallId);
			const where = skill.path ? shortPath(skill.path, sessionCwd) : skill.name;
			return {
				content: [
					{
						type: "text" as const,
						text: `[缓存] ${where} 已在本次会话读过，内容仍在上下文里，不再重复返回以节省 token。需要原文时用 offset/limit 精确重读。`,
					},
				],
			};
		} catch {
			return undefined;
		}
	});

	// 压缩之后上文的技能全文可能已经被裁掉 → 缓存失效，下次重新注入
	pi.on("session_compact", async () => {
		delivered.clear();
		loadedThisSession.clear();
		repeatReads.clear();
		repaint();
	});

	pi.on("session_shutdown", async () => {
		unsubscribeInput?.();
		unsubscribeInput = undefined;
		removeDock();
		activeTui = undefined;
		navTui = undefined;
		nav.active = false;
	});

	pi.registerCommand("panel", {
		description: "资源面板：/panel [dock|rail|widget|off|refresh|width N|reset]",
		handler: async (args, ctx) => {
			const want = (args ?? "").trim().toLowerCase();

			if (!want) {
				// 空分区该往哪放文件：只在 /panel 里给（栏里写会被截断，也长期占地方）
				const empty: string[] = [];
				const where = (label: string, path: string) => `${label}（放 ${path}）`;
				if (snap.contextFiles.length === 0)
					empty.push(where("Context", shortPath(join(getAgentDir(), "AGENTS.md"), sessionCwd)));
				if (snap.skills.length === 0)
					empty.push(where("Skills", `${shortPath(join(getAgentDir(), "skills"), sessionCwd)}/<name>/SKILL.md`));
				if (snap.mcp.length === 0) empty.push(where("MCP", shortPath(join(getAgentDir(), "mcp.json"), sessionCwd)));
				if (snap.extensions.length === 0)
					empty.push(where("Extensions", shortPath(join(getAgentDir(), "extensions"), sessionCwd)));
				const summary = `resources-panel: ${mode} · 栏宽 ${panelWidth} 列 · ${snap.extensions.length} 个扩展 · ${snap.skills.length} 个技能`;
				ctx.ui.notify(empty.length ? `${summary}\n空分区：${empty.join(" · ")}` : summary, "info");
				return;
			}
			if (want === "refresh") {
				refresh(ctx);
				ctx.ui.notify("resources-panel refreshed", "info");
				return;
			}
			if (want === "reset") {
				stats = {};
				saveStats(stats);
				delivered.clear();
				loadedThisSession.clear();
				repeatReads.clear();
				repaint();
				ctx.ui.notify("技能统计与缓存已清空", "info");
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
				ctx.ui.notify("用法：/panel dock | rail | widget | off | refresh | width N | reset", "error");
				return;
			}
			mode = want;
			state = { mode, width: panelWidth };
			saveState(state);
			if (mode === "off") nav.active = false;
			refresh(ctx, true);
			ctx.ui.notify(`resources-panel: ${mode}`, "info");
		},
	});
}
