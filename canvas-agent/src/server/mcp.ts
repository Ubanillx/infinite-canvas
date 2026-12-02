import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema, type Tool } from "@modelcontextprotocol/sdk/types.js";
import path from "node:path";
import { zodToJsonSchema } from "zod-to-json-schema";

import { toolDescriptions, toolInputSchemas, toolNames, type ToolName } from "../canvas/schemas.js";
import { isToolName, parseToolInput } from "../canvas/tools.js";
import { SHARED_AGENT_PROMPT, loadConfig, type CanvasAgentConfig, VERSION } from "../config.js";

type CanvasAgentToolResponse = { ok?: boolean; result?: unknown; error?: string };

/** 启动通过标准输入输出通信的 MCP 服务。 */
export async function startMcpServer() {
    const server = createMcpServer(loadConfig(true));
    await server.connect(new StdioServerTransport());
}

/** 注册同一份工具契约，传输连接由启动入口提供。 */
export function createMcpServer(config: CanvasAgentConfig) {
    const server = new Server({ name: "canvas-agent", version: VERSION }, { instructions: SHARED_AGENT_PROMPT, capabilities: { tools: { listChanged: true } } });
    server.setRequestHandler(ListToolsRequestSchema, () => ({ tools: toolNames.map(canvasToolDefinition) }));
    // Validate here so MCP clients receive the same field-level guidance as Pi and HTTP clients.
    server.setRequestHandler(CallToolRequestSchema, async ({ params: { name, arguments: input } }) => {
        try {
            if (!isToolName(name)) throw new Error(`未知工具：${name}`);
            const result = await postCanvasAgentTool(config, name, parseToolInput(name, input));
            return { content: [{ type: "text" as const, text: JSON.stringify(result, null, 2) }], ...(result && typeof result === "object" && !Array.isArray(result) ? { structuredContent: result as Record<string, unknown> } : {}) };
        } catch (error) {
            return { isError: true, content: [{ type: "text" as const, text: error instanceof Error ? error.message : String(error) }] };
        }
    });
    return server;
}

function canvasToolDefinition(name: ToolName): Tool {
    const inputSchema = zodToJsonSchema(toolInputSchemas[name], { strictUnions: true }) as Tool["inputSchema"];
    const readOnlyHint = /^(platform_get_context|canvas_(list_projects|get_project|list_folders|get_state|get_selection|export_snapshot|director_scene)|prompts_(search|list|get)|color_books_query|assets_(list|get)|templates_(list|get|export)|media_get|generation_(get_status|list_results|get_result)|workbench_(image|video)_get_config)$/.test(name);
    return { name, description: toolDescriptions[name], inputSchema, annotations: { readOnlyHint, ...(name.includes("delete") ? { destructiveHint: true } : {}) }, execution: { taskSupport: "forbidden" } };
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
