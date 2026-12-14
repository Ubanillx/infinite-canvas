import { isSiteTool, SITE_TOOL_LABELS } from "@/lib/agent/agent-site-tools";
import i18n from "@/i18n";
import { summarizeCanvasAgentOps, type CanvasAgentOp } from "@/lib/canvas/canvas-agent-ops";
import type { CanvasResourceReference } from "@/lib/canvas/canvas-resource-references";
import { randomId } from "@/lib/utils";
import { resolveAgentMessageAssetUrl } from "@/services/api/canvas-agent";
import { useAgentStore, type AgentAttachment, type AgentChatItem, type AgentEventLog, type AgentMessageAttachment, type AgentTokenUsage } from "@/stores/use-agent-store";
import type { AgentChatAttachment } from "./agent-chat-message";
import { contextTokenCount } from "./agent-usage";
export const REASONING_PLACEHOLDER = i18n.t("agent.events.analyzing");

export type AgentEventPayload = {
    agent?: string;
    type?: string;
    threadId?: string;
    thread_id?: string;
    turnId?: string;
    turn_id?: string;
    sourceClientId?: string;
    replayed?: boolean;
    item?: AgentEventItem;
    error?: { message?: string };
    message?: string;
    status?: string;
    model_context_window?: number;
    modelContextWindow?: number;
    explanation?: unknown;
    plan?: unknown;
    usage?: Record<string, unknown>;
    duration_ms?: number;
};
export type AgentEventItem = {
    id?: string;
    type?: string;
    text?: unknown;
    delta?: unknown;
    message?: unknown;
    server?: string;
    tool?: string;
    status?: string;
    arguments?: unknown;
    result?: unknown;
    error?: { message?: string };
    command?: unknown;
    cwd?: unknown;
    aggregatedOutput?: unknown;
    exitCode?: unknown;
    durationMs?: unknown;
    contentItems?: unknown;
    success?: unknown;
    changes?: unknown;
    summary?: unknown;
    query?: unknown;
    action?: unknown;
    path?: unknown;
    savedPath?: unknown;
    revisedPrompt?: unknown;
};
export type AgentUserDetail = { kind: string; status: string; rows?: Array<{ label: string; value: string }>; output?: string; files?: Array<{ path: string; action?: string }>; tasks?: Array<{ step: string; status: string }>; explanation?: string };

export type AgentLogContext = { endpoint: string; connected: boolean; enabled: boolean; activity: string; waiting: boolean; sending: boolean; messages: number; pendingTool?: string };

export function agentMessageToChatMessage(item: AgentChatItem, endpoint: string, token: string) {
    return { ...item, meta: item.role === "user" || item.role === "assistant" ? undefined : item.meta, attachments: item.attachments?.map((attachment) => agentAttachmentToChatAttachment(attachment, endpoint, token)) };
}

export function agentAttachmentToChatAttachment(item: AgentMessageAttachment & { uploadState?: "uploading" | "ready" | "failed"; progress?: number }, endpoint: string, token: string): AgentChatAttachment {
    return {
        id: item.id,
        name: item.name,
        kind: item.kind || "image",
        ...(item.fileId ? { fileId: item.fileId } : {}),
        ...(item.size ? { size: item.size } : {}),
        ...(item.uploadState ? { uploadState: item.uploadState } : {}),
        ...(item.progress === undefined ? {} : { progress: item.progress }),
        url: item.fileId ? "" : resolveAgentMessageAssetUrl(endpoint, token, item.dataUrl || item.url || ""),
    };
}

/** 回复标题跟随当前引擎，避免 Pi 模式下仍显示 Codex。 */
export function agentReplyTitle(engine: "codex" | "pi") {
    return i18n.t(engine === "pi" ? "agent.panel.enginePi" : "agent.panel.engineCodex");
}

export function formatAgentEvent(event: AgentEventPayload): Omit<AgentChatItem, "id"> | null {
    const item = event.item;
    if (event.type === "item.completed" && item?.type === "agent_message") return { role: "assistant", title: agentReplyTitle(useAgentStore.getState().engine), text: stringText(item.text) };
    return null;
}

export function formatAgentActivity(event: AgentEventPayload): Omit<AgentChatItem, "id"> | null {
    const item = event.item;
    if (!item || (event.type !== "item.started" && event.type !== "item.completed")) return null;
    const completed = event.type === "item.completed";
    const status = String(item.status || (completed ? "completed" : "inProgress"));
    const failed = Boolean(mcpToolError(item)) || item.success === false || ["failed", "error"].includes(status);
    const itemStatus = failed ? "failed" : status;
    if (item.type === "reasoning") {
        const text = readableText(item.summary);
        if (completed && !text) return null;
        return { role: "tool", title: tr("reasoning"), text: text || activityPlaceholder(item.type), detail: { kind: "reasoning", status: itemStatus } };
    }
    if (item.type === "plan") {
        const text = stringText(item.text);
        if (completed && !text && !item.error?.message) return null;
        return { role: "tool", title: tr("plan"), text: item.error?.message || text || activityPlaceholder(item.type), detail: { kind: "plan", status: itemStatus, ...(item.error?.message ? { output: item.error.message } : {}) } };
    }
    if (item.type === "command_execution") {
        const command = stringText(item.command);
        const text = command || (completed ? tr(failed ? "commandFailed" : "commandCompleted") : activityPlaceholder(item.type));
        return { role: "tool", title: tr("executeCommand"), text, detail: commandActivityDetail(item, itemStatus) };
    }
    if (item.type === "file_change") {
        const files = activityFiles(item.changes);
        return { role: "tool", title: tr("editFiles"), text: item.error?.message || fileActivitySummary(files, completed), detail: { kind: "file", status: itemStatus, files, ...(item.error?.message ? { output: item.error.message } : {}) } };
    }
    if (item.type === "web_search") {
        return { role: "tool", title: tr("searchWeb"), text: item.error?.message || webSearchSummary(item), detail: { kind: "search", status: itemStatus, rows: webSearchDetailRows(item), ...(item.error?.message ? { output: item.error.message } : {}) } };
    }
    if (item.type === "image_view") return { role: "tool", title: tr("viewImage"), text: item.error?.message || stringText(item.path) || tr(completed ? "imageViewed" : "viewingImage"), detail: { kind: "image", status: itemStatus, ...(item.error?.message ? { output: item.error.message } : {}) } };
    if (item.type === "image_generation") {
        return { role: "tool", title: tr("imageGeneration"), text: item.error?.message || tr(completed ? failed ? "imageFailed" : "imageCompleted" : "generatingImage"), detail: { kind: "image", status: itemStatus, savedPath: item.savedPath, ...(item.error?.message ? { output: item.error.message } : {}) } };
    }
    if (item.type === "context_compaction") return { role: "tool", title: tr("compactContext"), text: item.error?.message || tr(completed ? "contextCompacted" : "compactingContext"), detail: { kind: "context", status: itemStatus, ...(item.error?.message ? { output: item.error.message } : {}) } };
    if (isMcpToolItem(item)) {
        const name = String(item.tool || "");
        return { role: "tool", title: toolName(name), text: completed ? mcpToolError(item) || toolSummary(item) : tr("toolRunning", { action: toolAction(name) }), detail: toolDetail(item, itemStatus) };
    }
    if (item.type === "dynamic_tool_call") {
        const name = String(item.tool || "");
        const title = toolName(name);
        return {
            role: "tool",
            title,
            text: completed ? item.error?.message || readableText(item.contentItems) : tr("toolRunning", { action: toolAction(name) }),
            detail: toolDetail(item, itemStatus),
        };
    }
    if (item.type === "collab_tool_call") return { role: "tool", title: tr("collaboration"), text: item.error?.message || tr(completed ? failed ? "collaborationFailed" : "collaborationCompleted" : "collaborating"), detail: { kind: "tool", status: itemStatus, ...(item.error?.message ? { output: item.error.message } : {}) } };
    return null;
}

export function formatAgentPlan(event: AgentEventPayload): Omit<AgentChatItem, "id"> | null {
    const tasks = planTasks(event.plan);
    if (!tasks.length) return null;
    const completed = tasks.filter((item) => item.status === "completed").length;
    return {
        role: "tool",
        title: tr("progress"),
        text: tr("progressCount", { completed, total: tasks.length }),
        detail: { kind: "todo", status: completed === tasks.length ? "completed" : "inProgress", tasks, explanation: stringText(event.explanation) },
    };
}

function planTasks(value: unknown) {
    return (Array.isArray(value) ? value : []).flatMap((item) => {
        const step = stringText(objectField(item, "step")).trim();
        return step ? [{ step, status: stringText(objectField(item, "status")) || "pending" }] : [];
    });
}

export function turnPlanStatus(detail: unknown, turnStatus?: string) {
    const tasks = planTasks(objectField(detail, "tasks"));
    if (turnStatus === "failed") return "failed";
    if (turnStatus === "interrupted") return "interrupted";
    if (tasks.length && tasks.every((item) => item.status === "completed")) return "completed";
    return turnStatus === "completed" ? "finished" : "inProgress";
}

export function activityDeltaFallback(item: AgentEventItem, delta: string): AgentChatItem {
    if (item.type === "command_execution") return { id: item.id || randomId(), role: "tool", title: tr("executeCommand"), text: activityPlaceholder(item.type), detail: { kind: "command", status: "inProgress", output: delta } };
    return { id: item.id || randomId(), role: "tool", title: item.type === "plan" ? tr("plan") : tr("reasoning"), text: delta, detail: { kind: activityKind(item.type), status: "inProgress" } };
}

export function activityPlaceholder(type?: string) {
    if (type === "plan") return tr("planning");
    if (type === "command_execution") return tr("executingCommand");
    return tr("analyzing");
}

export function activityKind(type?: string) {
    if (type === "command_execution") return "command";
    if (type === "plan") return "plan";
    return "reasoning";
}

export function activityDetail(value: unknown, kind: string, status: string): AgentUserDetail {
    const current = value && typeof value === "object" ? (value as Partial<AgentUserDetail>) : {};
    return { kind, status, rows: current.rows, output: current.output, files: current.files, tasks: current.tasks, explanation: current.explanation };
}

function commandActivityDetail(item: AgentEventItem, status: string): AgentUserDetail {
    const rows = [detailRow(tr("workingDirectory"), item.cwd), detailRow(tr("exitStatus"), item.exitCode), durationDetailRow(item.durationMs)].flatMap((row) => (row ? [row] : []));
    const commandStatus = typeof item.exitCode === "number" && item.exitCode !== 0 ? "failed" : status;
    return { kind: "command", status: commandStatus, rows, output: item.error?.message || stringText(item.aggregatedOutput) };
}

function activityFiles(value: unknown) {
    return (Array.isArray(value) ? value : []).flatMap((change) => {
        const path = stringText(objectField(change, "path"));
        return path ? [{ path, action: changeAction(objectField(change, "kind")) }] : [];
    });
}

function fileActivitySummary(files: Array<{ path: string; action?: string }>, completed: boolean) {
    if (!files.length) return tr(completed ? "filesCompleted" : "preparingFiles");
    if (files.length === 1) return tr(completed ? "fileCompleted" : "editingFile", { action: files[0].action || tr("edit"), path: files[0].path });
    const names = files.slice(0, 3).map((file) => file.path).join(", ");
    return tr(completed ? "filesEdited" : "editingFiles", { count: files.length, names, more: files.length > 3 ? tr("andMore") : "" });
}

function webSearchSummary(item: AgentEventItem) {
    const action = item.action;
    const type = stringText(objectField(action, "type"));
    if (type === "openPage") return tr("openPage", { url: stringText(objectField(action, "url")) });
    if (type === "findInPage") return tr("findInPage", { pattern: stringText(objectField(action, "pattern")) || tr("content") });
    return tr("search", { query: stringText(item.query) || stringText(objectField(action, "query")) || tr("relatedInfo") });
}

function webSearchDetailRows(item: AgentEventItem) {
    const action = item.action;
    return [detailRow(tr("keyword"), item.query || objectField(action, "query")), detailRow(tr("webpage"), objectField(action, "url"))].flatMap((row) => (row ? [row] : []));
}

function readableText(value: unknown): string {
    if (typeof value === "string") return value.trim();
    if (Array.isArray(value)) return value.map(readableText).filter(Boolean).join("\n");
    if (!value || typeof value !== "object") return "";
    return readableText(objectField(value, "text"));
}

function detailRow(label: string, value: unknown) {
    return value === undefined || value === null || value === "" ? null : { label, value: String(value) };
}

function durationDetailRow(value: unknown) {
    const duration = Number(value || 0);
    return duration > 0 ? { label: tr("duration"), value: tr("seconds", { value: (duration / 1000).toFixed(1) }) } : null;
}

function changeAction(value: unknown) {
    if (value === "add") return tr("add");
    if (value === "delete") return tr("delete");
    return tr("edit");
}

export function parseEventData<T>(event: Event) {
    try {
        return JSON.parse((event as MessageEvent).data) as T;
    } catch {
        return null;
    }
}

export function isCurrentThreadEvent(event: { threadId?: string; thread_id?: string; agent?: string }) {
    const threadId = event.threadId || event.thread_id || "";
    const current = useAgentStore.getState();
    return Boolean(threadId) && threadId === current.activeThreadId && (!event.agent || event.agent === current.engine) && current.conversation.engine === current.engine;
}

export function registerLiveAgentTurn(
    event: { replayed?: boolean; threadId?: string; thread_id?: string; turnId?: string; turn_id?: string },
    authoritativeTurns: ReadonlySet<string>,
    liveTurns: Set<string>,
) {
    const threadId = event.threadId || event.thread_id || "";
    const turnId = event.turnId || event.turn_id || "";
    const key = threadId && turnId ? `${threadId}\0${turnId}` : "";
    if (event.replayed && key && authoritativeTurns.has(key)) return false;
    if (key) liveTurns.add(key);
    return true;
}

export function formatLogText(logs: AgentEventLog[], context: AgentLogContext) {
    const head = [
        tr("diagnostics"),
        tr("address", { endpoint: context.endpoint }),
        tr("connection", { connection: tr(context.connected ? "online" : context.enabled ? "connecting" : "disabled"), status: context.activity }),
        tr("messageTool", { messages: context.messages, tool: context.pendingTool ? toolName(context.pendingTool) : tr("none") }),
    ].join("\n");
    const body = logs.map((item) => `${item.time} ${item.title}${item.text && item.text !== item.title ? ` · ${item.text}` : ""}`).join("\n");
    return [head, body || tr("noLogs")].join("\n\n");
}

export function formatLogJson(logs: AgentEventLog[], context: AgentLogContext) {
    return JSON.stringify({ context, logs: logs.map(({ time, title, text, raw }) => ({ time, title, text, raw })) }, null, 2);
}

export function formatAgentEventLog(event: AgentEventPayload) {
    const item = event.item;
    if (event.type === "thread.started") return { title: tr("threadCreated"), text: shortId(event.thread_id) };
    if (event.type === "turn.started") return { title: tr("turnStarted"), text: shortId(event.turn_id) };
    if (event.type === "plan.updated") {
        const tasks = planTasks(event.plan);
        return { title: tr("progressUpdated"), text: tr("progressCount", { completed: tasks.filter((item) => item.status === "completed").length, total: tasks.length }) };
    }
    if (event.type === "turn.completed" && event.status === "failed") return { title: tr("turnFailed"), text: agentErrorView(event.error?.message).text };
    if (event.type === "turn.completed") return { title: tr(event.status === "interrupted" ? "turnStopped" : "turnCompleted"), text: turnSummary(event) };
    if (event.type === "turn.failed" || event.type === "error") return { title: tr("turnFailed"), text: agentErrorView(event.message || event.error?.message).text };
    if (event.type === "item.started" && isMcpToolItem(item)) return { title: tr("toolCalled"), text: toolName(String(item?.tool || "")) };
    if (event.type === "item.completed" && isMcpToolItem(item)) {
        const error = mcpToolError(item);
        return { title: tr(error ? "toolFailed" : "toolCompleted"), text: `${toolName(String(item.tool || ""))}${error ? ` · ${error}` : ""}` };
    }
    if (event.type === "item.completed" && item?.type === "agent_message") return { title: tr("replyReceived"), text: compactText(stringText(item.text)) };
    return null;
}

function turnSummary(event: AgentEventPayload) {
    return event.duration_ms ? tr("seconds", { value: (event.duration_ms / 1000).toFixed(1) }) : tr("completed");
}

export function agentErrorView(value: unknown) {
    const text = normalizeText(value);
    if (/selected model is at capacity/i.test(text)) return { title: tr("modelBusy"), text: tr("modelBusyDescription") };
    return { title: tr("taskFailed"), text: text || tr("taskFailedDescription") };
}

export function eventUsage(event: AgentEventPayload): AgentTokenUsage {
    const input = numberField(event.usage, "input_tokens");
    const cached = numberField(event.usage, "cached_input_tokens");
    const contextWindow = positiveNumber(event.usage, "model_context_window")
        || positiveNumber(event.usage, "context_window")
        || positiveNumber(event.usage, "contextWindow")
        || positiveNumber(event, "model_context_window")
        || positiveNumber(event, "modelContextWindow");
    return {
        input,
        cached,
        output: numberField(event.usage, "output_tokens"),
        contextTokens: contextTokenCount(input, cached, event.agent || "", typeof event.usage?.context_tokens === "number" ? event.usage.context_tokens : undefined),
        ...(contextWindow ? { contextWindow } : {}),
    };
}

function positiveNumber(value: unknown, key: string) {
    const number = Number(value && typeof value === "object" ? (value as Record<string, unknown>)[key] : 0);
    return Number.isFinite(number) && number > 0 ? number : 0;
}

function shortId(value?: string) {
    return value ? value.slice(0, 8) : "";
}

export function compactText(value: string, maxLength = 120) {
    const text = value.replace(/\s+/g, " ").trim();
    return text.length > maxLength ? `${text.slice(0, maxLength)}…` : text;
}

export function isConnectionErrorMessage(item: AgentChatItem) {
    return item.role === "error" && /连接失败|无法连接本地 Agent|本地 Agent 连接失败/.test(item.text);
}

export function toolName(name: string) {
    if (name === "imagegen" || name.endsWith("__imagegen")) return tr("tools.generateImage");
    if (name === "view_image" || name.endsWith("__view_image")) return tr("tools.viewImage");
    if (name === "exec" || name === "exec_command" || name.endsWith("__exec_command")) return tr("tools.executeCommand");
    if (name === "apply_patch" || name.endsWith("__apply_patch")) return tr("tools.editFiles");
    if (name === "web__run" || name.endsWith("__web__run")) return tr("tools.searchWeb");
    if (toolTranslationKeys[name]) return tr(`tools.${toolTranslationKeys[name]}`);
    if (isSiteTool(name)) return SITE_TOOL_LABELS[name];
    return name ? tr("toolNamed", { name }) : tr("toolOperation");
}

const toolTranslationKeys: Record<string, string> = {
    canvas_create_palette_node: "createPalette",
    canvas_create_material_node: "createMaterial",
    canvas_apply_ops: "canvasOps", canvas_get_state: "readCanvas", canvas_get_selection: "readSelection", canvas_export_snapshot: "exportSnapshot", canvas_create_node: "createNode", canvas_create_attachment_nodes: "addAttachments", canvas_import_artifact: "importArtifact", canvas_export_image: "exportImage", canvas_create_text_node: "createText", canvas_create_text_nodes: "createTexts", canvas_create_config_node: "createConfig", canvas_create_image_prompt_flow: "createImageFlow", canvas_create_generation_flow: "createGenerationFlow", canvas_generate_text: "generateText", canvas_generate_image: "generateImage", canvas_generate_video: "generateVideo", canvas_generate_audio: "generateAudio", canvas_update_node: "updateNode", canvas_update_node_text: "updateText", canvas_move_nodes: "moveNodes", canvas_resize_node: "resizeNode", canvas_delete_nodes: "deleteNodes", canvas_connect_nodes: "connectNodes", canvas_select_nodes: "selectNodes", canvas_set_viewport: "setViewport", canvas_run_generation: "runGeneration", site_navigate: "openPage",
};

function siteToolSummary(name: string, result: unknown, input: unknown) {
    const data = result && typeof result === "object" ? (result as Record<string, unknown>) : {};
    if (name === "site_navigate") return tr("openedRoute", { route: routeName(stringText(objectField(input, "path")) || "/") });
    if (name === "canvas_list_projects") return tr("canvasCount", { count: numberField(data, "total") });
    if (name === "prompts_search") return tr("promptCount", { count: numberField(data, "total") });
    if (name === "color_books_query") return tr("colorMatches", { count: numberField(data, "totalMatches") });
    if (name === "assets_list") return tr("assetCount", { count: numberField(data, "total") });
    if (name === "assets_add") return tr("assetAdded");
    if (name === "generation_get_status") {
        const summary = data.summary && typeof data.summary === "object" ? (data.summary as Record<string, unknown>) : {};
        return tr("generationStatus", { total: numberField(data, "total"), queued: numberField(summary, "queued"), running: numberField(summary, "running") + numberField(summary, "submitting") + numberField(summary, "archiving"), succeeded: numberField(summary, "succeeded"), failed: numberField(summary, "failed"), partial: numberField(summary, "partial"), attention: numberField(summary, "needs_attention") });
    }
    if (name === "workbench_image_generate" || name === "workbench_video_generate") return typeof data.note === "string" ? data.note : tr("workbenchExecuted");
    if (name === "workbench_image_get_config" || name === "workbench_video_get_config") return tr("workbenchConfigRead");
    if (data.status === "committed") return `${toolName(name)} · ${typeof data.revision === "number" ? `revision ${data.revision}` : "✓"}`;
    if (isSiteTool(name)) return SITE_TOOL_LABELS[name];
    return "";
}

function isMcpToolItem(item?: AgentEventItem): item is AgentEventItem & { type: "mcp_tool_call" } {
    return item?.type === "mcp_tool_call";
}

export function toolDetail(item: AgentEventItem | undefined, status: string): AgentUserDetail {
    const name = String(item?.tool || "");
    const error = mcpToolError(item);
    return { kind: "tool", status: error ? "failed" : status, rows: toolInputRows(name, item?.arguments), ...(error ? { output: error } : {}) };
}

function mcpToolError(item?: AgentEventItem) {
    if (item?.error?.message) return item.error.message;
    if (item?.type !== "mcp_tool_call") return "";
    if (objectField(item.result, "isError") !== true && item.success !== false && !["failed", "error"].includes(item.status || "")) return "";
    const content = objectField(item.result, "content");
    const text = Array.isArray(content) ? content.map((part) => stringText(objectField(part, "text"))).filter(Boolean).join("\n") : "";
    return text || stringText(item.result) || tr("toolFailed");
}

export function toolCallDetail(name: string, input: unknown, status: string, error = ""): AgentUserDetail {
    return { kind: "tool", status, rows: toolInputRows(name, input), ...(error ? { output: error } : {}) };
}

function toolInputRows(name: string, input: unknown) {
    input = parseToolArguments(input);
    if (/^workbench_(image|video)_generate$/.test(name) || name === "generation_resume_task") {
        return [
            detailRow(tr("workspaceId"), objectField(input, "workspaceId")),
            detailRow(tr("taskId"), objectField(input, "taskId")),
            detailRow(tr("requestId"), objectField(input, "requestId")),
            detailRow(tr("textContent"), objectField(input, "prompt")),
        ].flatMap((row) => row ? [row] : []);
    }
    if (/^(canvas_(get|create|update|delete)_(project|folder)|prompts_(get|create|update|delete)|assets_(add|get|create|update|delete)|templates_(get|create|update|delete|instantiate|insert|export|import)|media_(get|import))$/.test(name)) {
        return [
            detailRow(tr("workspaceId"), objectField(input, "workspaceId")),
            detailRow(tr("resourceId"), objectField(input, "projectId") || objectField(input, "folderId") || objectField(input, "assetId") || objectField(input, "id")),
            detailRow(tr("templateId"), objectField(input, "templateId")),
            detailRow(tr("sourceProjectId"), objectField(input, "sourceProjectId")),
            detailRow(tr("mediaStorageKey"), objectField(input, "storageKey")),
            detailRow(tr("selectionNodeIds"), objectField(input, "selectionNodeIds")),
            detailRow(tr("resourceTitle"), objectField(input, "title") || objectField(objectField(objectField(input, "package"), "template"), "title")),
            detailRow(tr("parentFolderId"), objectField(input, "folderId") ?? objectField(input, "parentId")),
            detailRow(tr("textContent"), objectField(input, "prompt") || objectField(input, "content")),
            detailRow(tr("shared"), objectField(input, "shared")),
        ].flatMap((row) => row ? [row] : []);
    }
    if (name === "canvas_export_image") return [detailRow(tr("nodeId"), objectField(input, "nodeId")), detailRow(tr("imageId"), objectField(input, "imageId"))].flatMap((row) => row ? [row] : []);
    if (name === "canvas_director_scene" || name === "canvas_director_orbit") return [
        detailRow("画布", objectField(input, "projectId")),
        detailRow("导演台节点", objectField(input, "nodeId")),
        detailRow("目标对象", objectField(input, "targetName") ? `${objectField(input, "targetName")} (${objectField(input, "targetObjectId")})` : objectField(input, "targetObjectId")),
        detailRow("镜头数量", objectField(input, "count")),
        detailRow("距离", objectField(input, "distance")),
        detailRow("高度", objectField(input, "height")),
        detailRow("添加到场景", objectField(input, "apply") === true ? "是" : "仅预览"),
    ].flatMap((row) => row ? [row] : []);
    if (name === "site_navigate") return [detailRow(tr("targetPage"), routeName(stringText(objectField(input, "path")) || "/"))].flatMap((row) => (row ? [row] : []));
    if (name === "prompts_search") return [detailRow(tr("searchContent"), objectField(input, "keyword") || objectField(input, "query"))].flatMap((row) => (row ? [row] : []));
    if (name === "canvas_create_text_node") return [detailRow(tr("textContent"), objectField(input, "text"))].flatMap((row) => (row ? [row] : []));
    if (name === "canvas_apply_ops") return [detailRow(tr("operationContent"), summarizeCanvasAgentOps((objectField(input, "ops") as CanvasAgentOp[] | undefined) || []))].flatMap((row) => (row ? [row] : []));
    if (name === "canvas_create_attachment_nodes") return [detailRow(tr("imageCount"), Array.isArray(objectField(input, "attachmentIds")) ? (objectField(input, "attachmentIds") as unknown[]).length : 0)].flatMap((row) => (row ? [row] : []));
    if (name === "canvas_import_artifact") return [detailRow(tr("artifactPath"), stringText(objectField(input, "path")))].flatMap((row) => (row ? [row] : []));
    return [];
}

export function toolSummary(item?: AgentEventItem) {
    const result = parseToolResult(item?.result);
    const name = String(item?.tool || "");
    if (name === "site_navigate" || isSiteTool(name)) return siteToolSummary(name, result, parseToolArguments(item?.arguments));
    const nodeField = objectField(result, "nodes");
    const connectionField = objectField(result, "connections");
    const nodes = Array.isArray(nodeField) ? nodeField : [];
    const connections = Array.isArray(connectionField) ? connectionField : [];
    if (name === "canvas_get_state") return Array.isArray(nodeField) || Array.isArray(connectionField) ? canvasContentSummary(nodes, connections.length) : tr("canvasRead");
    if (name === "canvas_get_selection") return tr("selectionRead");
    return "";
}

function canvasContentSummary(nodes: unknown[], connections: number) {
    const counts = nodes.reduce<Record<string, number>>((result, node) => {
        const type = stringText(objectField(node, "type")) || "other";
        result[type] = (result[type] || 0) + 1;
        return result;
    }, {});
    const known = new Set(["text", "image", "config", "video", "audio", "group"]);
    const other = Object.entries(counts).reduce((total, [type, count]) => total + (known.has(type) ? 0 : count), 0);
    const parts = [
        counts.text ? tr("textNodes", { count: counts.text }) : "",
        counts.image ? tr("imageNodes", { count: counts.image }) : "",
        counts.config ? tr("configNodes", { count: counts.config }) : "",
        counts.video ? tr("videoNodes", { count: counts.video }) : "",
        counts.audio ? tr("audioNodes", { count: counts.audio }) : "",
        counts.group ? tr("groupNodes", { count: counts.group }) : "",
        other ? tr("otherNodes", { count: other }) : "",
        connections ? tr("connections", { count: connections }) : "",
    ].filter(Boolean);
    return parts.length ? parts.join(i18n.language === "zh-CN" ? "、" : ", ") : tr("emptyCanvas");
}

export function toolAction(name: string) {
    const label = toolName(name);
    return tr("executeTool", { tool: label });
}

export function routeName(path: string) {
    if (path === "/") return tr("routes.home");
    if (path === "/canvas") return tr("routes.canvas");
    if (path.startsWith("/canvas/")) return tr("routes.canvasProject");
    if (path.startsWith("/image")) return tr("routes.image");
    if (path.startsWith("/video")) return tr("routes.video");
    if (path.startsWith("/prompts")) return tr("routes.prompts");
    if (path.startsWith("/assets")) return tr("routes.assets");
    if (path.startsWith("/config")) return tr("routes.config");
    return path;
}

export function workingActivity(item?: AgentChatItem) {
    const status = String(objectField(item?.detail, "status") || "");
    const output = stringText(objectField(item?.detail, "output"));
    const key = `${item?.id || "waiting"}-${status}-${item?.text || ""}-${output.length}`;
    if (item?.role !== "tool") return { key, text: tr("thinking") };
    if (["inProgress", "in_progress", "running", "pending"].includes(status)) return { key, text: tr("operationRunning", { operation: item.title || tr("toolOperation") }) };
    if (item.title === toolName("canvas_get_state")) return { key, text: tr("organizingCanvas", { engine: agentReplyTitle(useAgentStore.getState().engine) }) };
    return { key, text: tr("operationCompleted", { operation: item.title || tr("toolOperation"), engine: agentReplyTitle(useAgentStore.getState().engine) }) };
}

export function currentPlanMessage(messages: AgentChatItem[]) {
    for (let index = messages.length - 1; index >= 0; index--) {
        const message = messages[index];
        if (isPlanMessage(message)) return message;
        if (message.role === "user") return;
    }
}

export function latestPlanMessage(messages: AgentChatItem[]) {
    for (let index = messages.length - 1; index >= 0; index--) {
        if (isPlanMessage(messages[index])) return messages[index];
    }
}

export function isPlanMessage(message: AgentChatItem) {
    return message.role === "tool" && objectField(message.detail, "kind") === "todo";
}

function parseToolResult(result: unknown) {
    const content = objectField(result, "content");
    const text = Array.isArray(content)
        ? content
              .map((item) => objectField(item, "text"))
              .filter((item): item is string => typeof item === "string")
              .join("\n")
        : "";
    try {
        return text ? JSON.parse(text) : result;
    } catch {
        return text || result;
    }
}

export function normalizeText(value: unknown) {
    if (typeof value === "string") return value.trim();
    if (value instanceof Error) return value.message;
    if (value == null) return "";
    return JSON.stringify(value, null, 2);
}

export function stringText(value: unknown) {
    return typeof value === "string" ? value : "";
}

export function objectField(value: unknown, key: string) {
    return value && typeof value === "object" ? (value as Record<string, unknown>)[key] : undefined;
}

function numberField(value: unknown, key: string) {
    const field = objectField(value, key);
    return typeof field === "number" ? field : 0;
}

export function promptWithAttachments(text: string, attachments: AgentAttachment[]) {
    return text || (attachments.length ? tr("attachmentPrompt") : "");
}

export function promptWithCanvasReferences(text: string, references: CanvasResourceReference[]) {
    if (!references.length) return text;
    const task = text || i18n.t("agent.runtime.canvasReferenceTask");
    const list = references.map((item, index) => {
        const nodeType = item.nodeType && item.nodeType !== item.kind ? `, nodeType=${JSON.stringify(item.nodeType)}` : "";
        const summary = compactText(item.summary || (!item.companionText ? item.text : "") || "", 400);
        return `${index + 1}. mention=${JSON.stringify(`@${item.label}`)}, nodeId=${JSON.stringify(item.nodeId)}, title=${JSON.stringify(item.title)}, type=${item.kind}${nodeType}${summary ? `, summary=${JSON.stringify(summary)}` : ""}`;
    }).join("\n");
    const imageHint = references.some((item) => item.kind === "image" && item.attachImage !== false) ? i18n.t("agent.runtime.canvasReferenceImageHint") : "";
    return [i18n.t("agent.runtime.canvasReferencePrompt", { task, list, imageHint }), ...references.flatMap(({ companionText }) => companionText ? [companionText] : [])].join("\n\n");
}

export function attachmentPayloadBytes(attachments: AgentAttachment[]) {
    return attachments.reduce((total, item) => total + (item.kind === "image" ? item.dataUrl.length : 0), 0);
}

export function formatBytes(bytes: number) {
    return bytes > 1024 * 1024 ? `${(bytes / 1024 / 1024).toFixed(1)}MB` : `${Math.ceil(bytes / 1024)}KB`;
}

export function isCanvasWriteTool(name: string) {
    return name === "canvas_apply_ops" || name === "canvas_director_orbit" || name === "canvas_create_attachment_nodes" || name === "canvas_import_artifact"
        || /^canvas_(create|update|delete)_(project|folder)$/.test(name)
        || /^prompts_(create|update|delete)$/.test(name)
        || /^assets_(add|create|update|delete|prepare_background)$/.test(name)
        || /^templates_(create|update|delete|instantiate|insert|import)$/.test(name)
        || /^workbench_(image|video)_generate$/.test(name) || name === "generation_resume_task"
        || name === "media_import";
}

function parseToolArguments(value: unknown) {
    if (typeof value !== "string") return value;
    try {
        return JSON.parse(value) as unknown;
    } catch {
        return {};
    }
}

export function agentMessageId(threadId: string, turnId: string, itemId: string) {
    return `${threadId}:${turnId}:${itemId}`;
}

export function scopeChatItem(item: AgentChatItem, threadId: string, turnId: string, engine?: "codex" | "pi") {
    const scopeTurnId = turnId || "pending";
    const prefix = `${threadId || "local"}:${scopeTurnId}:`;
    const sourceItemId = item.itemId || (item.id.startsWith(prefix) ? item.id.slice(prefix.length) : item.id);
    const itemId = item.role === "user" ? "synthetic:user" : sourceItemId;
    return { ...item, id: agentMessageId(threadId || "local", scopeTurnId, itemId), itemId, threadId, turnId, ...(engine ? { engine } : {}) };
}

export function bindPendingTurnMessages(messages: AgentChatItem[], threadId: string, turnId: string) {
    const index = messages.findLastIndex((item) => item.role === "user" && item.threadId === threadId && !item.turnId);
    if (index < 0) return messages;
    return messages.map((item, itemIndex) => itemIndex === index ? scopeChatItem(item, threadId, turnId) : item);
}

export function upsertAgentMessage(messages: AgentChatItem[], item: AgentChatItem) {
    const index = messages.findIndex((current) => current.id === item.id);
    if (index < 0) return [...messages, item];
    const current = messages[index];
    const next = { ...current, ...item, ...mergeLocalMessageMetadata(current, item) };
    return messages.map((message, itemIndex) => itemIndex === index ? next : message);
}

export function mergeAgentMessages(snapshot: AgentChatItem[], current: AgentChatItem[], threadId: string, liveTurnKeys: ReadonlySet<string>, engine?: "codex" | "pi") {
    let messages = [...snapshot];
    current.filter((item) => item.threadId === threadId && (!engine || item.engine === engine)).forEach((item) => {
        const live = Boolean(item.turnId && liveTurnKeys.has(`${threadId}\0${item.turnId}`));
        const index = messages.findIndex((message) => message.id === item.id);
        if (index < 0) {
            if (!item.turnId || live) messages = upsertAgentMessage(messages, item);
            return;
        }
        const history = messages[index];
        const metadata = mergeLocalMessageMetadata(history, item);
        const next = live ? { ...history, ...item, ...metadata } : { ...history, ...metadata };
        messages = messages.map((message, itemIndex) => itemIndex === index ? next : message);
    });
    return messages;
}

export function normalizeHistoryMessages(messages: AgentChatItem[], engine?: "codex" | "pi") {
    return messages
        .filter((item) => (normalizeText(item.text) || item.role === "tool") && item.itemId && item.threadId && item.turnId)
        .map(({ streamId: _streamId, ...item }) => scopeChatItem({ ...item, text: normalizeText(item.text) } as AgentChatItem, item.threadId!, item.turnId!, engine));
}

function mergeLocalMessageMetadata(current: AgentChatItem, incoming: AgentChatItem) {
    return {
        attachments: incoming.attachments || current.attachments,
        canvasReferences: incoming.canvasReferences || current.canvasReferences,
        skill: incoming.skill || current.skill,
    };
}

export function reasoningActivityText(items: Record<string, string>, fallback = "") {
    const summaries = Object.values(items).map((item) => item.trim()).filter(isReasoningSummary);
    return summaries.join("\n\n") || fallback || REASONING_PLACEHOLDER;
}

export function isReasoningSummary(value = "") {
    const text = value.trim();
    return Boolean(text && text !== REASONING_PLACEHOLDER && text !== "已完成分析");
}

export function mergeStreamText(prefix: string, incoming: string) {
    if (!prefix || incoming.startsWith(prefix)) return incoming || prefix;
    if (!incoming || prefix.startsWith(incoming)) return prefix;
    return incoming.length >= prefix.length ? incoming : prefix;
}

function tr(key: string, options?: Record<string, unknown>) {
    const path = `agent.events.${key}`;
    const extraPath = `agent.eventExtra.${key}`;
    return i18n.t(i18n.exists(path) ? path : i18n.exists(extraPath) ? extraPath : `agent.eventMore.${key}`, options);
}
