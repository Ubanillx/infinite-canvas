import type { ZodIssue } from "zod";

import { toolInputSchemas, toolNames, type ToolName } from "./schemas.js";
import type { CanvasNode, CanvasSnapshot } from "./types.js";

const requestIdHint = "请提供唯一 requestId，重试或核对时复用同一 ID";

/** 判断传入名称是否为已注册的画布工具。 */
export function isToolName(name: unknown): name is ToolName {
    return typeof name === "string" && toolNames.includes(name as ToolName);
}

/** 按工具名称校验并解析调用参数。 */
export function parseToolInput(name: ToolName, input: unknown) {
    const result = toolInputSchemas[name].safeParse(input ?? {});
    if (!result.success) {
        const hint = name === "canvas_get_tool_result" ? "。请使用画布工具返回的原 UUID；查询持久化生成任务请调用 generation_get_status" : "";
        throw new Error(`工具 ${name} 参数错误：${result.error.issues.map(formatToolInputIssue).join("；")}${hint}`);
    }
    if (name === "workbench_image_generate" || name === "workbench_video_generate") {
        const { run, requestId } = result.data as { run?: boolean; requestId?: string };
        if (run !== false && !requestId?.trim()) throw new Error(`工具 ${name} 参数错误：requestId 为必填项，${requestIdHint}`);
    }
    return result.data;
}

function formatToolInputIssue(issue: ZodIssue) {
    const field = issue.path.at(-1);
    const hint = field === "workspaceId" ? "，请从当前页面上下文获取或先调用 platform_get_context 读取 workspace.id"
        : field === "requestId" ? `，${requestIdHint}` : "";
    return `${issue.path.join(".") || "输入"} ${toolInputIssueReason(issue)}${hint}`;
}

function toolInputIssueReason(issue: ZodIssue): string {
    switch (issue.code) {
        case "invalid_type": return `${issue.received === "undefined" ? "为必填项，" : ""}应为 ${issue.expected}`;
        case "invalid_enum_value": return `可选值为 ${issue.options.join("、")}`;
        case "invalid_union_discriminator": return `可选值为 ${issue.options.join("、")}`;
        case "invalid_union": {
            const types = issue.unionErrors.flatMap((error) => error.issues.flatMap((item) => item.code === "invalid_type" && item.path.length === issue.path.length ? [item.expected] : []));
            return types.length ? `应为 ${[...new Set(types)].join(" 或 ")}` : issue.unionErrors[0].issues.map(formatToolInputIssue).join("，");
        }
        case "too_small":
            if (issue.type === "string" && issue.minimum === 1) return "不能为空";
            return `应${issue.inclusive ? "至少为" : "大于"} ${issue.minimum}${issue.type === "array" ? " 项" : ""}`;
        case "invalid_string": return `应符合 ${typeof issue.validation === "string" ? issue.validation : "字段"} 格式`;
        default: return issue.message;
    }
}

// MCP 与 Pi 共用图文结果，缩略图不重复写入模型的文本上下文。
export function toolResultContent(name: string, result: unknown) {
    if (name === "assets_get" && result && typeof result === "object" && "preview" in result) {
        const { preview, ...detail } = result;
        if (preview && typeof preview === "object" && "type" in preview && preview.type === "image"
            && "mimeType" in preview && typeof preview.mimeType === "string" && preview.mimeType.startsWith("image/")
            && "data" in preview && typeof preview.data === "string") {
            return { detail, image: { type: "image" as const, mimeType: preview.mimeType, data: preview.data } };
        }
    }
    return { detail: result, image: undefined };
}

/** 压缩画布快照，避免向 Agent 返回过长的节点内容。 */
export function compactCanvasState(state: CanvasSnapshot | null) {
    if (!state) throw new Error("当前没有已连接画布");
    return { ...state, nodes: (state.nodes || []).map(compactNode) };
}

/** 压缩单个画布节点的元数据内容。 */
export function compactNode(node: CanvasNode) {
    const metadata = { ...(node.metadata || {}) };
    if (typeof metadata.content === "string" && metadata.content.length > 240) metadata.content = `${metadata.content.slice(0, 120)}...`;
    return { id: node.id, type: node.type, title: node.title, position: node.position, width: node.width, height: node.height, metadata };
}

/** 计算新节点在当前画布右侧的默认横坐标。 */
export function nextCanvasX(state: CanvasSnapshot | null) {
    const nodes = state?.nodes || [];
    return nodes.length ? Math.max(...nodes.map((node) => node.position.x + node.width)) + 80 : 0;
}
