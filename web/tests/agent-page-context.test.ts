import { expect, test } from "bun:test";

import { formatAgentPageContext } from "../src/lib/agent/agent-page-context";
import { CanvasNodeType } from "../src/types/canvas";

test("formats the opened canvas with the current workspace, engine and selected node IDs", () => {
    const node = { id: "image-1", type: CanvasNodeType.IMAGE, title: "图片", position: { x: 0, y: 0 }, width: 10, height: 20 };
    const context = formatAgentPageContext({
        engine: "codex",
        workspace: { id: "workspace-1", role: "editor" },
        pathname: "/canvas/project-1",
        canvas: { projectId: "project-1", nodes: [node, { ...node, id: "image-2" }], selectedNodeIds: ["image-2", "image-1"] },
    });
    expect(context).toBe("\n\n[当前页面上下文]\n此快照仅供只读参考，编辑前仍须调用 canvas_get_state 读取实时状态。\n引擎：codex\n工作区：workspaceId=workspace-1，role=editor\n路由：/canvas/project-1\n已打开画布 projectId=project-1，节点数=2，选中节点=image-2、image-1");
});

test("shows Pi and viewer restrictions and how to open a canvas from a non-canvas page", () => {
    const context = formatAgentPageContext({ engine: "pi", workspace: { id: "shared", role: "viewer" }, pathname: "/image", canvas: null });
    expect(context).toContain("引擎：pi（无 Shell 或本地文件工具）");
    expect(context).toContain("workspaceId=shared，role=viewer（只读，禁止调用写入工具）");
    expect(context).toContain("路由：/image");
    expect(context).toContain("当前页未打开画布（需先 site_navigate 打开 /canvas/:id 才能执行画布编辑工具）");
});

test("distinguishes an empty open canvas from a page without a canvas", () => {
    const context = formatAgentPageContext({ engine: "codex", workspace: null, pathname: "/canvas/empty", canvas: { projectId: "empty", nodes: [], selectedNodeIds: [] } });
    expect(context).toContain("workspaceId=无，role=未知");
    expect(context).toContain("已打开画布 projectId=empty，节点数=0，选中节点=无");
});
