import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema, type Tool } from "@modelcontextprotocol/sdk/types.js";
import { zodToJsonSchema } from "zod-to-json-schema";

import { toolDescriptions, toolInputSchemas, toolNames, type ToolName } from "../canvas/schemas.js";
import { isToolName, parseToolInput, toolResultContent } from "../canvas/tools.js";
import { SHARED_AGENT_PROMPT, loadConfig, normalizeUuid, type CanvasAgentConfig, VERSION } from "../config.js";
import { runtimeScopeFromCwd, type CodexWorkspaceScope } from "../agent/codex-client.js";

type CanvasAgentToolResponse = { ok?: boolean; result?: unknown; error?: string };

/** 启动通过标准输入输出通信的 MCP 服务。 */
export async function startMcpServer() {
    const server = createMcpServer(loadConfig(false));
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
            const { detail, image } = toolResultContent(name, result);
            const content = [{ type: "text" as const, text: JSON.stringify(detail, null, 2) }, ...(image ? [image] : [])];
            return { content, ...(detail && typeof detail === "object" && !Array.isArray(detail) ? { structuredContent: detail as Record<string, unknown> } : {}) };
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
    const scope = resolveMcpScope();
    const headers: Record<string, string> = {
        "content-type": "application/json",
        "x-canvas-agent-token": config.token,
    };
    if (scope.workspaceId) headers["x-infinite-canvas-workspace"] = scope.workspaceId;
    if (scope.userId) headers["x-infinite-canvas-user"] = scope.userId;
    const res = await fetch(`${config.url}/api/tools`, { method: "POST", headers, body: JSON.stringify({ name, input }) });
    const body = (await res.json()) as CanvasAgentToolResponse;
    if (!res.ok || !body.ok) throw new Error(body.error || "tool call failed");
    return body.result;
}

export function resolveMcpScope(argv = process.argv, env = process.env, cwd = process.cwd()): CodexWorkspaceScope {
    const option = (name: string) => {
        const index = argv.indexOf(name);
        if (index < 0) return { present: false, value: "" };
        return { present: true, value: normalizeUuid(argv[index + 1]) };
    };
    const argWorkspace = option("--workspace");
    const argUser = option("--user");
    const envWorkspaceRaw = String(env.INFINITE_CANVAS_WORKSPACE_ID || "").trim();
    const envUserRaw = String(env.INFINITE_CANVAS_USER_ID || "").trim();
    const envWorkspace = normalizeUuid(envWorkspaceRaw);
    const envUser = normalizeUuid(envUserRaw);
    const cwdScope = runtimeScopeFromCwd(cwd);
    const workspaceId = argWorkspace.value || envWorkspace || cwdScope.workspaceId || "";
    const userId = argUser.value || envUser || cwdScope.userId || "";
    if ((argUser.present && !argUser.value) || (envUserRaw && !envUser)) {
        throw new Error("MCP 用户作用域标识无效");
    }
    if (userId && !workspaceId) {
        throw new Error("MCP 缺少工作区作用域标识");
    }
    return {
        ...(workspaceId ? { workspaceId } : {}),
        ...(userId ? { userId } : {}),
    };
}
