import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import type { ServerResponse } from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import express from "express";

import { CanvasSession } from "../canvas/session.js";
import { permissionModeForRuntime, registerCanvasConnectionRoutes, resolveWorkspaceLocalFile, runtimeScope, runtimeWorkspaceId, setCors, withAttachmentContext } from "./http.js";

test("turn context separates canvas image references from uploads and retains their input positions", () => {
    const [prompt, canvasRefs, uploads] = withAttachmentContext("处理图片", [
        { id: "upload-1", name: "上传.png" },
        { id: "canvas:node-2", name: "画布.png" },
    ]).split("\n\n");
    assert.equal(prompt, "处理图片");
    assert.match(canvasRefs, /第 2 张：nodeId=node-2/);
    assert.match(canvasRefs, /禁止为这些图片调用 canvas_create_attachment_nodes/);
    assert.doesNotMatch(canvasRefs, /attachmentId=/);
    assert.match(uploads, /第 1 张：attachmentId=upload-1/);
    assert.match(uploads, /附件 ID 仅在上传当轮有效/);
    assert.match(uploads, /先调用 canvas_create_attachment_nodes/);
    assert.doesNotMatch(uploads, /node-2|canvas:/);
    assert.equal(withAttachmentContext("纯文本", []), "纯文本");
});

test("requests without a workspace ID use site even after a workspace request", () => {
    const workspaceId = "11111111-1111-4111-8111-111111111111";
    assert.equal(runtimeWorkspaceId({ headers: { "x-infinite-canvas-workspace": workspaceId }, query: {} }), workspaceId);
    assert.equal(runtimeWorkspaceId({ headers: {}, query: {} }), "site");
    assert.equal(runtimeWorkspaceId({ headers: {}, query: { workspaceId } }), workspaceId);
    assert.equal(runtimeWorkspaceId({ headers: {}, query: { workspaceId: "invalid" } }), "site");
});

test("same workspace requests select separate user runtimes", () => {
    const workspaceId = "11111111-1111-4111-8111-111111111111";
    const firstUser = "22222222-2222-4222-8222-222222222222";
    const secondUser = "33333333-3333-4333-8333-333333333333";
    const first = runtimeScope({ headers: { "x-infinite-canvas-workspace": workspaceId, "x-infinite-canvas-user": firstUser }, query: {} });
    const second = runtimeScope({ headers: { "x-infinite-canvas-workspace": workspaceId, "x-infinite-canvas-user": secondUser }, query: {} });
    assert.notEqual(first.id, second.id);
    assert.deepEqual([first.workspaceId, first.userId], [workspaceId, firstUser]);
    assert.deepEqual([second.workspaceId, second.userId], [workspaceId, secondUser]);
});

test("runtime scope lowercases valid UUIDs and treats malformed UUIDs as site scope", () => {
    const scope = runtimeScope({ headers: { "x-infinite-canvas-workspace": "11111111-1111-4111-8111-AAAAAAAAAAAA", "x-infinite-canvas-user": "22222222-2222-4222-8222-BBBBBBBBBBBB" }, query: {} });
    assert.deepEqual([scope.workspaceId, scope.userId], ["11111111-1111-4111-8111-aaaaaaaaaaaa", "22222222-2222-4222-8222-bbbbbbbbbbbb"]);
    assert.equal(runtimeScope({ headers: { "x-infinite-canvas-workspace": "------------------------------------" }, query: {} }).id, "site");
});

test("full permission is restricted by runtime scope unless explicitly enabled", (t) => {
    const previous = process.env.CANVAS_AGENT_ALLOW_FULL_PERMISSION;
    t.after(() => {
        if (previous === undefined) delete process.env.CANVAS_AGENT_ALLOW_FULL_PERMISSION;
        else process.env.CANVAS_AGENT_ALLOW_FULL_PERMISSION = previous;
    });
    delete process.env.CANVAS_AGENT_ALLOW_FULL_PERMISSION;
    assert.equal(permissionModeForRuntime("full", "workspace-id"), "automatic");
    assert.equal(permissionModeForRuntime("full", "site"), "full");
    process.env.CANVAS_AGENT_ALLOW_FULL_PERMISSION = "1";
    assert.equal(permissionModeForRuntime("full", "workspace-id"), "full");
});

test("workspace-local file resolution accepts in-root files and rejects traversal and external paths", async (t) => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "canvas-http-workspace-"));
    const outside = await fs.mkdtemp(path.join(os.tmpdir(), "canvas-http-outside-"));
    t.after(async () => {
        await Promise.all([fs.rm(root, { recursive: true, force: true }), fs.rm(outside, { recursive: true, force: true })]);
    });
    const file = path.join(root, "input.txt");
    const externalFile = path.join(outside, "secret.txt");
    await fs.writeFile(file, "inside");
    await fs.writeFile(externalFile, "outside");
    assert.equal(await resolveWorkspaceLocalFile(root, file), await fs.realpath(file));
    assert.equal(await resolveWorkspaceLocalFile(root, "../secret.txt"), null);
    assert.equal(await resolveWorkspaceLocalFile(root, externalFile), null);

    try {
        const link = path.join(root, "external-link.txt");
        await fs.symlink(externalFile, link);
        assert.equal(await resolveWorkspaceLocalFile(root, link), null);
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EPERM" && (error as NodeJS.ErrnoException).code !== "ENOTSUP") throw error;
        t.diagnostic("Symlink creation is unavailable on this platform, so the symlink escape assertion was skipped.");
    }
});

test("CanvasSession eviction requires no connection, busy work, or pending tool call", async (t) => {
    const idle = new CanvasSession();
    assert.equal(idle.isIdleForEviction(), true);

    const connected = new CanvasSession();
    const response = new EventEmitter() as EventEmitter & { writeHead: () => void; write: () => void; end: () => void };
    response.writeHead = () => undefined;
    response.write = () => undefined;
    response.end = () => undefined;
    connected.openEvents(new URL("http://localhost/events?clientId=connected"), response as unknown as ServerResponse);
    t.after(() => response.emit("close"));
    assert.equal(connected.isIdleForEviction(), false);
    connected.setCodexState({ busy: true, threadId: "thread", turnId: "turn" });
    response.emit("close");
    assert.equal(connected.isIdleForEviction(), false);

    const pendingSession = new CanvasSession();
    const pendingResponse = new EventEmitter() as typeof response & { writes: string[] };
    pendingResponse.writes = [];
    pendingResponse.writeHead = () => undefined;
    pendingResponse.write = (chunk: string) => { pendingResponse.writes.push(chunk); };
    pendingResponse.end = () => pendingResponse.emit("close");
    pendingSession.openEvents(new URL("http://localhost/events?clientId=pending"), pendingResponse as unknown as ServerResponse);
    const pending = pendingSession.callTool("canvas_create_text_node", { text: "pending" });
    t.after(() => pendingResponse.end());
    assert.equal(pendingSession.isIdleForEviction(), false);
    pendingResponse.end();
    await assert.rejects(pending);
});

test("cross-origin workspace state preflight allows its workspace header", async (t) => {
    const app = express();
    const config = { url: "http://127.0.0.1", token: "test-token" };
    app.use((req, res) => {
        if (!setCors(req, res, new URL(req.url, config.url), config)) return void res.sendStatus(403);
        res.status(req.method === "OPTIONS" ? 200 : 404).end();
    });
    const server = app.listen(0, "127.0.0.1");
    t.after(() => server.close());
    if (!server.listening) await new Promise<void>((resolve) => server.once("listening", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Expected TCP address");
    const response = await fetch(`http://127.0.0.1:${address.port}/canvas/state`, {
        method: "OPTIONS",
        headers: {
            Origin: "http://localhost:3000",
            "Access-Control-Request-Method": "POST",
            "Access-Control-Request-Headers": "content-type,x-infinite-canvas-workspace",
        },
    });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("access-control-allow-origin"), "http://localhost:3000");
    assert.equal(response.headers.get("access-control-allow-methods")?.toLowerCase().includes("post"), true);
    assert.equal(response.headers.get("access-control-allow-headers")?.toLowerCase().split(",").includes("x-infinite-canvas-workspace"), true);
    assert.equal(response.headers.get("access-control-allow-headers")?.toLowerCase().split(",").includes("x-infinite-canvas-user"), false);
});

test("HTTP canvas state and receipts enforce connection generations and accept the original receipt after reconnect", async (t) => {
    const session = new CanvasSession();
    const first = new EventEmitter() as EventEmitter & { writes: string[]; writeHead: () => void; write: (data: string) => void; end: () => void };
    first.writes = [];
    first.writeHead = () => undefined;
    first.write = (data) => { first.writes.push(data); };
    first.end = () => first.emit("close");
    session.openEvents(new URL("http://localhost/events?clientId=tab"), first as unknown as ServerResponse);
    t.after(() => first.end());
    const firstId = JSON.parse(first.writes.find((data) => data.startsWith("event: hello"))!.split("data: ")[1])?.connectionId;
    const app = express();
    app.use(express.json());
    registerCanvasConnectionRoutes(app, session);
    const server = app.listen(0, "127.0.0.1");
    t.after(() => server.close());
    if (!server.listening) await new Promise<void>((resolve) => server.once("listening", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Expected TCP address");
    const url = `http://127.0.0.1:${address.port}`;
    const post = (path: string, body: unknown) => fetch(`${url}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const snapshot = { hasCanvas: true, projectId: "old", nodes: [] };
    assert.equal(session.isClientReady("tab", firstId), false);
    assert.equal((await post(`/canvas/state?clientId=tab&connectionId=${firstId}&stateRevision=1`, snapshot)).status, 200);
    assert.equal(session.isClientReady("tab", firstId), true);
    const pending = session.callTool("canvas_create_text_node", { text: "once" });
    const call = JSON.parse(first.writes.find((data) => data.startsWith("event: tool_call"))!.split("data: ")[1]);
    const second = new EventEmitter() as typeof first;
    second.writes = [];
    second.writeHead = () => undefined;
    second.write = (data) => { second.writes.push(data); };
    second.end = () => second.emit("close");
    session.openEvents(new URL("http://localhost/events?clientId=tab"), second as unknown as ServerResponse);
    t.after(() => second.end());
    const secondId = JSON.parse(second.writes.find((data) => data.startsWith("event: hello"))!.split("data: ")[1])?.connectionId;
    assert.equal(session.isClientReady("tab", secondId), false);
    assert.equal((await post(`/canvas/state?clientId=tab&connectionId=${firstId}&stateRevision=2`, { ...snapshot, projectId: "stale" })).status, 409);
    assert.equal((await post(`/canvas/activate?clientId=tab&connectionId=${firstId}`, {})).status, 409);
    assert.equal((await post(`/canvas/state?clientId=tab&connectionId=${secondId}&stateRevision=1`, { ...snapshot, projectId: "new" })).status, 200);
    assert.equal(session.isClientReady("tab", secondId), true);
    const superseded = await post(`/canvas/state?clientId=tab&connectionId=${secondId}&stateRevision=1`, { ...snapshot, projectId: "late" });
    assert.equal(superseded.status, 409);
    assert.deepEqual(await superseded.json(), { ok: false, connectionId: secondId, stateRevision: 1, ready: true, code: "STATE_SUPERSEDED", error: "画布连接已更换或状态上报顺序已过期" });
    assert.equal(session.canvasStateForClient("tab")?.projectId, "new");
    assert.equal((await post("/canvas/result?clientId=tab", { requestId: call.requestId, connectionId: secondId, result: { saved: true } })).status, 409);
    assert.equal((await post("/canvas/result?clientId=tab", { requestId: call.requestId, connectionId: firstId, result: { saved: true } })).status, 200);
    assert.deepEqual(await pending, { saved: true });
    assert.equal((await post("/canvas/result?clientId=tab", { requestId: call.requestId, connectionId: firstId, result: { saved: true } })).status, 200);
    assert.deepEqual(await (await fetch(`${url}/canvas/result?clientId=tab&connectionId=${firstId}&requestId=${call.requestId}`)).json(), { ok: true, status: "completed", requestId: call.requestId, result: { saved: true } });
});

test("HTTP does not acknowledge an uncommitted tool result and restores the committed receipt after Agent restart", async (t) => {
    const workspace = await fs.mkdtemp(path.join(os.tmpdir(), "canvas-http-receipt-"));
    t.after(() => fs.rm(workspace, { recursive: true, force: true }));
    const session = new CanvasSession("", "codex", workspace);
    const page = new EventEmitter() as EventEmitter & { writes: string[]; writeHead: () => void; write: (data: string) => void; end: () => void };
    page.writes = [];
    page.writeHead = () => undefined;
    page.write = (chunk) => { page.writes.push(chunk); };
    page.end = () => page.emit("close");
    session.openEvents(new URL("http://localhost/events?clientId=tab"), page as unknown as ServerResponse);
    t.after(() => page.end());
    session.updateState({ hasCanvas: true, projectId: "canvas", nodes: [] }, "tab");
    const pending = session.callTool("canvas_create_text_node", { text: "once" });
    let fulfilled = false;
    void pending.then(() => { fulfilled = true; });
    const call = JSON.parse(page.writes.find((chunk) => chunk.startsWith("event: tool_call"))!.split("data: ")[1]);
    const { requestId, connectionId } = call as { requestId: string; connectionId: string };
    const serve = async (current: CanvasSession) => {
        const app = express();
        app.use(express.json());
        registerCanvasConnectionRoutes(app, current);
        app.use((error: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
            assert.ok(error instanceof Error);
            res.status(500).json({ ok: false });
        });
        const server = app.listen(0, "127.0.0.1");
        t.after(() => server.close());
        if (!server.listening) await new Promise<void>((resolve) => server.once("listening", resolve));
        const address = server.address();
        if (!address || typeof address === "string") throw new Error("Expected TCP address");
        return `http://127.0.0.1:${address.port}`;
    };
    const url = await serve(session);
    const body = { requestId, connectionId, result: { saved: true } };
    const post = (endpoint: string) => fetch(`${endpoint}/canvas/result?clientId=tab`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const originalRename = fsSync.renameSync;
    const failure = t.mock.method(fsSync, "renameSync", (source: fsSync.PathLike, destination: fsSync.PathLike) => {
        if (String(destination).endsWith(`${requestId}.json`)) throw new Error("disk commit failed");
        return originalRename(source, destination);
    });
    assert.equal((await post(url)).status, 500);
    assert.equal(fulfilled, false);
    assert.equal(session.toolResult("tab", connectionId, requestId).status, "pending");
    assert.equal(new CanvasSession("", "codex", workspace).toolResult("tab", connectionId, requestId).status, "unknown");
    failure.mock.restore();
    assert.equal((await post(url)).status, 200);
    assert.deepEqual(await pending, { saved: true });
    const restored = new CanvasSession("", "codex", workspace);
    const restartedUrl = await serve(restored);
    assert.deepEqual(await (await fetch(`${restartedUrl}/canvas/result?clientId=tab&connectionId=${connectionId}&requestId=${requestId}`)).json(), { ok: true, status: "completed", requestId, result: { saved: true } });
    assert.equal((await post(restartedUrl)).status, 200);
    assert.equal(restored.resolveResult("tab", { ...body, result: { saved: false } }), false);
});
