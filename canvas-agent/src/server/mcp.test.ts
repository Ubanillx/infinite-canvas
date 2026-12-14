import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

import { toolNames } from "../canvas/schemas.js";
import { SHARED_AGENT_PROMPT } from "../config.js";
import { createMcpServer, resolveMcpScope } from "./mcp.js";

const workspaceId = "11111111-1111-4111-8111-111111111111";
const userId = "22222222-2222-4222-8222-222222222222";

test("MCP runtime scope prefers arguments, then environment, then cwd", () => {
    assert.deepEqual(resolveMcpScope(["node", "mcp", "--workspace", workspaceId, "--user", userId], {}, "D:/site"), { workspaceId, userId });
    assert.deepEqual(resolveMcpScope([], { INFINITE_CANVAS_WORKSPACE_ID: workspaceId, INFINITE_CANVAS_USER_ID: userId }, "D:/site"), { workspaceId, userId });
    assert.deepEqual(resolveMcpScope([], {}, `D:/codex-workspaces/${workspaceId}/users/${userId}`), { workspaceId, userId });
});

test("MCP scope normalizes uppercase UUIDs and rejects invalid or incomplete user scope", () => {
    const uppercaseWorkspace = "11111111-1111-4111-8111-AAAAAAAAAAAA";
    const uppercaseUser = "22222222-2222-4222-8222-BBBBBBBBBBBB";
    assert.deepEqual(resolveMcpScope(["node", "mcp", "--workspace", uppercaseWorkspace, "--user", uppercaseUser], {}, "D:/site"), {
        workspaceId: "11111111-1111-4111-8111-aaaaaaaaaaaa",
        userId: "22222222-2222-4222-8222-bbbbbbbbbbbb",
    });
    assert.throws(() => resolveMcpScope(["node", "mcp", "--user", "------------------------------------"], {}, "D:/site"), /用户作用域标识无效/);
    assert.throws(() => resolveMcpScope([], { INFINITE_CANVAS_USER_ID: "------------------------------------" }, "D:/site"), /用户作用域标识无效/);
    assert.throws(() => resolveMcpScope(["node", "mcp", "--user", userId], {}, "D:/site"), /缺少工作区作用域标识/);
});

test("MCP 真实列出管理工具、校验目标，并返回结构化提交结果与错误", async (t) => {
    const received: Array<{ token: string | string[] | undefined; workspace: string | string[] | undefined; user: string | string[] | undefined; body: Record<string, unknown> }> = [];
    const upstream = createServer(async (req, res) => {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        const body = JSON.parse(Buffer.concat(chunks).toString()) as { name: string; input: Record<string, unknown> };
        received.push({ token: req.headers["x-canvas-agent-token"], workspace: req.headers["x-infinite-canvas-workspace"], user: req.headers["x-infinite-canvas-user"], body });
        res.setHeader("content-type", "application/json");
        if (body.name === "prompts_delete") {
            res.statusCode = 409;
            res.end(JSON.stringify({ ok: false, error: "提示词版本冲突" }));
        } else if (body.name === "assets_get" && body.input.includePreview) {
            res.end(JSON.stringify({ ok: true, result: { asset: { kind: "background" }, preview: { type: "image", mimeType: "image/jpeg", data: "AQID" } } }));
        } else if (body.name === "color_books_query") res.end(JSON.stringify({ ok: true, result: { totalMatches: 1, matches: [{ code: "CMF-001", deltaE: 0 }] } }));
        else res.end(JSON.stringify({ ok: true, result: { status: "committed", workspaceId: body.input.workspaceId, revision: 9, id: "new-project" } }));
    });
    upstream.listen(0, "127.0.0.1");
    await once(upstream, "listening");
    t.after(() => { upstream.closeAllConnections(); upstream.close(); });
    const url = `http://127.0.0.1:${(upstream.address() as { port: number }).port}`;
    const token = "mcp-integration-fixture";
    const previousWorkspaceId = process.env.INFINITE_CANVAS_WORKSPACE_ID;
    const previousUserId = process.env.INFINITE_CANVAS_USER_ID;
    process.env.INFINITE_CANVAS_WORKSPACE_ID = workspaceId;
    process.env.INFINITE_CANVAS_USER_ID = userId;
    t.after(() => {
        if (previousWorkspaceId === undefined) delete process.env.INFINITE_CANVAS_WORKSPACE_ID;
        else process.env.INFINITE_CANVAS_WORKSPACE_ID = previousWorkspaceId;
        if (previousUserId === undefined) delete process.env.INFINITE_CANVAS_USER_ID;
        else process.env.INFINITE_CANVAS_USER_ID = previousUserId;
    });
    const server = createMcpServer({ url, token });
    const client = new Client({ name: "platform-test", version: "1" });
    const [serverTransport, clientTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    t.after(async () => { await client.close(); await server.close(); });

    assert.equal(client.getInstructions(), SHARED_AGENT_PROMPT);
    const { tools } = await client.listTools();
    assert.deepEqual(tools.map((item) => item.name).sort(), [...toolNames].sort());
    assert.match(tools.find((item) => item.name === "canvas_import_artifact")!.description!, /PDF 或 Office.*PNG.*文本/);
    assert.match(tools.find((item) => item.name === "generation_get_result")!.description!, /生成任务或历史记录的 id.*generation_list_results.*nodeId.*generation_get_status.*nodeIds/);
    const imageProperties = tools.find((item) => item.name === "canvas_generate_image")!.inputSchema.properties!;
    assert.ok("requestId" in imageProperties && "autoRun" in imageProperties && "background" in imageProperties);
    assert.ok(!("audioFormat" in imageProperties) && !("generateAudio" in imageProperties));
    assert.equal(tools.find((item) => item.name === "prompts_get")?.annotations?.readOnlyHint, true);
    assert.equal(tools.find((item) => item.name === "color_books_query")?.annotations?.readOnlyHint, true);
    assert.equal(tools.find((item) => item.name === "canvas_create_palette_node")?.annotations?.readOnlyHint, false);
    assert.equal(tools.find((item) => item.name === "canvas_create_material_node")?.annotations?.readOnlyHint, false);
    assert.ok(tools.find((item) => item.name === "canvas_create_palette_node")?.inputSchema.required?.includes("swatches"));
    assert.ok(tools.find((item) => item.name === "canvas_create_material_node")?.inputSchema.required?.includes("category"));
    assert.equal(tools.find((item) => item.name === "canvas_director_scene")?.annotations?.readOnlyHint, true);
    assert.equal(tools.find((item) => item.name === "canvas_director_orbit")?.annotations?.readOnlyHint, false);
    assert.equal(tools.find((item) => item.name === "canvas_delete_folder")?.annotations?.destructiveHint, true);
    assert.ok(tools.find((item) => item.name === "assets_add")?.inputSchema.required?.includes("workspaceId"));
    assert.match(client.getInstructions()!, /assets_prepare_background/);
    const prepare = tools.find((item) => item.name === "assets_prepare_background")!;
    assert.equal(prepare.annotations?.readOnlyHint, false);
    assert.deepEqual(prepare.inputSchema.required, ["workspaceId", "assetId"]);
    assert.match(prepare.description!, /canvas_create_node.*reference.*promptBlock/);
    assert.ok("tags" in tools.find((item) => item.name === "assets_list")!.inputSchema.properties!);
    assert.ok(tools.find((item) => item.name === "canvas_director_orbit")?.inputSchema.required?.includes("targetObjectId"));
    assert.match(tools.find((item) => item.name === "canvas_get_tool_result")?.description || "", /UUID.*generation_get_status.*generation_get_result/);
    for (const name of ["templates_list", "templates_get", "templates_create", "templates_update", "templates_delete", "templates_instantiate", "templates_insert", "templates_export", "templates_import", "media_get", "media_import", "generation_list_results", "generation_get_result", "generation_resume_task", "generation_get_status", "workbench_image_generate", "workbench_video_generate"]) {
        assert.ok(tools.find((item) => item.name === name)?.inputSchema.required?.includes("workspaceId"), `${name} must require workspaceId`);
    }

    const invalid = await client.callTool({ name: "canvas_create_project", arguments: { title: "Missing target" } });
    assert.equal(invalid.isError, true);
    assert.match(JSON.stringify(invalid.content), /工具 canvas_create_project 参数错误：workspaceId.*platform_get_context.*workspace.id/);
    assert.equal(received.length, 0);
    const invalidOrbit = await client.callTool({ name: "canvas_director_orbit", arguments: { nodeId: "desk", targetObjectId: "target", distance: -1, height: 1, count: 4, apply: true } });
    assert.equal(invalidOrbit.isError, true);
    assert.equal(received.length, 0);
    const result = await client.callTool({ name: "canvas_create_project", arguments: { workspaceId: "workspace-a", title: "New" } });
    assert.deepEqual(result.structuredContent, { status: "committed", workspaceId: "workspace-a", revision: 9, id: "new-project" });
    assert.equal(received[0].token, token);
    assert.equal(received[0].workspace, workspaceId);
    assert.equal(received[0].user, userId);
    assert.deepEqual(received[0].body, { name: "canvas_create_project", input: { workspaceId: "workspace-a", title: "New" } });
    const invalidTemplate = await client.callTool({ name: "templates_insert", arguments: { templateId: "template", projectId: "project" } });
    assert.equal(invalidTemplate.isError, true);
    assert.equal(received.length, 1);
    const template = await client.callTool({ name: "templates_insert", arguments: { workspaceId: "workspace-a", templateId: "template", projectId: "project" } });
    assert.deepEqual(template.structuredContent, { status: "committed", workspaceId: "workspace-a", revision: 9, id: "new-project" });
    assert.deepEqual(received[1].body, { name: "templates_insert", input: { workspaceId: "workspace-a", templateId: "template", projectId: "project" } });
    const imageInput = { storageKey: "image:one", naturalWidth: 1, naturalHeight: 1, bytes: 68, mimeType: "image/png" };
    const filled = await client.callTool({ name: "templates_instantiate", arguments: { workspaceId: "workspace-a", templateId: "template", inputs: { "image-node": imageInput } } });
    assert.notEqual(filled.isError, true);
    assert.deepEqual(received[2].body, { name: "templates_instantiate", input: { workspaceId: "workspace-a", templateId: "template", inputs: { "image-node": imageInput } } });
    const missingRequest = await client.callTool({ name: "workbench_image_generate", arguments: { workspaceId: "workspace-a", prompt: "A test", run: true } });
    assert.equal(missingRequest.isError, true);
    assert.match(JSON.stringify(missingRequest.content), /工具 workbench_image_generate 参数错误：requestId.*复用同一 ID/);
    const missingReceiptId = await client.callTool({ name: "canvas_get_tool_result", arguments: {} });
    assert.match(JSON.stringify(missingReceiptId.content), /工具 canvas_get_tool_result 参数错误：requestId.*请提供唯一 requestId/);
    const generationReceipt = await client.callTool({ name: "canvas_get_tool_result", arguments: { requestId: "generation-1" } });
    assert.equal(generationReceipt.isError, true);
    assert.match(JSON.stringify(generationReceipt.content), /UUID.*generation_get_status/);
    const conflict = await client.callTool({ name: "prompts_delete", arguments: { workspaceId: "workspace-a", id: "prompt" } });
    assert.equal(conflict.isError, true);
    assert.match(JSON.stringify(conflict.content), /提示词版本冲突/);
    const requestCount = received.length;
    assert.equal((await client.callTool({ name: "color_books_query", arguments: { matchHex: "red", limit: 51 } })).isError, true);
    assert.equal(received.length, requestCount);
    const colorInput = { matchHex: "#D7C5AA", limit: 1 };
    const colorResult = await client.callTool({ name: "color_books_query", arguments: colorInput });
    assert.deepEqual(colorResult.structuredContent, { totalMatches: 1, matches: [{ code: "CMF-001", deltaE: 0 }] });
    assert.deepEqual(received.at(-1)?.body, { name: "color_books_query", input: colorInput });
    const background = { workspaceId: "workspace-a", assetId: "background:lake-como" };
    const preview = await client.callTool({ name: "assets_get", arguments: { ...background, includePreview: true } });
    assert.deepEqual(preview.structuredContent, { asset: { kind: "background" } });
    assert.deepEqual(preview.content[1], { type: "image", mimeType: "image/jpeg", data: "AQID" });
    const search = { workspaceId: "workspace-a", kind: "background", scope: "builtin", tags: ["户外", "沙发"] };
    await client.callTool({ name: "assets_list", arguments: search });
    assert.deepEqual(received.at(-1)?.body, { name: "assets_list", input: search });
    await client.callTool({ name: "assets_prepare_background", arguments: { ...background, imageIndex: 2 } });
    assert.deepEqual(received.at(-1)?.body, { name: "assets_prepare_background", input: { ...background, imageIndex: 2 } });
});
