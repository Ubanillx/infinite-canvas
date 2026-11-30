import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import path from "node:path";

import { toolDescriptions, toolInputSchemas, toolNames, type ToolName } from "../canvas/schemas.js";
import { AGENT_PROMPT, loadConfig, type CanvasAgentConfig, VERSION } from "../config.js";

type CanvasAgentToolResponse = { ok?: boolean; result?: unknown; error?: string };

/** 启动通过标准输入输出通信的 MCP 服务。 */
export async function startMcpServer() {
    const server = createMcpServer(loadConfig(true));
    await server.connect(new StdioServerTransport());
}

/** 注册同一份工具契约，传输连接由启动入口提供。 */
export function createMcpServer(config: CanvasAgentConfig) {
    const server = new McpServer({ name: "canvas-agent", version: VERSION }, { instructions: AGENT_PROMPT });
    toolNames.forEach((name) => registerCanvasTool(server, config, name));
    return server;
}

/** 向 MCP Server 注册单个 Canvas Agent 工具。 */
function registerCanvasTool(server: McpServer, config: CanvasAgentConfig, name: ToolName) {
    const schema = toolInputSchemas[name];
    const readOnlyHint = /^(platform_get_context|canvas_(list_projects|get_project|list_folders|get_state|get_selection|export_snapshot|director_scene)|prompts_(search|list|get)|assets_(list|get)|templates_(list|get|export)|media_get|generation_(get_status|list_results|get_result)|workbench_(image|video)_get_config)$/.test(name);
    server.registerTool(name, { description: toolDescriptions[name], inputSchema: schema.shape, annotations: { readOnlyHint, ...(name.includes("delete") ? { destructiveHint: true } : {}) } }, async (input: unknown) => {
        const result = await postCanvasAgentTool(config, name, schema.parse(input));
        return { content: [{ type: "text" as const, text: JSON.stringify(result, null, 2) }], ...(result && typeof result === "object" && !Array.isArray(result) ? { structuredContent: result as Record<string, unknown> } : {}) };
    });
}

/** 将 MCP 工具调用转发到本地 Canvas Agent HTTP 服务。 */
async function postCanvasAgentTool(config: CanvasAgentConfig, name: ToolName, input: unknown) {
    const workspaceId = workspaceIdFromRuntime();
    const headers: Record<string, string> = {
        "content-type": "application/json",
        "x-canvas-agent-token": config.token,
    };
    if (/^[0-9a-f-]{36}$/i.test(workspaceId)) headers["x-infinite-canvas-workspace"] = workspaceId;
    const res = await fetch(`${config.url}/api/tools`, { method: "POST", headers, body: JSON.stringify({ name, input }) });
    const body = (await res.json()) as CanvasAgentToolResponse;
    if (!res.ok || !body.ok) throw new Error(body.error || "tool call failed");
    return body.result;
}

/** app-server 启动 MCP 子进程时通常不会转发自定义环境变量，但会使用线程 cwd。 */
function workspaceIdFromRuntime() {
    const fromEnv = String(process.env.INFINITE_CANVAS_WORKSPACE_ID || "").trim();
    if (/^[0-9a-f-]{36}$/i.test(fromEnv)) return fromEnv;
    const fromCwd = path.basename(path.resolve(process.cwd()));
    return /^[0-9a-f-]{36}$/i.test(fromCwd) ? fromCwd : "";
}
