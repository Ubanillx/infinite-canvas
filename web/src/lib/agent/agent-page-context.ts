import type { CanvasAgentSnapshot } from "@/lib/canvas/canvas-agent-ops";
import type { WorkspaceAccess } from "@/lib/workspace";
import type { AgentEngine } from "@/stores/use-agent-store";

type AgentPageContext = {
    engine: AgentEngine;
    workspace: Pick<WorkspaceAccess, "id" | "role"> | null;
    pathname: string;
    canvas: Pick<CanvasAgentSnapshot, "projectId" | "nodes" | "selectedNodeIds"> | null;
};

export function formatAgentPageContext({ engine, workspace, pathname, canvas }: AgentPageContext) {
    return [
        "\n\n[当前页面上下文]",
        "此快照仅供只读参考，编辑前仍须调用 canvas_get_state 读取实时状态。",
        `引擎：${engine}${engine === "pi" ? "（无 Shell 或本地文件工具）" : ""}`,
        `工作区：workspaceId=${workspace?.id ?? "无"}，role=${workspace?.role ?? "未知"}${workspace?.role === "viewer" ? "（只读，禁止调用写入工具）" : ""}`,
        `路由：${pathname}`,
        canvas
            ? `已打开画布 projectId=${canvas.projectId}，节点数=${canvas.nodes.length}，选中节点=${canvas.selectedNodeIds.join("、") || "无"}`
            : "当前页未打开画布（需先 site_navigate 打开 /canvas/:id 才能执行画布编辑工具）",
    ].join("\n");
}
