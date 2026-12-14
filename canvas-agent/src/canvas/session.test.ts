import { EventEmitter } from "node:events";
import type { ServerResponse } from "node:http";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import test from "node:test";

import { fileCenterFor } from "../agent/file-center.js";
import { CanvasSession } from "./session.js";
import { piToolNames, siteToolNames, toolDescriptions, toolInputSchemas, toolNames } from "./schemas.js";

test("平台管理工具在画布库也可分发，并原样返回服务端提交回执", async (t) => {
    const session = new CanvasSession();
    const client = connect(session, "library");
    t.after(() => client.close());
    const target = { workspaceId: "workspace-a" };
    const cases = [
        ["platform_get_context", {}],
        ["canvas_list_projects", target],
        ["canvas_get_project", { ...target, projectId: "p" }],
        ["canvas_create_project", { ...target, title: "New" }],
        ["canvas_update_project", { ...target, projectId: "p", title: "Updated" }],
        ["canvas_delete_project", { ...target, projectId: "p" }],
        ["canvas_list_folders", target],
        ["canvas_create_folder", { ...target, title: "Folder" }],
        ["canvas_update_folder", { ...target, folderId: "f", parentId: null }],
        ["canvas_delete_folder", { ...target, folderId: "f" }],
        ["prompts_list", target],
        ["prompts_get", { ...target, id: "prompt" }],
        ["prompts_create", { ...target, title: "Title", prompt: "Text" }],
        ["prompts_update", { ...target, id: "prompt", shared: false }],
        ["prompts_delete", { ...target, id: "prompt" }],
        ["assets_list", target],
        ["assets_add", { ...target, kind: "text", title: "Text", content: "Content" }],
        ["assets_get", { ...target, assetId: "asset" }],
        ["assets_prepare_background", { ...target, assetId: "background:lake-como", imageIndex: 2 }],
        ["assets_create", { ...target, kind: "image", title: "Image", imageUrl: "https://example.com/image.png" }],
        ["assets_update", { ...target, assetId: "asset", note: "Updated" }],
        ["assets_delete", { ...target, assetId: "asset" }],
        ["templates_list", target],
        ["templates_get", { ...target, templateId: "template" }],
        ["templates_create", { ...target, projectId: "p", title: "Template" }],
        ["templates_update", { ...target, templateId: "template", title: "Updated" }],
        ["templates_delete", { ...target, templateId: "template" }],
        ["templates_instantiate", { ...target, templateId: "template" }],
        ["templates_insert", { ...target, templateId: "template", projectId: "p" }],
        ["templates_export", { ...target, templateId: "template" }],
        ["templates_import", { ...target, package: { version: 1 } }],
        ["media_get", { ...target, storageKey: "image:one" }],
        ["media_import", { ...target, kind: "image", dataUrl: "data:image/png;base64,aQ==" }],
        ["generation_list_results", { ...target, source: "all" }],
        ["generation_get_result", { ...target, source: "image", id: "result" }],
        ["generation_resume_task", { ...target, taskId: "task" }],
    ] as const;
    for (const [name, input] of cases) {
        const pending = session.callTool(name, input);
        const event = client.events("tool_call").at(-1);
        assert.equal(field(event, "name"), name);
        assert.deepEqual(field(event, "input"), input);
        const receipt = { status: "committed", workspaceId: "workspace-a", revision: 7, id: "saved" };
        session.resolveResult("library", { requestId: String(field(event, "requestId")), connectionId: String(field(event, "connectionId")), result: receipt });
        assert.deepEqual(await pending, receipt);
    }
});

test("画布工具请求携带正在运行的轮次归属，轮次外请求保持可用", async (t) => {
    const session = new CanvasSession("thread-1");
    const client = connect(session, "canvas");
    t.after(() => client.close());
    session.updateState(snapshot("project-1"), "canvas");
    session.setCodexState({ busy: true, threadId: "thread-1", turnId: "turn-1" });
    const first = session.callTool("canvas_apply_ops", { ops: [{ type: "add_node", nodeType: "text" }] });
    const call = await waitForEvent(client, "tool_call");
    assert.equal(field(call, "threadId"), "thread-1");
    assert.equal(field(call, "turnId"), "turn-1");
    session.resolveResult("canvas", { requestId: String(field(call, "requestId")), connectionId: String(field(call, "connectionId")), result: snapshot("project-1") });
    await first;
    session.setCodexState({ busy: false });
    const second = session.callTool("canvas_apply_ops", { ops: [] });
    const outside = client.events("tool_call").at(-1);
    assert.equal(field(outside, "turnId"), undefined);
    session.resolveResult("canvas", { requestId: String(field(outside, "requestId")), connectionId: String(field(outside, "connectionId")), result: snapshot("project-1") });
    await second;
});

test("色卡查询无需画布，CMF 创建工具在双引擎注册并返回新节点 ID", async (t) => {
    const session = new CanvasSession();
    const client = connect(session, "cmf");
    t.after(() => client.close());
    const input = { family: "wood", matchHex: "#abc", limit: 3 };
    const query = session.callTool("color_books_query", input);
    const call = client.event("tool_call");
    assert.equal(field(call, "name"), "color_books_query");
    assert.deepEqual(field(call, "input"), input);
    const colors = { totalMatches: 1, matches: [{ code: "CMF-081" }] };
    session.resolveResult("cmf", { requestId: String(field(call, "requestId")), connectionId: String(field(call, "connectionId")), result: colors });
    assert.deepEqual(await query, colors);
    const before = snapshot("cmf-project");
    session.updateState(before, "cmf");
    for (const [type, name, args] of [
        ["palette", "canvas_create_palette_node", { swatches: [{ name: "Oak", hex: "#abc" }] }],
        ["material", "canvas_create_material_node", { category: "wood", storageKey: "image:oak" }],
    ] as const) {
        assert.ok(piToolNames.includes(name) && toolNames.includes(name));
        const pending = session.callTool(name, args);
        const event = client.events("tool_call").at(-1);
        const op = (field(field(event, "input"), "ops") as Array<{ nodeType: typeof type; metadata: Record<string, unknown> }>)[0];
        assert.equal(field(event, "name"), "canvas_apply_ops");
        assert.equal(op.nodeType, type);
        const node = { ...testNode(type), type: op.nodeType, metadata: op.metadata };
        session.resolveResult("cmf", { requestId: String(field(event, "requestId")), connectionId: String(field(event, "connectionId")), result: { ...before, nodes: [...before.nodes, node] } });
        assert.deepEqual(field(await pending, "createdNodeIds"), [type]);
        before.nodes.push(node);
    }
    assert.ok(piToolNames.includes("color_books_query") && siteToolNames.includes("color_books_query"));
});

test("导演台工具仅派发到当前画布中的导演台节点", async (t) => {
    const session = new CanvasSession();
    const client = connect(session, "canvas");
    t.after(() => client.close());
    const current = snapshot("project-1");
    current.nodes.push({ id: "desk", type: "director-desk:studio", title: "3D 导演台" } as (typeof current.nodes)[number]);
    session.updateState(current, "canvas");
    await assert.rejects(session.callTool("canvas_director_scene", { nodeId: "other" }), /导演台节点/);
    const pending = session.callTool("canvas_director_scene", { nodeId: "desk" });
    const event = await waitForEvent(client, "tool_call");
    assert.equal(field(event, "name"), "canvas_director_scene");
    session.resolveResult("canvas", { requestId: String(field(event, "requestId")), connectionId: String(field(event, "connectionId")), result: { objects: [] } });
    assert.deepEqual(await pending, { objects: [] });
});

test("无画布编辑器的连接可执行平台工具，并为画布工具提供导航指引", async (t) => {
    const session = new CanvasSession();
    await assert.rejects(session.callTool("canvas_get_state", {}), /当前没有已连接的网页标签页.*助手已连接/);
    const page = connect(session, "library");
    t.after(() => page.close());
    const connectionId = String(field(page.event("hello"), "connectionId"));
    session.updateState({ hasCanvas: false }, "library", connectionId, 1);
    assert.equal(session.health().hasCanvas, false);
    assert.equal(session.isClientReady("library", connectionId), true);
    const instruction = /当前没有已连接画布.*canvas_list_projects.*site_navigate.*\/canvas\/:id/;
    await assert.rejects(session.callTool("canvas_get_state", {}), instruction);
    await assert.rejects(session.callTool("canvas_apply_ops", { ops: [] }), instruction);
    await assert.rejects(session.callTool("canvas_import_artifact", { path: "/artifacts/notes.md" }), instruction);
    assert.equal(page.events("tool_call").length, 0);

    const context = session.callTool("platform_get_context", {});
    const call = page.event("tool_call");
    assert.equal(field(call, "name"), "platform_get_context");
    session.resolveResult("library", { requestId: String(field(call, "requestId")), connectionId, result: { workspace: { id: "workspace" } } });
    assert.deepEqual(await context, { workspace: { id: "workspace" } });
    session.updateState({ ...snapshot("opened"), hasCanvas: true }, "library", connectionId, 2);
    assert.equal(session.health().hasCanvas, true);
});

test("画布写操作在派发前拒绝缺失节点、已删除节点和无效生成引用", async (t) => {
    const session = new CanvasSession();
    const page = connect(session, "tab");
    t.after(() => page.close());
    session.updateState({ ...snapshot("canvas"), nodes: [testNode("text-existing")] }, "tab");
    await assert.rejects(session.callTool("canvas_update_node", { id: "missing" }), /画布中找不到节点：missing.*canvas_get_state/);
    await assert.rejects(session.callTool("canvas_connect_nodes", { connections: [{ fromNodeId: "a", toNodeId: "b" }] }), /连线失败.*a, b.*canvas_get_state/);
    await assert.rejects(session.callTool("canvas_delete_nodes", { ids: ["text-existing", "ghost"] }), /删除失败.*ghost.*canvas_get_state/);
    await assert.rejects(session.callTool("canvas_run_generation", { nodeId: "missing" }), /触发生成失败.*missing.*canvas_get_state/);
    await assert.rejects(session.callTool("canvas_generate_image", { prompt: "a chair", referenceNodeIds: ["made-up"] }), /连线失败.*made-up/);
    for (const op of [{ id: "text-existing" }, { nodeType: "text" }]) {
        await assert.rejects(session.callTool("canvas_apply_ops", { ops: [{ type: "delete_node", ...op }, { type: "run_generation", nodeId: "text-existing" }] }), /触发生成失败.*text-existing/);
    }
    assert.equal(page.events("tool_call").length, 0);
});

test("画布写入返回压缩快照和派发摘要，并立刻支持引用新增节点", async (t) => {
    const session = new CanvasSession();
    const page = connect(session, "tab");
    t.after(() => page.close());
    const before = { ...snapshot("canvas"), nodes: [testNode("text-exists")] };
    session.updateState(before, "tab");
    const pending = session.callTool("canvas_apply_ops", { ops: [
        { type: "add_node", id: "text-new", nodeType: "text" },
        { type: "update_node", id: "text-new", metadata: { content: "source" } },
        { type: "connect_nodes", fromNodeId: "text-exists", toNodeId: "text-new" },
        { type: "run_generation", nodeId: "text-new", mode: "text", requestId: "generation-1" },
    ] });
    const first = page.event("tool_call");
    assert.equal(field(first, "name"), "canvas_apply_ops");
    const after = { ...before, nodes: [...before.nodes, testNode("text-new", "a".repeat(500))] };
    session.resolveResult("tab", { requestId: String(field(first, "requestId")), connectionId: String(field(first, "connectionId")), result: after });
    assert.deepEqual(await pending, { ...after, nodes: [before.nodes[0], testNode("text-new", `${"a".repeat(120)}...`)], createdNodeIds: ["text-new"], dispatchedGenerations: [{ nodeId: "text-new", mode: "text", requestId: "generation-1" }] });

    const next = session.callTool("canvas_update_node", { id: "text-new", patch: { title: "Edited" } });
    const second = page.events("tool_call").at(-1);
    assert.notEqual(field(second, "requestId"), field(first, "requestId"));
    session.updateState({ hasCanvas: false }, "tab");
    session.resolveResult("tab", { requestId: String(field(second, "requestId")), connectionId: String(field(second, "connectionId")), result: after });
    assert.deepEqual(field(await next, "createdNodeIds"), []);
    assert.equal(session.health().hasCanvas, false);
});

test("管理工具必须显式指定目标工作区，且注册清单没有重复或缺失 schema", async () => {
    assert.equal(new Set(toolNames).size, toolNames.length);
    for (const name of toolNames) {
        assert.ok(toolInputSchemas[name]);
        assert.ok(toolDescriptions[name]);
    }
    const session = new CanvasSession();
    for (const name of ["canvas_create_project", "canvas_list_projects", "prompts_delete", "assets_add", "templates_create", "templates_insert", "templates_import", "media_get", "media_import", "generation_list_results", "generation_get_result", "generation_resume_task", "generation_get_status", "workbench_image_generate", "workbench_video_generate"] as const) {
        await assert.rejects(session.callTool(name, {}), /workspaceId/);
    }
    assert.ok(siteToolNames.includes("platform_get_context"));
});

test("图片导出只从当前 turn 的画布读取并绑定工作区文件，不改变画布", async (t) => {
    const workspace = await fs.mkdtemp(path.join(os.tmpdir(), "canvas-image-export-"));
    t.after(() => fs.rm(workspace, { recursive: true, force: true }));
    const session = new CanvasSession("thread-1", "codex", workspace);
    const first = connect(session, "first");
    const second = connect(session, "second");
    t.after(() => { first.close(); second.close(); });
    const state = { ...snapshot("canvas-first"), nodes: [{ id: "image-1", type: "image" as const, position: { x: 10, y: 20 }, width: 100, height: 100, metadata: { storageKey: "image:original" } }] };
    session.updateState(state, "first");
    session.updateState(snapshot("canvas-second"), "second");
    session.setCodexState({ busy: true, threadId: "thread-1", turnId: "turn-1" });
    session.bindClient("first");
    session.activateClient("second");
    const saved = await fileCenterFor(workspace).save(Readable.from([Buffer.from("image-bytes")]), { name: "image.png", type: "image/png" });

    const result = session.callTool("canvas_export_image", { nodeId: "image-1" });
    const call = await waitForEvent(first, "tool_call");
    assert.equal(field(call, "name"), "canvas_export_image");
    assert.equal(second.event("tool_call"), undefined);
    session.resolveResult("first", { requestId: String(field(call, "requestId")), connectionId: String(field(call, "connectionId")), result: { fileId: saved.fileId } });
    const exported = (await result) as { file: { path: string; threadId: string; type: string } };
    assert.equal(exported.file.path, saved.path);
    assert.equal(exported.file.threadId, "thread-1");
    assert.equal(exported.file.type, "image/png");
    assert.deepEqual(session.canvasStateForClient("first"), { ...state, clientId: "first" });
    await assert.rejects(session.callTool("canvas_export_image", { nodeId: "outside-canvas" }), /当前画布/);
});

test("图片导出拒绝其他工作区文件及其他线程已绑定的文件", async (t) => {
    const workspace = await fs.mkdtemp(path.join(os.tmpdir(), "canvas-image-export-"));
    t.after(() => fs.rm(workspace, { recursive: true, force: true }));
    const session = new CanvasSession("thread-1", "codex", workspace);
    const first = connect(session, "first");
    t.after(() => first.close());
    session.updateState({ ...snapshot("canvas-first"), nodes: [{ id: "image-1", type: "image", position: { x: 0, y: 0 }, width: 100, height: 100 }] }, "first");
    session.setCodexState({ busy: true, threadId: "thread-1", turnId: "turn-1" });
    const saved = await fileCenterFor(workspace).save(Readable.from([Buffer.from("bytes")]), { name: "other.png", type: "image/png", threadId: "thread-other" });
    const result = session.callTool("canvas_export_image", { nodeId: "image-1" });
    const call = await waitForEvent(first, "tool_call");
    session.resolveResult("first", { requestId: String(field(call, "requestId")), connectionId: String(field(call, "connectionId")), result: { fileId: saved.fileId } });
    await assert.rejects(result, /另一会话/);
    const missing = session.callTool("canvas_export_image", { nodeId: "image-1" });
    const next = first.events("tool_call").at(-1);
    session.resolveResult("first", { requestId: String(field(next, "requestId")), connectionId: String(field(next, "connectionId")), result: { fileId: "foreign-workspace-file" } });
    await assert.rejects(missing, /找不到/);
});

test("MCP 读取当前激活网页的画布", async (t) => {
    const session = new CanvasSession();
    const first = connect(session, "first");
    const second = connect(session, "second");
    t.after(() => {
        first.close();
        second.close();
    });
    session.updateState(snapshot("canvas-first"), "first");
    session.updateState(snapshot("canvas-second"), "second");

    session.activateClient("first");
    assert.equal(field(await session.callTool("canvas_get_state", {}), "projectId"), "canvas-first");

    session.activateClient("second");
    assert.equal(field(await session.callTool("canvas_get_state", {}), "projectId"), "canvas-second");
});

test("按精确 clientId 读取画布快照，不受当前焦点影响", (t) => {
    const session = new CanvasSession();
    const first = connect(session, "first");
    const second = connect(session, "second");
    t.after(() => {
        first.close();
        second.close();
    });
    session.updateState(snapshot("canvas-first"), "first");
    session.updateState(snapshot("canvas-second"), "second");
    session.activateClient("second");

    assert.equal(field(session.canvasStateForClient("first"), "projectId"), "canvas-first");
    assert.equal(field(session.canvasStateForClient("second"), "projectId"), "canvas-second");
    assert.equal(session.canvasStateForClient("missing"), null);
    first.close();
    assert.equal(session.canvasStateForClient("first"), null);
});

test("画布写操作只发送给当前激活网页", async (t) => {
    const session = new CanvasSession();
    const first = connect(session, "first");
    const second = connect(session, "second");
    t.after(() => {
        first.close();
        second.close();
    });
    session.updateState(snapshot("canvas-first"), "first");
    session.updateState(snapshot("canvas-second"), "second");
    session.activateClient("second");

    const result = session.callTool("canvas_create_text_node", { text: "只写入第二个画布" });
    const call = second.event("tool_call");
    assert.equal(first.event("tool_call"), undefined);
    assert.equal(field(call, "name"), "canvas_apply_ops");
    session.resolveResult("second", { requestId: String(field(call, "requestId")), connectionId: String(field(call, "connectionId")), result: { ok: true } });
    assert.deepEqual(await result, { ok: true });
});

test("当前 turn 的图片附件可在发起标签页画布创建图片节点", async (t) => {
    const session = new CanvasSession();
    const first = connect(session, "first");
    t.after(() => first.close());
    session.updateState(snapshot("canvas"), "first");
    const dataUrl = "data:image/png;base64,aW1hZ2U=";
    session.setTurnAttachments("first", [{ id: "attachment-1", name: "商品.png", type: "image/png", size: 5, width: 1200, height: 600, dataUrl }]);
    session.bindClient("first");

    const result = session.callTool("canvas_create_attachment_nodes", { attachmentIds: ["attachment-1"], x: 100, y: 200 });
    const call = first.event("tool_call");
    const input = field(call, "input") as Record<string, unknown>;
    const nodes = input.nodes as Array<Record<string, unknown>>;
    assert.equal(field(call, "name"), "canvas_create_attachment_nodes");
    assert.equal(nodes.length, 1);
    assert.equal(nodes[0].attachmentId, "attachment-1");
    assert.equal(nodes[0].title, "商品.png");
    assert.deepEqual(nodes[0].position, { x: 100, y: 200 });
    assert.equal(nodes[0].width, 640);
    assert.equal(nodes[0].height, 320);
    assert.equal("dataUrl" in nodes[0], false);
    assert.equal(session.getTurnAttachment("first", "attachment-1").dataUrl, dataUrl);

    session.resolveResult("first", { requestId: String(field(call, "requestId")), connectionId: String(field(call, "connectionId")), result: { ok: true } });
    const created = (await result) as { nodes: Array<{ id: string; attachmentId: string; title: string }> };
    assert.equal(created.nodes[0].id, nodes[0].id);
    assert.equal(created.nodes[0].attachmentId, "attachment-1");
    session.clearTurnAttachments("first");
    assert.throws(() => session.getTurnAttachment("first", "attachment-1"), {
        message: "找不到本轮图片附件：attachment-1。图片附件 ID 仅在上传当轮有效；如图片已在画布上，请调用 canvas_get_state 使用现有节点 ID。",
    });
});

test("画布图片引用直接复用节点，不能作为新上传的附件读取", () => {
    const session = new CanvasSession();
    session.setTurnAttachments("first", [{ id: "canvas:image-1", dataUrl: "data:image/png;base64,aW1hZ2U=" }]);
    assert.throws(() => session.getTurnAttachment("first", "canvas:image-1"), {
        message: "该图片已是画布现有节点（nodeId=image-1），请直接复用该 nodeId，无需调用 canvas_create_attachment_nodes",
    });
});

test("图片附件只允许发起 turn 的标签页读取和落入画布", async (t) => {
    const session = new CanvasSession();
    const first = connect(session, "first");
    const second = connect(session, "second");
    t.after(() => {
        first.close();
        second.close();
    });
    session.setTurnAttachments("first", [{ id: "attachment-1", name: "商品.png", type: "image/png", dataUrl: "data:image/png;base64,aW1hZ2U=" }]);
    session.bindClient("second");
    session.updateState(snapshot("canvas"), "second");

    await assert.rejects(session.callTool("canvas_create_attachment_nodes", { attachmentIds: ["attachment-1"] }), /发起标签页/);
    assert.throws(() => session.getTurnAttachment("second", "attachment-1"), /发起标签页/);
    assert.equal(first.event("tool_call"), undefined);
    assert.equal(second.event("tool_call"), undefined);
});

test("产物导入只接受工作区内的文本文件并交给当前画布", async (t) => {
    const workspace = await fs.mkdtemp(path.join(os.tmpdir(), "canvas-session-artifact-"));
    t.after(() => fs.rm(workspace, { recursive: true, force: true }));
    await fs.writeFile(path.join(workspace, "summary.md"), "# 摘要\n内容");
    const session = new CanvasSession("", "codex", workspace);
    const first = connect(session, "first");
    t.after(() => first.close());
    session.updateState(snapshot("canvas"), "first");
    session.markConversationRunning("");
    session.setCodexState({ busy: true, threadId: "thread-1", turnId: "turn-1" });

    const result = session.callTool("canvas_import_artifact", { path: path.join(workspace, "summary.md"), title: "摘要" });
    const call = await waitForEvent(first, "tool_call");
    const files = (field(call, "input") as { files: Array<Record<string, unknown>> }).files;
    assert.equal(field(call, "name"), "canvas_import_artifact");
    assert.equal(files.length, 1);
    assert.equal(files[0].kind, "text");
    assert.equal(files[0].title, "摘要");
    assert.equal(files[0].name, "summary.md");
    assert.equal(field(files[0], "path"), undefined);

    session.resolveResult("first", { requestId: String(field(call, "requestId")), connectionId: String(field(call, "connectionId")), result: { ...snapshot("canvas"), nodes: [testNode("text-unrelated"), testNode("text-imported")], createdNodeIds: ["text-imported"] } });
    const fileId = String(files[0].fileId);
    assert.deepEqual(await result, {
        files: [{ fileId, name: "summary.md", kind: "text", nodeId: "text-imported" }],
        nodes: [{ id: "text-imported", fileId, name: "summary.md", kind: "text" }],
    });
});

test("产物导入使用当前会话线程，并可从旧版网页快照恢复新增节点 ID", async (t) => {
    const workspace = await fs.mkdtemp(path.join(os.tmpdir(), "canvas-session-artifact-"));
    t.after(() => fs.rm(workspace, { recursive: true, force: true }));
    const source = path.join(workspace, "photo.png");
    await fs.writeFile(source, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    const session = new CanvasSession("active-thread", "codex", workspace);
    const page = connect(session, "tab");
    t.after(() => page.close());
    const before = { ...snapshot("canvas"), nodes: [testNode("text-existing")] };
    session.updateState(before, "tab");

    const pending = session.callTool("canvas_import_artifact", { path: source });
    const call = await waitForEvent(page, "tool_call");
    const [{ fileId }] = (field(call, "input") as { files: Array<{ fileId: string }> }).files;
    const { file } = await fileCenterFor(workspace).read(fileId);
    assert.equal(file.threadId, "active-thread");
    session.resolveResult("tab", { requestId: String(field(call, "requestId")), connectionId: String(field(call, "connectionId")), result: { ...before, nodes: [...before.nodes, { ...testNode("image-imported"), type: "image" }] } });
    assert.deepEqual(await pending, {
        files: [{ fileId, name: "photo.png", kind: "image", nodeId: "image-imported" }],
        nodes: [{ id: "image-imported", fileId, name: "photo.png", kind: "image" }],
    });
});

test("产物导入回执未知时保留可能已经被画布引用的文件", async (t) => {
    const workspace = await fs.mkdtemp(path.join(os.tmpdir(), "canvas-session-uncertain-artifact-"));
    t.after(() => fs.rm(workspace, { recursive: true, force: true }));
    const source = path.join(workspace, "summary.md");
    await fs.writeFile(source, "# 原稿");
    const session = new CanvasSession("", "codex", workspace);
    const page = connect(session, "first");
    t.after(() => page.close());
    session.updateState(snapshot("canvas"), "first");
    const importing = session.callTool("canvas_import_artifact", { path: source });
    const call = await waitForEvent(page, "tool_call");
    const requestId = String(field(call, "requestId"));
    const fileId = String((field(call, "input") as { files: Array<{ fileId: string }> }).files[0].fileId);
    assert.equal(session.resolveResult("first", { requestId, connectionId: String(field(call, "connectionId")), outcome: "unknown" }), true);
    await assert.rejects(importing, /结果未确认/);
    const retained = await fileCenterFor(workspace).read(fileId);
    assert.equal(retained.data.toString(), "# 原稿");
    assert.deepEqual(await session.callTool("canvas_get_tool_result", { requestId }), { status: "unknown", requestId });
});

test("产物导入拒绝工作区外文件与无工作区的会话", async (t) => {
    const workspace = await fs.mkdtemp(path.join(os.tmpdir(), "canvas-session-artifact-"));
    const outside = path.join(os.tmpdir(), `outside-artifact-${Date.now()}.md`);
    await fs.writeFile(outside, "x");
    t.after(() => Promise.all([fs.rm(workspace, { recursive: true, force: true }), fs.rm(outside, { force: true })]));
    const session = new CanvasSession("", "codex", workspace);
    const first = connect(session, "first");
    t.after(() => first.close());
    session.updateState(snapshot("canvas"), "first");

    await assert.rejects(session.callTool("canvas_import_artifact", { path: outside }), /当前工作区内/);
    await assert.rejects(new CanvasSession().callTool("canvas_import_artifact", { path: outside }), /没有已连接的网页标签页/);
    assert.equal(first.event("tool_call"), undefined);
});

test("tool result is accepted only from the request client", async (t) => {
    const session = new CanvasSession();
    const first = connect(session, "first");
    const second = connect(session, "second");
    t.after(() => {
        first.close();
        second.close();
    });
    session.activateClient("first");

    session.updateState(snapshot("canvas"), "first");
    const result = session.callTool("canvas_create_text_node", { text: "first only" });
    const call = first.event("tool_call");
    const requestId = String(field(call, "requestId"));

    assert.equal(session.resolveResult("second", { requestId, connectionId: String(field(call, "connectionId")), result: { client: "second" } }), false);
    assert.equal(session.resolveResult("first", { requestId, connectionId: String(field(call, "connectionId")), result: { client: "first" } }), true);
    assert.deepEqual(await result, { client: "first" });
});

test("生成状态查询由当前激活网页返回", async (t) => {
    const session = new CanvasSession();
    const first = connect(session, "first");
    const second = connect(session, "second");
    t.after(() => {
        first.close();
        second.close();
    });
    session.activateClient("second");

    const result = session.callTool("generation_get_status", { workspaceId: "workspace-a", scope: "all" });
    const call = second.event("tool_call");
    assert.equal(first.event("tool_call"), undefined);
    assert.equal(field(call, "name"), "generation_get_status");
    assert.deepEqual(field(call, "input"), { workspaceId: "workspace-a", scope: "all" });
    session.resolveResult("second", { requestId: String(field(call, "requestId")), connectionId: String(field(call, "connectionId")), result: { total: 1, tasks: [{ id: "image-1", status: "running" }] } });
    assert.deepEqual(await result, { total: 1, tasks: [{ id: "image-1", status: "running" }] });
});

test("活动网页关闭后回退到仍连接的画布", async (t) => {
    const session = new CanvasSession();
    const first = connect(session, "first");
    const second = connect(session, "second");
    t.after(() => {
        first.close();
        second.close();
    });
    session.updateState(snapshot("canvas-first"), "first");
    session.updateState(snapshot("canvas-second"), "second");
    session.activateClient("second");
    second.close();

    assert.equal(field(await session.callTool("canvas_get_state", {}), "projectId"), "canvas-first");
});

test("closing the active client falls back to the most recently focused client", async (t) => {
    const session = new CanvasSession();
    const first = connect(session, "first");
    const second = connect(session, "second");
    const third = connect(session, "third");
    t.after(() => {
        first.close();
        second.close();
        third.close();
    });
    session.updateState(snapshot("canvas-first"), "first");
    session.updateState(snapshot("canvas-second"), "second");
    session.updateState(snapshot("canvas-third"), "third");
    session.activateClient("third");
    session.activateClient("second");
    second.close();

    assert.equal(field(await session.callTool("canvas_get_state", {}), "projectId"), "canvas-third");
});

test("closing a client preserves its uncertain tool request for a late original receipt", async () => {
    const session = new CanvasSession();
    const first = connect(session, "first");
    session.updateState(snapshot("canvas"), "first");
    const result = session.callTool("canvas_create_text_node", { text: "pending" });
    const call = first.event("tool_call");
    const requestId = String(field(call, "requestId"));
    first.close();

    assert.equal(session.toolResult("first", String(field(call, "connectionId")), requestId).status, "pending");
    assert.equal(session.resolveResult("first", { requestId, connectionId: String(field(call, "connectionId")), result: { saved: true } }), true);
    assert.deepEqual(await result, { saved: true });
});

test("replacing an SSE connection clears the old snapshot while preserving an in-flight tool result", async (t) => {
    const session = new CanvasSession();
    const oldConnection = connect(session, "same-client");
    t.after(() => oldConnection.close());
    session.updateState(snapshot("old-canvas"), "same-client");
    const pending = session.callTool("canvas_create_text_node", { text: "old request" });
    const requestId = String(field(oldConnection.event("tool_call"), "requestId"));

    const newConnection = connect(session, "same-client");
    t.after(() => newConnection.close());
    assert.equal(oldConnection.ended, true);
    assert.equal(session.canvasStateForClient("same-client"), null);
    await assert.rejects(session.callTool("canvas_get_state", {}), /当前没有已连接画布/);

    oldConnection.close();
    session.updateState(snapshot("new-canvas"), "same-client");
    assert.equal(field(await session.callTool("canvas_get_state", {}), "projectId"), "new-canvas");
    assert.equal(session.resolveResult("same-client", { requestId, connectionId: String(field(oldConnection.event("tool_call"), "connectionId")), result: { ok: true } }), true);
    assert.deepEqual(await pending, { ok: true });
});

test("connection generations reject stale state and activation while preserving the original tool receipt", async (t) => {
    const session = new CanvasSession();
    const first = connect(session, "same-client");
    t.after(() => first.close());
    const firstId = String(field(first.event("hello"), "connectionId"));
    assert.ok(firstId);
    assert.equal(session.updateState(snapshot("first"), "same-client", firstId, 1), true);
    const pending = session.callTool("canvas_create_text_node", { text: "once" });
    const call = first.event("tool_call");
    const requestId = String(field(call, "requestId"));
    assert.equal(field(call, "connectionId"), firstId);
    const second = connect(session, "same-client");
    t.after(() => second.close());
    const secondId = String(field(second.event("hello"), "connectionId"));
    assert.notEqual(secondId, firstId);
    assert.equal(session.updateState(snapshot("stale"), "same-client", firstId, 2), false);
    assert.equal(session.activateClient("same-client", firstId), false);
    assert.equal(session.updateState(snapshot("new"), "same-client", secondId, 1), true);
    assert.equal(session.updateState(snapshot("late"), "same-client", secondId, 1), false);
    assert.equal(field(session.canvasStateForClient("same-client"), "projectId"), "new");
    assert.deepEqual(field(second.event("hello"), "pendingToolRequests"), [{ requestId, connectionId: firstId, name: "canvas_apply_ops" }]);
    assert.equal(session.resolveResult("same-client", { requestId, connectionId: secondId, result: { ok: true } }), false);
    assert.equal(session.resolveResult("same-client", { requestId, connectionId: firstId, result: { ok: true } }), true);
    assert.deepEqual(await pending, { ok: true });
    assert.equal(session.resolveResult("same-client", { requestId, connectionId: firstId, result: { ok: true } }), true);
    assert.equal(session.resolveResult("same-client", { requestId, connectionId: firstId, result: { ok: false } }), false);
    assert.deepEqual(session.toolResult("same-client", firstId, requestId), { status: "completed", requestId, result: { ok: true } });
});

test("turn admission rechecks its captured connection and conversation after asynchronous preparation", async (t) => {
    const session = new CanvasSession("thread-a");
    const first = connect(session, "tab");
    t.after(() => first.close());
    const firstId = String(field(first.event("hello"), "connectionId"));
    session.updateState({ hasCanvas: false }, "tab", firstId, 1);
    const captured = session.conversationStateSnapshot;
    assert.equal(session.isTurnAdmissionCurrent("tab", firstId, captured.conversationId, captured.revision), true);
    await Promise.resolve(); // Skill resolution / attachment binding / metadata persistence in HTTP handlers.
    const replacement = connect(session, "tab");
    t.after(() => replacement.close());
    const secondId = String(field(replacement.event("hello"), "connectionId"));
    session.updateState({ hasCanvas: false }, "tab", secondId, 1);
    assert.equal(session.isTurnAdmissionCurrent("tab", firstId, captured.conversationId, captured.revision), false);
    assert.equal(session.isTurnAdmissionCurrent("tab", secondId, captured.conversationId, captured.revision), true);
    session.activateConversation("thread-b");
    assert.equal(session.isTurnAdmissionCurrent("tab", secondId, captured.conversationId, captured.revision), false);
    assert.equal(session.codexBusy, false);
});

test("unknown browser outcome never repeats the operation and can be reconciled by a late receipt", async (t) => {
    const session = new CanvasSession();
    const connection = connect(session, "first");
    t.after(() => connection.close());
    const connectionId = String(field(connection.event("hello"), "connectionId"));
    session.updateState(snapshot("canvas"), "first");
    const pending = session.callTool("canvas_create_text_node", { text: "only once" });
    const requestId = String(field(connection.event("tool_call"), "requestId"));
    assert.equal(session.resolveResult("first", { requestId, connectionId, outcome: "unknown" }), true);
    await assert.rejects(pending, (error: unknown) => error instanceof Error && error.message.includes(requestId) && error.message.includes("未确认"));
    assert.deepEqual(await session.callTool("canvas_get_tool_result", { requestId }), { status: "unknown", requestId });
    assert.equal(session.resolveResult("first", { requestId, connectionId, result: { saved: true } }), true);
    assert.deepEqual(await session.callTool("canvas_get_tool_result", { requestId }), { status: "completed", requestId, result: { saved: true } });
    assert.equal(connection.events("tool_call").length, 1);
    connection.close();
    assert.deepEqual(await session.callTool("canvas_get_tool_result", { requestId }), { status: "completed", requestId, result: { saved: true } });
});

test("the existing tool wait expires as unknown and still accepts a late original receipt", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const session = new CanvasSession();
    const client = connect(session, "first");
    t.after(() => client.close());
    session.updateState(snapshot("canvas"), "first");
    const pending = session.callTool("canvas_create_text_node", { text: "once" });
    const outcome = pending.catch((error: unknown) => error);
    const call = client.event("tool_call");
    const requestId = String(field(call, "requestId"));
    const connectionId = String(field(call, "connectionId"));
    client.close();
    t.mock.timers.tick(30000);
    const error = await outcome;
    assert.ok(error instanceof Error && error.message.includes("结果未确认") && error.message.includes(requestId));
    assert.equal(session.toolResult("first", connectionId, requestId).status, "unknown");
    assert.equal(session.resolveResult("first", { requestId, connectionId, result: { saved: true } }), true);
    assert.equal(session.toolResult("first", connectionId, requestId).status, "completed");
    assert.equal(client.events("tool_call").length, 1);
});

test("a reconnect advertises an unknown request so a saved browser receipt can arrive after the original timeout", async (t) => {
    const session = new CanvasSession();
    const first = connect(session, "first");
    t.after(() => first.close());
    session.updateState(snapshot("canvas"), "first");
    const pending = session.callTool("canvas_create_text_node", { text: "once" });
    const call = first.event("tool_call");
    const requestId = String(field(call, "requestId"));
    const connectionId = String(field(call, "connectionId"));
    session.resolveResult("first", { requestId, connectionId, outcome: "unknown" });
    await assert.rejects(pending, /结果未确认/);
    const reconnected = connect(session, "first");
    t.after(() => reconnected.close());
    assert.deepEqual(field(reconnected.event("hello"), "pendingToolRequests"), [{ requestId, connectionId, name: "canvas_apply_ops" }]);
    assert.equal(reconnected.events("tool_call").length, 0);
    assert.equal(session.resolveResult("first", { requestId, connectionId, result: { saved: true } }), true);
    assert.deepEqual(await session.callTool("canvas_get_tool_result", { requestId }), { status: "completed", requestId, result: { saved: true } });
});

test("an interrupted SSE write keeps an unknown outcome available for the original receipt", async (t) => {
    const session = new CanvasSession();
    const page = connect(session, "first");
    t.after(() => page.close());
    session.updateState(snapshot("canvas"), "first");
    const write = page.write.bind(page);
    t.mock.method(page, "write", (chunk: string) => {
        write(chunk);
        throw new Error("SSE write failed after delivery");
    });
    await assert.rejects(session.callTool("canvas_create_text_node", { text: "possibly created" }), /结果未确认/);
    const call = page.events("tool_call")[0];
    const requestId = String(field(call, "requestId"));
    const connectionId = String(field(call, "connectionId"));
    assert.deepEqual(session.toolResult("first", connectionId, requestId), { status: "unknown", requestId });
    assert.equal(session.resolveResult("first", { requestId, connectionId, result: { nodeId: "saved-once" } }), true);
    assert.deepEqual(session.toolResult("first", connectionId, requestId), { status: "completed", requestId, result: { nodeId: "saved-once" } });
    assert.equal(page.events("tool_call").length, 1);
});

test("switching conversations preserves settled receipts and uncertain outcomes", async (t) => {
    const session = new CanvasSession("thread-a");
    const page = connect(session, "first");
    t.after(() => page.close());
    session.updateState(snapshot("canvas"), "first");
    const done = session.callTool("canvas_create_text_node", { text: "settled" });
    const doneCall = page.events("tool_call").at(-1)!;
    const doneId = String(field(doneCall, "requestId"));
    session.resolveResult("first", { requestId: doneId, connectionId: String(field(doneCall, "connectionId")), result: { ok: true } });
    await done;
    const uncertain = session.callTool("canvas_create_text_node", { text: "uncertain" });
    const unknownCall = page.events("tool_call").at(-1)!;
    const unknownId = String(field(unknownCall, "requestId"));
    session.resolveResult("first", { requestId: unknownId, connectionId: String(field(unknownCall, "connectionId")), outcome: "unknown" });
    await assert.rejects(uncertain, /结果未确认/);
    session.activateConversation("thread-b");
    assert.deepEqual(await session.callTool("canvas_get_tool_result", { requestId: doneId }), { status: "completed", requestId: doneId, result: { ok: true } });
    assert.deepEqual(await session.callTool("canvas_get_tool_result", { requestId: unknownId }), { status: "unknown", requestId: unknownId });
});

test("shared thread events are broadcast with the active thread id", (t) => {
    const session = new CanvasSession();
    const first = connect(session, "first");
    const second = connect(session, "second");
    t.after(() => {
        first.close();
        second.close();
    });

    session.emitThread("workspace_changed", "thread-2", { activeThreadId: "thread-2" });

    assert.deepEqual(first.event("workspace_changed"), { activeThreadId: "thread-2", threadId: "thread-2" });
    assert.deepEqual(second.event("workspace_changed"), { activeThreadId: "thread-2", threadId: "thread-2" });
});

test("new clients receive the current Codex state and later updates", (t) => {
    const session = new CanvasSession("thread-2");
    session.setCodexState({ busy: true, threadId: "thread-2", turnId: "turn-1" });
    session.trackCodexEvent("codex_approval", { requestId: "approval-1", threadId: "thread-2" });
    const client = connect(session, "first", "thread-2");
    t.after(() => client.close());

    const hello = client.event("hello");
    assert.equal(field(hello, "protocolVersion"), 11);
    assert.deepEqual(field(hello, "workspace"), { activeThreadId: "thread-2" });
    assert.deepEqual(field(hello, "conversation"), { engine: "codex", revision: 1, conversationId: "thread-2", threadId: "thread-2", status: "ready", mcpStatuses: {} });
    assert.deepEqual(field(hello, "codex"), { busy: true, threadId: "thread-2", turnId: "turn-1" });
    assert.deepEqual(field(hello, "pendingApprovals"), [{ requestId: "approval-1", threadId: "thread-2" }]);

    session.trackCodexEvent("codex_approval_resolved", { requestId: "approval-1" });
    assert.deepEqual(session.codexPendingApprovals, []);
    session.trackCodexEvent("codex_approval", { requestId: "approval-2", threadId: "thread-2" });
    session.setCodexState({ busy: false });
    assert.deepEqual(session.codexPendingApprovals, [{ requestId: "approval-2", threadId: "thread-2" }]);
    session.trackCodexEvent("agent_error", { message: "app-server exited" });
    assert.deepEqual(session.codexPendingApprovals, []);
    assert.deepEqual(client.event("codex_state"), { busy: false, threadId: "thread-2", turnId: "turn-1" });
});

test("对话 revision 单调递增且 MCP 全部进入终态前保持 preparing", () => {
    const session = new CanvasSession();
    const revisions = [session.conversationStateSnapshot.revision];

    revisions.push(session.beginConversation({ sourceClientId: "first" }).revision);
    revisions.push(session.updateConversationMcp("late-service", "starting").revision);
    revisions.push(session.completeConversationMcpInventory([{ name: "infinite-canvas", authStatus: "unsupported" }]).revision);
    const pending = session.completeConversationPreparation("thread-1");
    revisions.push(pending.revision);
    assert.equal(pending.status, "preparing");

    const ready = session.updateConversationMcp("late-service", "ready");
    revisions.push(ready.revision);
    assert.equal(ready.status, "ready");
    assert.equal(ready.threadId, "thread-1");
    revisions.slice(1).forEach((revision, index) => assert.ok(revision > revisions[index]));
});

test("Pi 会话与 Codex 预热状态按引擎归属", () => {
    const session = new CanvasSession();
    session.beginConversation({ engine: "pi" });
    const pi = session.completePiConversation("pi-thread");
    assert.equal(pi.engine, "pi");
    assert.equal(pi.conversationId, "pi-thread");
    assert.equal(pi.status, "ready");
    const codex = session.beginConversation({ threadId: "codex-thread" });
    assert.equal(codex.engine, "codex");
    assert.equal(codex.status, "preparing");
    assert.deepEqual(codex.mcpStatuses, {});
    assert.equal(new CanvasSession("pi-thread", "pi").conversationStateSnapshot.engine, "pi");
});

test("可选 MCP 失败进入 warning，画布 MCP 失败进入 failed", () => {
    const optionalFailure = new CanvasSession();
    optionalFailure.beginConversation();
    optionalFailure.completeConversationMcpInventory([
        { name: "infinite-canvas", authStatus: "unsupported" },
        { name: "notion", authStatus: "notLoggedIn" },
    ]);
    const warning = optionalFailure.completeConversationPreparation("thread-1");
    assert.equal(warning.status, "warning");
    assert.equal(warning.mcpStatuses.notion.status, "failed");

    const requiredFailure = new CanvasSession();
    requiredFailure.beginConversation();
    requiredFailure.completeConversationMcpInventory([{ name: "infinite-canvas", authStatus: "notLoggedIn" }]);
    const failed = requiredFailure.completeConversationPreparation("thread-2");
    assert.equal(failed.status, "failed");
    assert.match(failed.error || "", /Infinite Canvas MCP/);

    const requiredMissing = new CanvasSession();
    requiredMissing.beginConversation();
    requiredMissing.completeConversationMcpInventory([{ name: "notion", authStatus: "unsupported" }]);
    const missing = requiredMissing.completeConversationPreparation("thread-3");
    assert.equal(missing.status, "failed");
    assert.match(missing.error || "", /Infinite Canvas MCP/);
});

test("Codex 写操作在多窗口之间互斥且不能与运行 turn 并发", () => {
    const session = new CanvasSession();
    assert.equal(session.beginCodexMutation(), true);
    assert.equal(session.beginCodexMutation(), false);
    session.endCodexMutation();
    assert.equal(session.beginCodexMutation(), true);
    session.endCodexMutation();
    session.setCodexState({ busy: true, threadId: "thread-1", turnId: "turn-1" });
    assert.equal(session.beginCodexMutation(), false);
});

test("Skill draft generation broadcasts shared busy state and restores the previous thread", (t) => {
    const session = new CanvasSession();
    const first = connect(session, "first");
    const second = connect(session, "second");
    t.after(() => {
        first.close();
        second.close();
    });
    session.setCodexState({ threadId: "thread-1", turnId: "turn-previous" });
    const previous = session.codexStateSnapshot;

    assert.equal(session.beginCodexMutation(), true);
    session.setCodexState({ busy: true, threadId: previous.threadId, turnId: "" }, { preserveReplay: true });
    assert.deepEqual(first.events("codex_state").at(-1), { busy: true, threadId: "thread-1", turnId: "" });
    assert.deepEqual(second.events("codex_state").at(-1), { busy: true, threadId: "thread-1", turnId: "" });
    assert.equal(session.beginCodexMutation(), false);

    session.setCodexState(previous, { preserveReplay: true });
    session.endCodexMutation();
    assert.deepEqual(first.events("codex_state").at(-1), previous);
    assert.deepEqual(second.events("codex_state").at(-1), previous);
    assert.equal(session.beginCodexMutation(), true);
    session.endCodexMutation();
});

test("Skill draft busy state preserves the previous turn replay until history acknowledges it", (t) => {
    const session = new CanvasSession();
    session.setCodexState({ busy: true, threadId: "thread-1", turnId: "turn-1" });
    session.emitThread("agent_event", "thread-1", { turnId: "turn-1", type: "item.updated", item: { id: "assistant-1", type: "agent_message", text: "回答" } });
    session.setCodexState({ busy: false });
    const previous = session.codexStateSnapshot;

    session.setCodexState({ busy: true, threadId: "thread-1", turnId: "" }, { preserveReplay: true });
    session.setCodexState(previous, { preserveReplay: true });

    const client = connect(session, "first", "thread-1");
    t.after(() => client.close());
    assert.equal(client.events("agent_event").length, 1);
});

test("a bound client remains the tool target while focus changes", async (t) => {
    const session = new CanvasSession();
    const first = connect(session, "first");
    const second = connect(session, "second");
    t.after(() => {
        first.close();
        second.close();
    });
    session.updateState(snapshot("canvas-first"), "first");
    session.updateState(snapshot("canvas-second"), "second");
    session.bindClient("first");
    session.activateClient("second");

    assert.equal(field(await session.callTool("canvas_get_state", {}), "projectId"), "canvas-first");
    const result = session.callTool("canvas_create_text_node", { text: "bound" });
    const call = first.event("tool_call");
    assert.equal(second.event("tool_call"), undefined);
    session.resolveResult("first", { requestId: String(field(call, "requestId")), connectionId: String(field(call, "connectionId")), result: { ok: true } });
    assert.deepEqual(await result, { ok: true });

    session.releaseClient("first");
    assert.equal(field(await session.callTool("canvas_get_state", {}), "projectId"), "canvas-second");
});

test("a disconnected bound client never falls back and can resume with the same client id", async (t) => {
    const session = new CanvasSession();
    const first = connect(session, "first");
    const second = connect(session, "second");
    t.after(() => {
        first.close();
        second.close();
    });
    session.updateState(snapshot("canvas-first"), "first");
    session.updateState(snapshot("canvas-second"), "second");
    session.bindClient("first");
    session.activateClient("second");
    first.close();

    await assert.rejects(session.callTool("canvas_get_state", {}), /当前没有已连接画布/);
    assert.equal(second.event("tool_call"), undefined);

    const reconnected = connect(session, "first");
    t.after(() => reconnected.close());
    session.updateState(snapshot("canvas-first-reconnected"), "first");
    assert.equal(field(await session.callTool("canvas_get_state", {}), "projectId"), "canvas-first-reconnected");

    const result = session.callTool("canvas_create_text_node", { text: "reconnected" });
    const call = reconnected.event("tool_call");
    assert.equal(second.event("tool_call"), undefined);
    session.resolveResult("first", { requestId: String(field(call, "requestId")), connectionId: String(field(call, "connectionId")), result: { ok: true } });
    assert.deepEqual(await result, { ok: true });
});

test("新连接会回放当前运行 turn 的最新事件快照", (t) => {
    const session = new CanvasSession();
    session.setCodexState({ busy: true, threadId: "thread-1", turnId: "turn-1" });
    session.emitThread("chat_message", "thread-1", { turnId: "turn-1", message: { id: "thread-1:turn-1:synthetic:user", itemId: "synthetic:user", clientMessageId: "local-message-1", role: "user", text: "问题" } });
    session.emitThread("agent_event", "thread-1", { turnId: "turn-1", type: "item.updated", item: { id: "reasoning-1", type: "reasoning", text: "分析中" } });

    const client = connect(session, "first", "thread-1");
    t.after(() => client.close());

    assert.deepEqual(client.events("chat_message"), [{ threadId: "thread-1", turnId: "turn-1", message: { id: "thread-1:turn-1:synthetic:user", itemId: "synthetic:user", clientMessageId: "local-message-1", role: "user", text: "问题" }, replayed: true }]);
    assert.deepEqual(client.events("agent_event"), [{ threadId: "thread-1", turnId: "turn-1", type: "item.updated", item: { id: "reasoning-1", type: "reasoning", text: "分析中" }, replayed: true }]);
});

test("同一 item 的多次增量只回放最新内容", (t) => {
    const session = new CanvasSession();
    session.setCodexState({ busy: true, threadId: "thread-1", turnId: "turn-1" });
    session.emitThread("agent_event", "thread-1", { turnId: "turn-1", type: "item.updated", item: { id: "assistant-1", type: "agent_message", text: "第一段" } });
    session.emitThread("agent_event", "thread-1", { turnId: "turn-1", type: "item.updated", item: { id: "assistant-1", type: "agent_message", text: "第一段和第二段" } });

    const client = connect(session, "first", "thread-1");
    t.after(() => client.close());

    const events = client.events("agent_event") as Array<Record<string, unknown>>;
    assert.equal(events.length, 1);
    assert.equal(field(field(events[0], "item"), "text"), "第一段和第二段");
});

test("增量事件重放时转换为完整文本快照", (t) => {
    const session = new CanvasSession();
    session.setCodexState({ busy: true, threadId: "thread-1", turnId: "turn-1" });
    session.emitThread("agent_event", "thread-1", { turnId: "turn-1", type: "item.updated", item: { id: "assistant-1", type: "agent_message", delta: "第一段" } });
    session.emitThread("agent_event", "thread-1", { turnId: "turn-1", type: "item.updated", item: { id: "assistant-1", type: "agent_message", delta: "第二段" } });

    const client = connect(session, "first", "thread-1");
    t.after(() => client.close());
    const [event] = client.events("agent_event") as Array<Record<string, unknown>>;
    assert.deepEqual(field(event, "item"), { id: "assistant-1", type: "agent_message", text: "第一段第二段" });
});

test("并行 item 更新后重放仍保留开始顺序和命令字段", (t) => {
    const session = new CanvasSession();
    session.setCodexState({ busy: true, threadId: "thread-1", turnId: "turn-1" });
    session.emitThread("agent_event", "thread-1", { turnId: "turn-1", type: "item.started", item: { id: "first", type: "command_execution", command: "first", cwd: "D:\\infinite-canvas" } });
    session.emitThread("agent_event", "thread-1", { turnId: "turn-1", type: "item.started", item: { id: "second", type: "command_execution", command: "second" } });
    session.emitThread("agent_event", "thread-1", { turnId: "turn-1", type: "item.updated", item: { id: "first", type: "command_execution", delta: "output" } });

    const client = connect(session, "first", "thread-1");
    t.after(() => client.close());
    const events = client.events("agent_event") as Array<Record<string, unknown>>;

    assert.deepEqual(events.map((event) => field(field(event, "item"), "id")), ["first", "second"]);
    assert.deepEqual(field(events[0], "item"), { id: "first", type: "command_execution", command: "first", cwd: "D:\\infinite-canvas", text: "output" });
});

test("长 turn 不会淘汰仍在更新的活动条目快照", (t) => {
    const session = new CanvasSession();
    session.setCodexState({ busy: true, threadId: "thread-1", turnId: "turn-1" });
    session.emitThread("agent_event", "thread-1", { turnId: "turn-1", type: "item.started", item: { id: "active-item", type: "command_execution", command: "long-running" } });
    for (let index = 0; index < 260; index += 1) {
        session.emitThread("agent_event", "thread-1", { turnId: "turn-1", type: "item.completed", item: { id: `completed-${index}`, type: "command_execution", command: `command-${index}` } });
    }

    const client = connect(session, "first", "thread-1");
    t.after(() => client.close());
    assert.equal((client.events("agent_event") as Array<Record<string, unknown>>).some((event) => field(field(event, "item"), "id") === "active-item"), true);
});

test("内置生图事件会回放展示但标记为不可重复执行", (t) => {
    const session = new CanvasSession();
    session.setCodexState({ busy: true, threadId: "thread-1", turnId: "turn-1" });
    session.emitThread("agent_event", "thread-1", { turnId: "turn-1", type: "item.completed", item: { id: "image-1", type: "image_generation", savedPath: "D:/image.png" } });

    const client = connect(session, "first", "thread-1");
    t.after(() => client.close());

    assert.deepEqual(client.events("agent_event"), [{
        threadId: "thread-1",
        turnId: "turn-1",
        type: "item.completed",
        item: { id: "image-1", type: "image_generation", savedPath: "D:/image.png" },
        replayed: true,
    }]);
});

test("turn 结束后保留实时快照，直到网页确认权威历史", (t) => {
    const session = new CanvasSession();
    session.setCodexState({ busy: true, threadId: "thread-1", turnId: "turn-1" });
    session.emitThread("agent_event", "thread-1", { turnId: "turn-1", type: "item.updated", item: { id: "assistant-1", type: "agent_message", text: "回答" } });
    session.setCodexState({ busy: false });

    const client = connect(session, "first", "thread-1");
    t.after(() => client.close());
    assert.equal(client.events("agent_event").length, 1);

    session.acknowledgeCodexHistory("thread-1", ["turn-1"]);
    const next = connect(session, "second", "thread-1");
    t.after(() => next.close());
    assert.deepEqual(next.events("agent_event"), []);
});

test("开始下一 turn 时只回放当前 turn 的事件", (t) => {
    const session = new CanvasSession();
    session.setCodexState({ busy: true, threadId: "thread-1", turnId: "turn-1" });
    session.emitThread("agent_event", "thread-1", { turnId: "turn-1", type: "item.updated", item: { id: "assistant", type: "agent_message", text: "第一轮" } });
    session.setCodexState({ busy: false, turnId: "turn-1" });
    session.setCodexState({ busy: true, turnId: "turn-2" });
    session.emitThread("agent_event", "thread-1", { turnId: "turn-2", type: "item.updated", item: { id: "assistant", type: "agent_message", text: "第二轮" } });

    const client = connect(session, "first", "thread-1");
    t.after(() => client.close());
    const events = client.events("agent_event") as Array<Record<string, unknown>>;
    assert.equal(events.length, 1);
    assert.deepEqual(events.map((event) => field(field(event, "item"), "text")), ["第二轮"]);
});

test("同一用户消息从 pending 绑定 turn 后只回放最终版本", (t) => {
    const session = new CanvasSession();
    session.setCodexState({ busy: true, threadId: "thread-1", turnId: "" });
    session.emitThread("chat_message", "thread-1", { message: { id: "pending", itemId: "synthetic:user", clientMessageId: "message-1", role: "user", text: "问题" } });
    session.setCodexState({ turnId: "turn-1" });
    session.emitThread("chat_message", "thread-1", { turnId: "turn-1", message: { id: "final", itemId: "synthetic:user", clientMessageId: "message-1", role: "user", text: "问题" } });

    const client = connect(session, "first", "thread-1");
    t.after(() => client.close());
    assert.deepEqual(client.events("chat_message"), [{
        threadId: "thread-1",
        turnId: "turn-1",
        message: { id: "final", itemId: "synthetic:user", clientMessageId: "message-1", role: "user", text: "问题" },
        replayed: true,
    }]);
});

test("切换活动线程会清除上一线程的实时快照", (t) => {
    const session = new CanvasSession();
    session.setCodexState({ busy: true, threadId: "thread-1", turnId: "turn-1" });
    session.emitThread("agent_event", "thread-1", { turnId: "turn-1", type: "item.updated", item: { id: "assistant-1", type: "agent_message", text: "回答" } });
    session.setCodexState({ busy: false, threadId: "thread-1", turnId: "turn-1" });
    session.setCodexState({ threadId: "thread-2", turnId: "" });
    session.setCodexState({ threadId: "thread-1", turnId: "" });

    const client = connect(session, "first", "thread-1");
    t.after(() => client.close());
    assert.deepEqual(client.events("agent_event"), []);
});

/** 等待首个指定类型的 SSE 事件，用于异步准备后再派发工具调用。 */
async function waitForEvent(client: FakeSseResponse, type: string) {
    for (let attempt = 0; attempt < 100; attempt += 1) {
        const event = client.event(type);
        if (event !== undefined) return event;
        await new Promise((resolve) => setTimeout(resolve, 5));
    }
    throw new Error(`没有收到 ${type} 事件`);
}

/** 创建用于测试的画布 SSE 连接。 */
function connect(session: CanvasSession, clientId: string, activeThreadId = "") {    const response = new FakeSseResponse();
    session.openEvents(new URL(`http://127.0.0.1/events?clientId=${clientId}`), response as unknown as ServerResponse, activeThreadId);
    return response;
}

/** 创建最小画布快照。 */
function snapshot(projectId: string) {
    return { projectId, title: projectId, nodes: [], connections: [], selectedNodeIds: [], viewport: { x: 0, y: 0, k: 1 } };
}

function testNode(id: string, content = "") {
    return { id, type: "text" as const, title: id, position: { x: 0, y: 0 }, width: 100, height: 100, metadata: { content } };
}

/** 安全读取测试对象字段。 */
function field(value: unknown, key: string) {
    return value && typeof value === "object" ? (value as Record<string, unknown>)[key] : undefined;
}

/** 模拟 Node SSE 响应并提供事件读取能力。 */
class FakeSseResponse extends EventEmitter {
    private chunks: string[] = [];
    ended = false;

    /** 模拟写入响应头。 */
    writeHead() {
        return this;
    }

    /** 保存写入的 SSE 文本块。 */
    write(chunk: string) {
        this.chunks.push(chunk);
        return true;
    }

    /** 读取指定类型的首个 SSE 事件数据。 */
    event(type: string) {
        return this.events(type)[0];
    }

    /** 读取指定类型的全部 SSE 事件数据。 */
    events(type: string) {
        return this.chunks.flatMap((chunk) => {
            if (!chunk.startsWith(`event: ${type}\n`)) return [];
            const data = chunk.split("\n").find((line) => line.startsWith("data: "))?.slice(6);
            return data ? [JSON.parse(data) as unknown] : [];
        });
    }

    /** 触发连接关闭事件。 */
    close() {
        this.emit("close");
    }

    end() {
        this.ended = true;
        this.close();
    }
}
