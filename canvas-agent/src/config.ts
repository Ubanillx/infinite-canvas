import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const DEFAULT_PORT = 17371;
export const CONFIG_DIR = path.join(os.homedir(), ".infinite-canvas");
export const CONFIG_FILE = path.join(CONFIG_DIR, "canvas-agent.json");
export const VERSION = readPackageVersion();
export const SHARED_AGENT_PROMPT = fs.readFileSync(new URL("../agent-instructions.md", import.meta.url), "utf8");
export const PI_AGENT_PROMPT = `${SHARED_AGENT_PROMPT.trimEnd()}

## Pi 引擎

你是 Pi。介绍身份时使用 Pi，只使用画布和平台工具。没有 Shell、本地文件读写、Python 或 Office 执行能力，也不支持非图片附件。不要编造命令、文件路径或调用依赖本地文件与命令的流程。用户需要解析本地文件、检查像素 Alpha、裁切原图或转换 Office 文档时，请引导用户切换到 Codex。`;

export const CODEX_AGENT_PROMPT = `${SHARED_AGENT_PROMPT.trimEnd()}

## Codex 引擎

- 画布、项目、提示词、素材、模板、媒体和生成操作必须使用 \`infinite-canvas\` MCP 工具，禁止用 Shell 绕过 MCP。仅在用户明确要求 Codex 内置生图或 ImageGen 时才使用内置生图，结果已自动插入画布时不要重复创建节点。
- \`cwd\` 是隔离的会话工作区，不是源码仓库。禁止探查或读取 \`/app\`、\`/data\`、\`~/.infinite-canvas\`、\`~/.codex\`、其他工作区、环境变量中的秘密、浏览器 Cookie 或密钥。默认沙箱为 \`networkAccess: false\`，禁止运行联网命令、用 \`curl\` 或 HTTP 请求访问站点 \`/api/*\`、猜测媒体接口，或用 \`pip\`、\`apt\`、\`npm install\` 等安装软件包。
- 仅在两种情况下使用 Shell 或本地工具：读取并处理当前工作区 \`.infinite-canvas/files/\` 下的非图片附件，或处理 \`canvas_export_image\` 导出的画布原图。使用附件提供的绝对路径或导出返回的 \`file.path\`，多图节点可用 \`imageId\` 指定原图。只做与输入有关的分析或处理，如 Alpha 检查、裁切、蒙版、OCR 或文档转换。需要透明背景时，仅在模型支持时使用 \`background: "transparent"\`，用 \`canvas-image-info\` 检查实际透明像素；未检查须说明。
- 将处理结果写入当前工作区的 \`artifacts/\`，用绝对路径通过 \`canvas_import_artifact\` 导入图片或文本类文件。PDF 或 Office 文档先渲染为 PNG 或提取为文本、Markdown。每份产物只导入一次。`
    + (process.env.INFINITE_CANVAS_OFFICE_TOOLS === "1" ? "\n- 容器已预装 Python/Pillow、Office/PDF/OCR 和媒体处理工具。处理上述输入时可查阅工具说明 `/usr/local/lib/infinite-canvas/office-tools.md`，仅使用其中符合当前限制的命令。`python` 和 `python3` 指向预装依赖的环境。" : "");
export const AGENT_PROMPT = CODEX_AGENT_PROMPT;
const initializedWorkspaces = new Set<string>();
const requestWorkspaceStates = new Map<string, SiteWorkspaceConfig>();

export type AgentEngine = "codex" | "pi";
export type SiteWorkspaceConfig = { workspacePath: string; activeThreadId?: string; engine?: AgentEngine; activeThreads?: Partial<Record<AgentEngine, string>>; pinnedThreadIds?: string[] };
export type CanvasAgentConfig = { url: string; token: string; origins?: string[]; workspace?: SiteWorkspaceConfig; workspaces?: Record<string, SiteWorkspaceConfig> };

/** 读取本地 Canvas Agent 配置，仅在文件不存在时生成默认配置。 */
export function loadConfig(create = false, configFile = CONFIG_FILE, configDir = CONFIG_DIR): CanvasAgentConfig {
    let raw: string;
    try {
        raw = fs.readFileSync(configFile, "utf8");
    } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") throw error;
        const config = { url: `http://127.0.0.1:${Number(process.env.PORT) || DEFAULT_PORT}`, token: crypto.randomBytes(18).toString("hex") };
        if (create) writeConfigFile(configDir, configFile, config);
        return config;
    }
    return JSON.parse(raw) as CanvasAgentConfig;
}

/** 将 Canvas Agent 配置写入用户配置目录。 */
export function saveConfig(config: CanvasAgentConfig) {
    writeConfigFile(CONFIG_DIR, CONFIG_FILE, config);
}

/** 写入配置并强制目录 0700、文件 0600，包括纠正已有宽松权限。 */
export function writeConfigFile(dir: string, file: string, config: CanvasAgentConfig) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const temporary = `${file}.${process.pid}.${crypto.randomUUID()}.tmp`;
    try {
        fs.writeFileSync(temporary, JSON.stringify(config, null, 2), { mode: 0o600 });
        fs.chmodSync(temporary, 0o600);
        fs.renameSync(temporary, file);
        fs.chmodSync(dir, 0o700);
        fs.chmodSync(file, 0o600);
    } finally {
        try { fs.unlinkSync(temporary); } catch { /* The rename moved it or no file was created. */ }
    }
}

/** 确保站点级 Codex 工作空间存在并已初始化。 */
export function ensureSiteWorkspace(config: CanvasAgentConfig): SiteWorkspaceConfig {
    const current = config.workspace;
    if (current?.workspacePath) {
        const workspacePath = resolveWorkspacePath(current.workspacePath);
        initializeWorkspace(workspacePath);
        return { ...current, workspacePath };
    }
    const workspacePath = path.join(CONFIG_DIR, "codex-workspaces", "site");
    const next = { workspacePath };
    initializeWorkspace(workspacePath);
    saveConfig({ ...config, workspace: next });
    config.workspace = next;
    return { workspacePath };
}

/** 为已通过站点网关认证的工作区请求返回独立的 Codex 工作目录。 */
export function ensureRequestWorkspace(config: CanvasAgentConfig, workspaceId?: string, userId?: string): SiteWorkspaceConfig {
    const normalized = validUuid(workspaceId);
    if (!normalized) return ensureSiteWorkspace(config);
    const normalizedUser = validUuid(userId);
    const scopeId = normalizedUser ? `${normalized}:${normalizedUser}` : normalized;
    const current = requestWorkspaceStates.get(scopeId);
    if (current) {
        initializeWorkspace(current.workspacePath);
        return current;
    }
    const workspacePath = normalizedUser
        ? path.join(CONFIG_DIR, "codex-workspaces", normalized, "users", normalizedUser)
        : path.join(CONFIG_DIR, "codex-workspaces", normalized);
    const workspace: SiteWorkspaceConfig = { ...config.workspaces?.[scopeId], workspacePath };
    requestWorkspaceStates.set(scopeId, workspace);
    initializeWorkspace(workspacePath);
    return workspace;
}

/** 更新指定请求工作区的活跃线程，不污染全局站点配置。 */
export function updateRequestWorkspace(config: CanvasAgentConfig, workspaceId: string, patch: Partial<SiteWorkspaceConfig>, userId?: string) {
    const normalized = validUuid(workspaceId);
    if (!normalized) return updateSiteWorkspace(config, patch);
    const normalizedUser = validUuid(userId);
    const scopeId = normalizedUser ? `${normalized}:${normalizedUser}` : normalized;
    const current = ensureRequestWorkspace(config, normalized, normalizedUser);
    const next = { ...current, ...patch, workspacePath: current.workspacePath };
    const nextWorkspaces = { ...config.workspaces, [scopeId]: next };
    saveConfig({ ...config, workspaces: nextWorkspaces });
    config.workspaces = nextWorkspaces;
    requestWorkspaceStates.set(scopeId, next);
    initializeWorkspace(next.workspacePath);
    return next;
}

/** 更新站点级 Codex 工作空间配置。 */
export function updateSiteWorkspace(config: CanvasAgentConfig, patch: Partial<SiteWorkspaceConfig>) {
    const current = ensureSiteWorkspace(config);
    const workspacePath = patch.workspacePath ? resolveWorkspacePath(patch.workspacePath) : current.workspacePath;
    const next = { ...current, ...patch, workspacePath };
    initializeWorkspace(workspacePath);
    saveConfig({ ...config, workspace: next });
    config.workspace = next;
    return config.workspace;
}

const STRICT_UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

/** 严格校验并小写规范化 UUID，避免大小写分叉产生重复运行时。 */
export function normalizeUuid(value?: string) {
    const normalized = String(value || "").trim();
    return STRICT_UUID.test(normalized) ? normalized.toLowerCase() : "";
}

function validUuid(value?: string) {
    return normalizeUuid(value);
}


function initializeWorkspace(workspacePath: string) {
    if (initializedWorkspaces.has(workspacePath)) return;
    fs.mkdirSync(workspacePath, { recursive: true, mode: 0o700 });
    const instructionsFile = path.join(workspacePath, "AGENTS.md");
    const current = fs.existsSync(instructionsFile) ? fs.readFileSync(instructionsFile, "utf8") : "";
    if (!current.trim() || current.startsWith("# Infinite Canvas Agent")) fs.writeFileSync(instructionsFile, CODEX_AGENT_PROMPT);
    initializedWorkspaces.add(workspacePath);
}

/** 将用户输入的工作空间路径解析为绝对路径。 */
function resolveWorkspacePath(value: string) {
    if (value === "~") return os.homedir();
    if (value.startsWith("~/")) return path.join(os.homedir(), value.slice(2));
    return path.resolve(value);
}

/** 从当前包信息中读取 Canvas Agent 版本号。 */
function readPackageVersion() {
    try {
        const pkg = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version?: string };
        return pkg.version || "0.0.0";
    } catch {
        return "0.0.0";
    }
}
