import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { CodexAppClient, codexConfig, codexConfigWatchPaths, codexRuntimeConfig, readFileSignature, runtimeScopeFromCwd } from "./codex-client.js";
import { CODEX_AGENT_PROMPT } from "../config.js";
import { assertDraftHasNoSensitiveValues, canvasSkillSource } from "../skills/draft.js";
import { classifyCodexThreadRecovery, codexThreadRecoveryError, evictLruIdleCodexApp, interruptCodexTurn, isMissingCodexThreadError, resumeLoadedThread, verifyThreadOwnership, writeAttachmentFiles } from "./codex.js";

type TestClient = {
    currentThreadId: string;
    currentTurnId: string;
    skillDraftActive: boolean;
    completedTurns: Map<string, Error | null>;
    plansByTurn: Map<string, unknown>;
    usageByTurn: Map<string, unknown>;
    answerServerRequest(message: Record<string, unknown>): void;
    failAll(message: string): void;
    handle(message: Record<string, unknown>): void;
    handleNotification(method: string, params: Record<string, unknown>): void;
};

const emptyEventHistory = { record: () => Promise.resolve(), recordTurn: () => Promise.resolve() };

test("Codex runtime scope recognizes workspace and user cwd layouts", () => {
    const workspaceId = "11111111-1111-4111-8111-111111111111";
    const userId = "22222222-2222-4222-8222-222222222222";
    assert.deepEqual(runtimeScopeFromCwd(`D:/codex-workspaces/${workspaceId}`), { workspaceId });
    assert.deepEqual(runtimeScopeFromCwd(`D:/codex-workspaces/${workspaceId}/users/${userId}`), { workspaceId, userId });
    assert.deepEqual(runtimeScopeFromCwd("D:/site"), {});
});

test("Codex config passes workspace and user scope to the MCP process", () => {
    const scope = { workspaceId: "11111111-1111-4111-8111-111111111111", userId: "22222222-2222-4222-8222-222222222222" };
    const config = codexConfig("request", scope);
    const args = (config.mcp_servers["infinite-canvas"] as { args: string[] }).args;
    assert.deepEqual(args.slice(-4), ["--workspace", scope.workspaceId, "--user", scope.userId]);
});

test("Codex only treats a missing rollout as a safe new-thread fallback", () => {
    assert.equal(isMissingCodexThreadError(new Error("no rollout found for thread-1")), true);
    assert.equal(isMissingCodexThreadError(new Error("thread not loaded")), false);
});

test("Codex thread recovery classifies drafts, missing rollouts, and unavailable threads", () => {
    assert.equal(classifyCodexThreadRecovery(new Error("no rollout found for thread-1"), false), "new-thread");
    assert.equal(classifyCodexThreadRecovery(new Error("thread not loaded"), true), "new-thread");
    assert.equal(classifyCodexThreadRecovery(new Error("thread not loaded"), false), "reload");
    assert.equal(classifyCodexThreadRecovery(new Error("该 Codex 会话不属于当前画布工作空间"), false), "fail");
    assert.equal(classifyCodexThreadRecovery(new Error("fetch failed"), false), "fail");
    assert.match(codexThreadRecoveryError(new Error("thread not loaded")).message, /原历史仍保留.*thread not loaded/);
});

test("Codex LRU eviction chooses the oldest idle app and preserves active apps", () => {
    const closed: string[] = [];
    const makeClient = (lastActiveAt: number, busy: boolean, name: string) => ({ lastActiveAt, isBusy: () => busy, close: () => closed.push(name) }) as unknown as CodexAppClient;
    const apps = new Map([
        ["newer", makeClient(20, false, "newer")],
        ["busy", makeClient(1, true, "busy")],
        ["older", makeClient(10, false, "older")],
    ]);
    const loaded = new Map([["newer", "n"], ["busy", "b"], ["older", "o"]]);
    const histories = new Map([["newer", {} as never], ["busy", {} as never], ["older", {} as never]]);
    assert.equal(evictLruIdleCodexApp(apps, loaded, histories), true);
    assert.deepEqual([...apps.keys()], ["newer", "busy"]);
    assert.deepEqual([...loaded.keys()], ["newer", "busy"]);
    assert.deepEqual([...histories.keys()], ["newer", "busy"]);
    assert.deepEqual(closed, ["older"]);
});

test("thread ownership blocks cross-workspace resume before any resume RPC", async () => {
    const resumed: string[] = [];
    const app = {
        readThread: async () => ({ thread: { id: "thread-1", cwd: "D:\\workspace-a" } }),
        listThreads: async () => ({ data: [] }),
        resumeThread: async (threadId: string) => (resumed.push(threadId), { id: threadId, cwd: "D:\\workspace-a" }),
    };
    await assert.rejects(resumeLoadedThread(app as never, "thread-1", "D:\\workspace-b"), /不属于当前画布工作空间/);
    assert.equal(resumed.length, 0);
});

test("thread ownership falls back to scoped listing only for an unloaded thread", async (t) => {
    for (const match of [false, true]) {
        await t.test(match ? "matching workspace entry resumes" : "missing entry rejects", async () => {
            let resumeCalls = 0;
            let listingCwd = "";
            const app = {
                readThread: async () => { throw new Error("thread not loaded"); },
                listThreads: async ({ cwd }: { cwd: string }) => {
                    listingCwd = cwd;
                    return { data: match ? [{ id: "thread-1", cwd }] : [] };
                },
                resumeThread: async (threadId: string, cwd: string) => { resumeCalls++; return { id: threadId, cwd }; },
            };
            if (match) {
                await verifyThreadOwnership(app as never, "thread-1", "D:\\workspace-a");
                assert.equal(listingCwd, "D:\\workspace-a");
                assert.equal(resumeCalls, 0);
                await resumeLoadedThread(app as never, "thread-1", "D:\\workspace-a");
                assert.equal(resumeCalls, 1);
            } else {
                await assert.rejects(resumeLoadedThread(app as never, "thread-1", "D:\\workspace-a"), /不属于当前画布工作空间/);
                assert.equal(listingCwd, "D:\\workspace-a");
                assert.equal(resumeCalls, 0);
            }
        });
    }
});

test("thread ownership treats missing rollout as recoverable without calling resume", async () => {
    let resumeCalls = 0;
    const app = {
        readThread: async () => { throw new Error("no rollout found for thread-missing"); },
        listThreads: async () => ({ data: [] }),
        resumeThread: async (threadId: string, cwd: string) => { resumeCalls++; return { id: threadId, cwd }; },
    };
    await assert.rejects(resumeLoadedThread(app as never, "thread-missing", "D:\\workspace-a"), /no rollout found/);
    assert.equal(resumeCalls, 0);
});

test("an acquired lease marks the client busy without counting as active work", () => {
    const child = { stdin: { write: () => true } };
    const client = Reflect.construct(CodexAppClient, [child, () => undefined, emptyEventHistory]) as CodexAppClient;
    const release = client.acquireLease();
    assert.equal(client.hasActiveWork(), false);
    assert.equal(client.isBusy(), true);
    release();
    assert.equal(client.isBusy(), false);
});

test("close rejects pending RPCs and active turns and prevents later requests", async () => {
    const writes: Array<Record<string, unknown>> = [];
    const child = { stdin: { write: (line: string) => (writes.push(JSON.parse(line)), true) }, kill: () => true };
    const client = Reflect.construct(CodexAppClient, [child, () => undefined, emptyEventHistory]) as CodexAppClient;
    const handler = client as unknown as TestClient;

    const pendingRpc = client.listModels();
    const rpcRejected = assert.rejects(pendingRpc, /已关闭/);
    const activeTurn = client.startTurn("thread-1", "prompt", [], "request");
    const turnRequest = writes.find((item) => item.method === "turn/start")!;
    handler.handle({ id: turnRequest.id, result: { turn: { id: "turn-1" } } });
    await new Promise((resolve) => setImmediate(resolve));
    const turnRejected = assert.rejects(activeTurn, /已关闭/);

    client.close();
    await Promise.all([rpcRejected, turnRejected]);
    assert.equal(client.isClosed(), true);
    const writeCount = writes.length;
    await assert.rejects(client.listModels(), /已关闭/);
    assert.equal(writes.length, writeCount);
});

test("turn/start abort is remembered and interrupts immediately after the turn ID arrives", async () => {
    const writes: Array<Record<string, unknown>> = [];
    const child = { stdin: { write: (line: string) => (writes.push(JSON.parse(line)), true) } };
    const client = Reflect.construct(CodexAppClient, [child, () => undefined, emptyEventHistory]) as CodexAppClient;
    const handler = client as unknown as TestClient;
    const controller = new AbortController();
    const running = client.startTurn("thread-1", "prompt", [], "request", undefined, undefined, undefined, undefined, undefined, undefined, controller.signal);
    const turnStart = writes.find((item) => item.method === "turn/start")!;
    controller.abort();
    handler.handle({ id: turnStart.id, result: { turn: { id: "turn-1" } } });
    await new Promise((resolve) => setImmediate(resolve));
    const interrupt = writes.find((item) => item.method === "turn/interrupt");
    assert.deepEqual(interrupt?.params, { threadId: "thread-1", turnId: "turn-1" });
    handler.handle({ id: interrupt?.id, result: {} });
    handler.handleNotification("turn/completed", { threadId: "thread-1", turn: { id: "turn-1", status: "interrupted" } });
    await running;
});

test("partially invalid image attachments remove the entire temporary directory", async () => {
    const before = new Set((await fs.readdir(os.tmpdir())).filter((name) => name.startsWith("infinite-canvas-attachments-")));
    await assert.rejects(writeAttachmentFiles([
        { name: "valid.png", type: "image/png", dataUrl: "data:image/png;base64,aGVsbG8=" },
        { name: "invalid.png", type: "image/png", dataUrl: "data:image/png;base64," },
    ]), /图片附件无效/);
    const directories = (await fs.readdir(os.tmpdir())).filter((name) => name.startsWith("infinite-canvas-attachments-") && !before.has(name));
    assert.deepEqual(directories, []);
});

test("Codex interrupt with cwd cannot find or stop another workspace app", async () => {
    let interrupted = false;
    const app = {
        isThreadActive: () => true,
        interruptCurrentTurn: async () => { interrupted = true; return true; },
    } as unknown as CodexAppClient;
    const apps = new Map([[path.resolve("D:/workspace-a"), app]]);
    assert.equal(await interruptCodexTurn("thread-a", "D:/workspace-b", apps), false);
    assert.equal(interrupted, false);
});

test("Codex interrupt validates the registered thread before aborting a queued turn", async () => {
    const cwd = path.resolve("D:/workspace-a");
    const controller = new AbortController();
    const interrupted: string[] = [];
    const app = {
        isThreadActive: (threadId: string) => threadId === "thread-current",
        interruptCurrentTurn: async (threadId: string) => (interrupted.push(threadId), true),
    } as unknown as CodexAppClient;
    const apps = new Map([[process.platform === "win32" ? cwd.toLowerCase() : cwd, app]]);
    const tracked = new Map([[process.platform === "win32" ? cwd.toLowerCase() : cwd, { threadId: "thread-current", controller }]]);

    assert.equal(await interruptCodexTurn("thread-old", cwd, apps, tracked), false);
    assert.equal(controller.signal.aborted, false);
    assert.deepEqual(interrupted, []);
    assert.equal(await interruptCodexTurn("thread-current", cwd, apps, tracked), true);
    assert.equal(controller.signal.aborted, true);
    assert.deepEqual(interrupted, ["thread-current"]);
});

test("Canvas Codex 为本地 HTTP 代理选择 HTTP 流并仅在 Windows 关闭 shell 快照", () => {
    assert.deepEqual(codexRuntimeConfig({ openai_base_url: "http://127.0.0.1:3425/backend-api/codex" }, "win32"), {
        "features.shell_snapshot": false,
        model_provider: "infinite_canvas_http",
        "model_providers.infinite_canvas_http.supports_websockets": false,
        "model_providers.infinite_canvas_http": { name: "OpenAI", base_url: "http://127.0.0.1:3425/backend-api/codex", wire_api: "responses", requires_openai_auth: true, supports_websockets: false },
    });
    assert.deepEqual(codexRuntimeConfig({ openai_base_url: "http://127.0.0.1:3425/backend-api/codex", model_providers: { infinite_canvas_http: { base_url: "http://127.0.0.1:3425/v1", experimental_bearer_token: "magpie" } } }, "win32"), {
        "features.shell_snapshot": false,
        model_provider: "infinite_canvas_http",
        "model_providers.infinite_canvas_http.supports_websockets": false,
    });
    assert.deepEqual(codexRuntimeConfig({ model_provider: "gateway", model_providers: { gateway: { base_url: "http://[::1]:3000/v1" } } }, "linux"), {
        "model_providers.gateway.supports_websockets": false,
    });
    assert.deepEqual(codexRuntimeConfig({ openai_base_url: "https://api.openai.com/v1" }, "linux"), {});
    assert.deepEqual(codexRuntimeConfig({ model_provider: "remote", openai_base_url: "http://localhost:3425", model_providers: { remote: { base_url: "https://example.com/v1" } } }, "linux"), {});
    assert.deepEqual(codexRuntimeConfig({ openai_base_url: "invalid" }, "win32"), { "features.shell_snapshot": false });
});

test("Codex token usage 事件保留上下文窗口大小", () => {
    const events: Array<{ type: string; payload: unknown }> = [];
    const client = Reflect.construct(CodexAppClient, [{ stdin: { write: () => true } }, (type: string, payload: unknown) => events.push({ type, payload }), emptyEventHistory]) as CodexAppClient;
    (client as unknown as TestClient).handleNotification("thread/tokenUsage/updated", {
        threadId: "thread-1",
        turnId: "turn-1",
        tokenUsage: { last: { inputTokens: 48000, cachedInputTokens: 12000, outputTokens: 2000, reasoningOutputTokens: 500 }, modelContextWindow: 128000 },
    });
    const usage = events.find((event) => event.type === "agent_event" && eventType(event.payload) === "usage.updated")?.payload as { usage?: unknown };
    assert.deepEqual(usage.usage, { input_tokens: 48000, cached_input_tokens: 12000, context_tokens: 48000, output_tokens: 2000, reasoning_output_tokens: 500, context_window: 128000 });
});

test("交错运行的线程在完成时保留各自的上下文用量", async () => {
    const events: Array<{ type: string; payload: unknown }> = [];
    const client = Reflect.construct(CodexAppClient, [{ stdin: { write: () => true } }, (type: string, payload: unknown) => events.push({ type, payload }), emptyEventHistory]) as CodexAppClient;
    const handler = client as unknown as TestClient;
    for (const [threadId, turnId, inputTokens] of [["thread-a", "turn-a", 12000], ["thread-b", "turn-b", 70000]] as const) {
        handler.handleNotification("thread/tokenUsage/updated", { threadId, turnId, tokenUsage: { last: { inputTokens }, modelContextWindow: 128000 } });
    }
    handler.handleNotification("turn/completed", { threadId: "thread-a", turn: { id: "turn-a", status: "completed" } });
    handler.handleNotification("turn/completed", { threadId: "thread-b", turn: { id: "turn-b", status: "completed" } });
    await new Promise((resolve) => setImmediate(resolve));
    const completed = events.filter((event) => event.type === "agent_event" && eventType(event.payload) === "turn.completed").map((event) => event.payload as { thread_id: string; usage: { context_tokens: number } });
    assert.deepEqual(completed.map(({ thread_id, usage }) => [thread_id, usage?.context_tokens]), [["thread-a", 12000], ["thread-b", 70000]]);
});

test("Codex 上下文压缩等待 contextCompaction turn 结束", async () => {
    const writes: Array<Record<string, unknown>> = [];
    const events: Array<{ type: string; payload: unknown }> = [];
    const child = { stdin: { write: (line: string) => (writes.push(JSON.parse(line)), true) } };
    const client = Reflect.construct(CodexAppClient, [child, (type: string, payload: unknown) => events.push({ type, payload }), emptyEventHistory]) as CodexAppClient;
    const testClient = client as unknown as TestClient;
    const started: string[] = [];
    const compacting = client.compactThread("thread-1", (turnId) => started.push(turnId));
    const request = writes.find((item) => item.method === "thread/compact/start");
    assert.deepEqual(request?.params, { threadId: "thread-1" });
    assert.equal(client.isThreadActive("thread-1"), true);
    testClient.handle({ id: request?.id, result: {} });
    testClient.handleNotification("turn/started", { threadId: "thread-1", turn: { id: "compact-1", status: "inProgress" } });
    assert.deepEqual(started, ["compact-1"]);
    testClient.handleNotification("item/started", { threadId: "thread-1", turnId: "compact-1", item: { id: "compact-item", type: "contextCompaction" } });
    testClient.handleNotification("item/completed", { threadId: "thread-1", turnId: "compact-1", item: { id: "compact-item", type: "contextCompaction" } });
    testClient.handleNotification("turn/completed", { threadId: "thread-1", turn: { id: "compact-1", status: "completed" } });
    await compacting;
    assert.equal(client.isThreadActive("thread-1"), false);
    assert.equal(testClient.completedTurns.size, 0);
    assert.ok(events.some((event) => event.type === "agent_event" && eventType(event.payload) === "item.completed"));
});

test("Codex 上下文压缩拒绝重复请求，失败、中断与进程退出均释放线程", async (t) => {
    for (const outcome of ["request-error", "failed", "interrupted", "process-exit"]) {
        await t.test(outcome, async () => {
            const writes: Array<Record<string, unknown>> = [];
            const client = Reflect.construct(CodexAppClient, [{ stdin: { write: (line: string) => (writes.push(JSON.parse(line)), true) } }, () => undefined, emptyEventHistory]) as CodexAppClient;
            const handler = client as unknown as TestClient;
            const compacting = client.compactThread("thread-1");
            const rejected = assert.rejects(compacting, /测试压缩失败|上下文压缩未完成/);
            await assert.rejects(client.compactThread("thread-1"), /正在运行/);
            assert.equal(writes.length, 1);
            if (outcome === "request-error") handler.handle({ id: writes[0].id, error: { message: "测试压缩失败" } });
            else {
                handler.handle({ id: writes[0].id, result: {} });
                handler.handleNotification("turn/started", { threadId: "thread-1", turn: { id: "compact-1", status: "inProgress" } });
                if (outcome === "process-exit") handler.failAll("测试压缩失败");
                else handler.handleNotification("turn/completed", { threadId: "thread-1", turn: { id: "compact-1", status: outcome, ...(outcome === "failed" ? { error: { message: "测试压缩失败" } } : {}) } });
            }
            await rejected;
            assert.equal(client.isThreadActive("thread-1"), false);
            assert.equal(handler.completedTurns.size, 0);
        });
    }
});

test("新建、恢复与 Skill 草稿使用同一份运行时修复且保留画布 MCP", async () => {
    const writes: Array<Record<string, unknown>> = [];
    const child = { stdin: { write: (line: string) => (writes.push(JSON.parse(line)), true) } };
    const client = Reflect.construct(CodexAppClient, [child, () => undefined, emptyEventHistory]) as CodexAppClient;
    const runtimeConfig = codexRuntimeConfig({ openai_base_url: "http://localhost:3425" }, "win32");
    Object.assign(client, { runtimeConfig });
    for (const start of [() => client.startThread("D:\\site"), () => client.resumeThread("thread-1", "D:\\site"), () => client.startSkillDraftThread("D:\\site"), () => client.forkSkillDraftThread("thread-1", "D:\\site")]) {
        const pending = start();
        const request = writes.at(-1)!;
        const config = (request.params as { config: Record<string, unknown> }).config;
        assert.equal(config["features.shell_snapshot"], false);
        assert.equal(config.model_provider, "infinite_canvas_http");
        assert.equal(config["model_providers.infinite_canvas_http.supports_websockets"], false);
        assert.equal(Object.hasOwn(config, "model_providers.openai.supports_websockets"), false);
        const draft = Boolean((request.params as Record<string, unknown>).ephemeral);
        assert.equal(Object.hasOwn(config.mcp_servers as object, "infinite-canvas"), !draft);
        (client as unknown as TestClient).handle({ id: request.id, result: { thread: { id: "thread-1" } } });
        await pending;
    }
});

test("分页线程通过持久化分页读取全部轮次，不调用已加载线程不支持的全量读取", async () => {
    const writes: Array<Record<string, unknown>> = [];
    const client = Reflect.construct(CodexAppClient, [{ stdin: { write: (line: string) => (writes.push(JSON.parse(line)), true) } }, () => undefined, emptyEventHistory]) as CodexAppClient;
    const handler = client as unknown as TestClient;
    const pending = client.readThread("thread-1");
    assert.deepEqual(writes[0].params, { threadId: "thread-1", includeTurns: false });
    handler.handle({ id: writes[0].id, result: { thread: { id: "thread-1", historyMode: "paginated", turns: [] } } });
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(writes[1], { id: 2, method: "thread/turns/list", params: { threadId: "thread-1", sortDirection: "asc", itemsView: "full" } });
    handler.handle({ id: writes[1].id, result: { data: [{ id: "turn-1", items: [{ id: "reply-1", type: "agentMessage", text: "first" }] }], nextCursor: "next" } });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal((writes[2].params as Record<string, unknown>).cursor, "next");
    handler.handle({ id: writes[2].id, result: { data: [{ id: "turn-2" }], nextCursor: null } });
    const result = await pending;
    assert.deepEqual(result.thread.turns?.map((turn) => turn.id), ["turn-1", "turn-2"]);
    assert.equal((result.thread.turns?.[0].items as Array<Record<string, unknown>>)[0].text, "first");
});

test("旧版线程仍读取原始历史，元数据读取不加载轮次", async () => {
    const writes: Array<Record<string, unknown>> = [];
    const client = Reflect.construct(CodexAppClient, [{ stdin: { write: (line: string) => (writes.push(JSON.parse(line)), true) } }, () => undefined, emptyEventHistory]) as CodexAppClient;
    const handler = client as unknown as TestClient;
    const pending = client.readThread("thread-1");
    handler.handle({ id: writes[0].id, result: { thread: { id: "thread-1", historyMode: "legacy" } } });
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(writes[1].params, { threadId: "thread-1", includeTurns: true });
    handler.handle({ id: writes[1].id, result: { thread: { id: "thread-1", turns: [{ id: "old-turn" }] } } });
    assert.equal((await pending).thread.turns?.[0].id, "old-turn");
    const metadata = client.readThread("thread-1", false);
    handler.handle({ id: writes[2].id, result: { thread: { id: "thread-1" } } });
    await metadata;
    assert.equal(writes.length, 3);
});

test("分页游标重复或后续页失败时拒绝返回截断的历史", async () => {
    for (const repeated of [true, false]) {
        const writes: Array<Record<string, unknown>> = [];
        const client = Reflect.construct(CodexAppClient, [{ stdin: { write: (line: string) => (writes.push(JSON.parse(line)), true) } }, () => undefined, emptyEventHistory]) as CodexAppClient;
        const handler = client as unknown as TestClient;
        const pending = client.readThread("thread-1");
        const rejected = assert.rejects(pending, repeated ? /游标重复/ : /read failed/);
        handler.handle({ id: writes[0].id, result: { thread: { id: "thread-1", historyMode: "paginated" } } });
        await new Promise((resolve) => setImmediate(resolve));
        handler.handle({ id: writes[1].id, result: { data: [{ id: "turn-1" }], nextCursor: "next" } });
        await new Promise((resolve) => setImmediate(resolve));
        handler.handle(repeated ? { id: writes[2].id, result: { data: [], nextCursor: "next" } } : { id: writes[2].id, error: { message: "read failed" } });
        await rejected;
    }
});

test("尚未发送消息的分页线程允许读取空历史", async () => {
    const writes: Array<Record<string, unknown>> = [];
    const client = Reflect.construct(CodexAppClient, [{ stdin: { write: (line: string) => (writes.push(JSON.parse(line)), true) } }, () => undefined, emptyEventHistory]) as CodexAppClient;
    const handler = client as unknown as TestClient;
    const pending = client.readThread("thread-1");
    handler.handle({ id: writes[0].id, result: { thread: { id: "thread-1", historyMode: "paginated" } } });
    await new Promise((resolve) => setImmediate(resolve));
    handler.handle({ id: writes[1].id, error: { message: "thread thread-1 is not materialized yet; thread/turns/list is unavailable before first user message" } });
    assert.deepEqual((await pending).thread.turns, []);
});

test("审批只在 app-server 确认 resolved 后清除", () => {
    const writes: Array<Record<string, unknown>> = [];
    const events: Array<{ type: string; payload: unknown }> = [];
    const child = { stdin: { write: (line: string) => (writes.push(JSON.parse(line)), true) } };
    const client = Reflect.construct(CodexAppClient, [child, (type: string, payload: unknown) => events.push({ type, payload }), emptyEventHistory]) as CodexAppClient;
    const testClient = client as unknown as TestClient;

    testClient.answerServerRequest({ id: 17, method: "item/commandExecution/requestApproval", params: { threadId: "thread-1", turnId: "turn-1" } });
    assert.equal(events.filter((item) => item.type === "codex_approval").length, 1);

    assert.equal(client.resolveApproval("17", "accept"), true);
    assert.equal(writes.length, 1);
    assert.equal(events.some((item) => item.type === "codex_approval_resolved"), false);
    assert.equal(client.resolveApproval("17", "accept"), true);
    assert.equal(writes.length, 1);

    testClient.handleNotification("serverRequest/resolved", { requestId: "17" });
    const resolved = events.find((item) => item.type === "codex_approval_resolved");
    assert.deepEqual(resolved?.payload, { threadId: "thread-1", turnId: "turn-1", requestId: "17", decision: "accept" });
    assert.equal(client.resolveApproval("17", "accept"), false);
});

test("中断请求只作用于当前运行线程", async () => {
    const writes: Array<Record<string, unknown>> = [];
    const child = { stdin: { write: (line: string) => (writes.push(JSON.parse(line)), true) } };
    const client = Reflect.construct(CodexAppClient, [child, () => undefined, emptyEventHistory]) as CodexAppClient;
    const testClient = client as unknown as TestClient;
    testClient.currentThreadId = "thread-1";
    testClient.currentTurnId = "turn-1";

    assert.equal(await client.interruptCurrentTurn("thread-2"), false);
    assert.equal(writes.length, 0);

    const interrupt = client.interruptCurrentTurn("thread-1");
    const request = writes.find((item) => item.method === "turn/interrupt");
    assert.ok(request);
    testClient.handle({ id: request.id, result: {} });
    assert.equal(await interrupt, true);

    testClient.currentThreadId = "draft-thread";
    testClient.currentTurnId = "draft-turn";
    const draftInterrupt = client.interruptCurrentTurn();
    const draftRequest = writes.at(-1);
    assert.deepEqual(draftRequest?.params, { threadId: "draft-thread", turnId: "draft-turn" });
    testClient.handle({ id: draftRequest?.id, result: {} });
    assert.equal(await draftInterrupt, true);
});

test("Skill 列表与启用配置使用 app-server 原生协议", async () => {
    const writes: Array<Record<string, unknown>> = [];
    const child = { stdin: { write: (line: string) => (writes.push(JSON.parse(line)), true) } };
    const client = Reflect.construct(CodexAppClient, [child, () => undefined, emptyEventHistory]) as CodexAppClient;
    const testClient = client as unknown as TestClient;

    const listing = client.listSkills("D:\\site", true);
    const listRequest = writes.at(-1);
    assert.deepEqual(listRequest, { id: 1, method: "skills/list", params: { cwds: ["D:\\site"], forceReload: true } });
    testClient.handle({ id: listRequest?.id, result: { data: [{ cwd: "D:\\site", skills: [], errors: [] }] } });
    assert.equal((await listing).data[0]?.cwd, "D:\\site");

    const configuring = client.setSkillEnabled("D:\\site\\.agents\\skills\\demo\\SKILL.md", false);
    const configRequest = writes.at(-1);
    assert.deepEqual(configRequest, { id: 2, method: "skills/config/write", params: { path: "D:\\site\\.agents\\skills\\demo\\SKILL.md", enabled: false } });
    testClient.handle({ id: configRequest?.id, result: { effectiveEnabled: false } });
    assert.equal((await configuring).effectiveEnabled, false);
});

test("并发强制刷新同一工作空间时只扫描一次 Skill", async () => {
    const writes: Array<Record<string, unknown>> = [];
    const child = { stdin: { write: (line: string) => (writes.push(JSON.parse(line)), true) } };
    const client = Reflect.construct(CodexAppClient, [child, () => undefined, emptyEventHistory]) as CodexAppClient;
    const testClient = client as unknown as TestClient;

    const first = client.listSkills("D:\\site", true);
    const second = client.listSkills("D:\\site", true);
    assert.equal(writes.length, 1);
    testClient.handle({ id: writes[0].id, result: { data: [{ cwd: "D:\\site", skills: [], errors: [] }] } });
    assert.deepEqual(await Promise.all([first, second]), [
        { data: [{ cwd: "D:\\site", skills: [], errors: [] }] },
        { data: [{ cwd: "D:\\site", skills: [], errors: [] }] },
    ]);

    const next = client.listSkills("D:\\site", true);
    assert.equal(writes.length, 2);
    testClient.handle({ id: writes[1].id, result: { data: [] } });
    await next;
});

test("显式 Skill 同时使用文本标记和结构化输入传给 turn/start", async () => {
    const writes: Array<Record<string, unknown>> = [];
    const child = { stdin: { write: (line: string) => (writes.push(JSON.parse(line)), true) } };
    const client = Reflect.construct(CodexAppClient, [child, () => undefined, emptyEventHistory]) as CodexAppClient;
    const testClient = client as unknown as TestClient;
    const skill = { name: "demo-skill", path: "D:\\site\\.agents\\skills\\demo-skill\\SKILL.md" };

    const running = client.startTurn("thread-1", "执行任务", [], "request", undefined, undefined, undefined, skill);
    const request = writes.find((item) => item.method === "turn/start");
    assert.deepEqual((request?.params as { input?: unknown[] })?.input, [
        { type: "text", text: "$demo-skill 执行任务", text_elements: [] },
        { type: "skill", ...skill },
    ]);
    testClient.handle({ id: request?.id, result: { turn: { id: "turn-1" } } });
    await new Promise((resolve) => setImmediate(resolve));
    testClient.handleNotification("turn/completed", { threadId: "thread-1", turn: { id: "turn-1", status: "completed" } });
    await running;
});

test("显式 Skill 不重复已有的文本标记", async () => {
    const writes: Array<Record<string, unknown>> = [];
    const child = { stdin: { write: (line: string) => (writes.push(JSON.parse(line)), true) } };
    const client = Reflect.construct(CodexAppClient, [child, () => undefined, emptyEventHistory]) as CodexAppClient;
    const testClient = client as unknown as TestClient;
    const skill = { name: "demo-skill", path: "D:\\site\\.agents\\skills\\demo-skill\\SKILL.md" };

    const running = client.startTurn("thread-1", "Use $demo-skill: 执行任务", [], "request", undefined, undefined, undefined, skill);
    const request = writes.find((item) => item.method === "turn/start");
    assert.equal(((request?.params as { input?: Array<{ text?: string }> })?.input || [])[0]?.text, "Use $demo-skill: 执行任务");
    testClient.handle({ id: request?.id, result: { turn: { id: "turn-1" } } });
    await new Promise((resolve) => setImmediate(resolve));
    testClient.handleNotification("turn/completed", { threadId: "thread-1", turn: { id: "turn-1", status: "completed" } });
    await running;
});

test("skills/changed 作为站点级事件单独广播", () => {
    const events: Array<{ type: string; payload: unknown }> = [];
    const child = { stdin: { write: () => true } };
    const client = Reflect.construct(CodexAppClient, [child, (type: string, payload: unknown) => events.push({ type, payload }), emptyEventHistory]) as CodexAppClient;
    (client as unknown as TestClient).handleNotification("skills/changed", {});
    assert.deepEqual(events, [{ type: "skills_changed", payload: {} }]);
});

test("Codex threads receive developer instructions on start and resume", async () => {
    const requests: Array<{ id: number; method: string; params: { developerInstructions?: string } }> = [];
    const child = { stdin: { write: (line: string) => (requests.push(JSON.parse(line)), true) } };
    const client = Reflect.construct(CodexAppClient, [child, () => undefined, emptyEventHistory]) as CodexAppClient;
    const handler = client as unknown as TestClient;

    const starting = client.startThread("D:\\site");
    handler.handle({ id: requests[0].id, result: { thread: { id: "thread-1" } } });
    await starting;
    const resuming = client.resumeThread("thread-1", "D:\\site");
    handler.handle({ id: requests[1].id, result: { thread: { id: "thread-1" } } });
    await resuming;

    assert.deepEqual(requests.map(({ method, params }) => [method, params.developerInstructions]), [
        ["thread/start", CODEX_AGENT_PROMPT],
        ["thread/resume", CODEX_AGENT_PROMPT],
    ]);
});

test("MCP 启动状态区分空对话预热与正常 turn 运行", async () => {
    const writes: Array<Record<string, unknown>> = [];
    const events: Array<{ type: string; payload: unknown }> = [];
    const child = { stdin: { write: (line: string) => (writes.push(JSON.parse(line)), true) } };
    const client = Reflect.construct(CodexAppClient, [child, (type: string, payload: unknown) => events.push({ type, payload }), emptyEventHistory]) as CodexAppClient;
    const testClient = client as unknown as TestClient;

    const starting = client.startThread("D:\\site", "request", true);
    const request = writes.find((item) => item.method === "thread/start");
    assert.ok(request);
    testClient.handleNotification("mcpServer/startupStatus/updated", { threadId: "thread-1", name: "notion", status: "starting" });
    testClient.handle({ id: request.id, result: { thread: { id: "thread-1" } } });
    await new Promise((resolve) => setImmediate(resolve));
    const statusRequest = writes.find((item) => item.method === "mcpServerStatus/list");
    assert.ok(statusRequest);
    testClient.handleNotification("mcpServer/startupStatus/updated", { threadId: "thread-1", name: "notion", status: "failed" });
    testClient.handle({ id: statusRequest.id, result: { data: [{ name: "notion", authStatus: "notLoggedIn", tools: [], resources: [], resourceTemplates: [] }], nextCursor: null } });
    await starting;

    const running = client.startTurn("thread-1", "test", [], "request");
    const turnRequest = writes.find((item) => item.method === "turn/start");
    assert.ok(turnRequest);
    testClient.handleNotification("mcpServer/startupStatus/updated", { threadId: "thread-1", name: "notion", status: "ready" });
    testClient.handle({ id: turnRequest.id, result: { turn: { id: "turn-1" } } });
    testClient.handleNotification("turn/completed", { threadId: "thread-1", turn: { id: "turn-1", status: "completed" } });
    await running;

    assert.deepEqual(events.filter((event) => event.type === "agent_bootstrap"), [
        { type: "agent_bootstrap", payload: { type: "mcp.startup", phase: "preheat", threadId: "thread-1", name: "notion", status: "starting", error: undefined, failureReason: undefined } },
        { type: "agent_bootstrap", payload: { type: "mcp.startup", phase: "preheat", threadId: "thread-1", name: "notion", status: "failed", error: undefined, failureReason: undefined } },
        { type: "agent_bootstrap", payload: { type: "mcp.complete", phase: "preheat", threadId: "thread-1", services: [{ name: "notion", authStatus: "notLoggedIn" }] } },
        { type: "agent_bootstrap", payload: { type: "mcp.startup", phase: "runtime", threadId: "thread-1", name: "notion", status: "ready", error: undefined, failureReason: undefined } },
    ]);
});

test("静默 Skill 草稿 turn 只返回结构化结果，不广播也不写历史", async () => {
    const writes: Array<Record<string, unknown>> = [];
    const events: Array<{ type: string; payload: unknown }> = [];
    const persistedItems: unknown[] = [];
    const persistedTurns: unknown[] = [];
    const child = { stdin: { write: (line: string) => (writes.push(JSON.parse(line)), true) } };
    const history = {
        record: (entry: unknown) => (persistedItems.push(entry), Promise.resolve()),
        recordTurn: (entry: unknown) => (persistedTurns.push(entry), Promise.resolve()),
    };
    const client = Reflect.construct(CodexAppClient, [child, (type: string, payload: unknown) => events.push({ type, payload }), history]) as CodexAppClient;
    const testClient = client as unknown as TestClient;

    const starting = client.startSkillDraftThread("D:\\site");
    const threadRequest = writes.find((item) => item.method === "thread/start");
    assert.ok(threadRequest);
    testClient.handleNotification("thread/started", { thread: { id: "draft-thread", ephemeral: true } });
    testClient.handle({ id: threadRequest.id, result: { thread: { id: "draft-thread", ephemeral: true } } });
    await starting;

    const schema = { type: "object", properties: { name: { type: "string" } } };
    const output = JSON.stringify({ name: "product-image-flow" });
    const generating = client.generateSkillDraft("draft-thread", "提炼流程", schema);
    const turnRequest = writes.find((item) => item.method === "turn/start");
    assert.deepEqual(turnRequest?.params, {
        threadId: "draft-thread",
        input: [{ type: "text", text: "提炼流程", text_elements: [] }],
        approvalPolicy: "never",
        sandboxPolicy: { type: "readOnly", networkAccess: false },
        outputSchema: schema,
    });
    testClient.handle({ id: turnRequest?.id, result: { turn: { id: "draft-turn" } } });
    await new Promise((resolve) => setImmediate(resolve));
    testClient.handleNotification("turn/started", { threadId: "draft-thread", turn: { id: "draft-turn", status: "inProgress" } });
    testClient.handleNotification("item/reasoning/summaryTextDelta", { threadId: "draft-thread", turnId: "draft-turn", itemId: "reasoning-1", delta: "正在提炼" });
    testClient.handleNotification("item/completed", { threadId: "draft-thread", turnId: "draft-turn", item: { id: "reasoning-1", type: "reasoning", summary: ["正在提炼"] } });
    testClient.handleNotification("item/agentMessage/delta", { threadId: "draft-thread", turnId: "draft-turn", itemId: "assistant-1", delta: output });
    testClient.handleNotification("item/completed", { threadId: "draft-thread", turnId: "draft-turn", item: { id: "assistant-1", type: "agentMessage", text: "" } });
    testClient.handleNotification("turn/completed", { threadId: "draft-thread", turn: { id: "draft-turn", status: "completed" } });

    assert.equal(await generating, output);
    assert.deepEqual(events, []);
    assert.deepEqual(persistedItems, []);
    assert.deepEqual(persistedTurns, []);

    assert.equal(testClient.skillDraftActive, true);
    const closing = client.closeSkillDraftThread("draft-thread");
    const unsubscribe = writes.find((item) => item.method === "thread/unsubscribe");
    assert.ok(unsubscribe);
    testClient.handle({ id: unsubscribe.id, result: { status: "unsubscribed" } });
    await closing;
    assert.equal(testClient.skillDraftActive, false);
});

test("静默线程创建期间只隐藏响应返回的线程", async () => {
    const writes: Array<Record<string, unknown>> = [];
    const events: Array<{ type: string; payload: unknown }> = [];
    const child = { stdin: { write: (line: string) => (writes.push(JSON.parse(line)), true) } };
    const client = Reflect.construct(CodexAppClient, [child, (type: string, payload: unknown) => events.push({ type, payload }), emptyEventHistory]) as CodexAppClient;
    const testClient = client as unknown as TestClient;

    const starting = client.startSkillDraftThread("D:\\site");
    const request = writes.find((item) => item.method === "thread/start");
    assert.ok(request);

    testClient.handleNotification("thread/started", { thread: { id: "normal-thread" } });
    testClient.handleNotification("thread/started", { thread: { id: "draft-thread", ephemeral: true } });
    assert.deepEqual(events, []);

    testClient.handle({ id: request.id, result: { thread: { id: "draft-thread", ephemeral: true } } });
    await starting;

    assert.deepEqual(events, [{
        type: "agent_event",
        payload: { agent: "codex", type: "thread.started", thread_id: "normal-thread" },
    }]);

    testClient.handleNotification("thread/started", { thread: { id: "draft-thread", ephemeral: true } });
    assert.equal(events.length, 1);
});

test("静默 Skill 草稿不吞掉全局 Skill 变更通知", async () => {
    const events: Array<{ type: string; payload: unknown }> = [];
    const writes: Array<Record<string, unknown>> = [];
    const child = { stdin: { write: (line: string) => (writes.push(JSON.parse(line)), true) } };
    const client = Reflect.construct(CodexAppClient, [child, (type: string, payload: unknown) => events.push({ type, payload }), emptyEventHistory]) as CodexAppClient;
    const testClient = client as unknown as TestClient;

    const starting = client.startSkillDraftThread("D:\\site");
    const request = writes.find((item) => item.method === "thread/start");
    assert.ok(request);
    testClient.handle({ id: request.id, result: { thread: { id: "draft-thread", ephemeral: true } } });
    await starting;

    testClient.handleNotification("thread/started", { thread: { id: "draft-thread", ephemeral: true } });
    testClient.handleNotification("skills/changed", {});

    assert.deepEqual(events, [{ type: "skills_changed", payload: {} }]);
});

test("静默 Skill 草稿自动拒绝未携带线程 ID 的权限请求", async () => {
    const events: Array<{ type: string; payload: unknown }> = [];
    const writes: Array<Record<string, unknown>> = [];
    const child = { stdin: { write: (line: string) => (writes.push(JSON.parse(line)), true) } };
    const client = Reflect.construct(CodexAppClient, [child, (type: string, payload: unknown) => events.push({ type, payload }), emptyEventHistory]) as CodexAppClient;
    const testClient = client as unknown as TestClient;

    const starting = client.startSkillDraftThread("D:\\site");
    const request = writes.find((item) => item.method === "thread/start");
    assert.ok(request);
    testClient.handle({ id: request.id, result: { thread: { id: "draft-thread", ephemeral: true } } });
    await starting;
    testClient.handleNotification("turn/started", { threadId: "draft-thread", turn: { id: "draft-turn", status: "inProgress" } });

    testClient.answerServerRequest({ id: 17, method: "item/permissions/requestApproval", params: { turnId: "draft-turn", permissions: { network: true } } });

    assert.deepEqual(writes.at(-1), { id: 17, result: { permissions: {}, scope: "turn" } });
    assert.deepEqual(events, []);
});

test("app-server 退出时清理尚未确认的静默线程", async () => {
    const events: Array<{ type: string; payload: unknown }> = [];
    const writes: Array<Record<string, unknown>> = [];
    const child = { stdin: { write: (line: string) => (writes.push(JSON.parse(line)), true) } };
    const client = Reflect.construct(CodexAppClient, [child, (type: string, payload: unknown) => events.push({ type, payload }), emptyEventHistory]) as CodexAppClient;
    const testClient = client as unknown as TestClient;

    const starting = client.startSkillDraftThread("D:\\site");
    testClient.handleNotification("thread/started", { thread: { id: "draft-thread", ephemeral: true } });
    assert.equal(testClient.skillDraftActive, true);

    testClient.failAll("Codex app-server exited: 1");

    assert.equal(testClient.skillDraftActive, false);
    assert.deepEqual(events, []);
    await assert.rejects(starting, /Codex app-server exited/);
});

test("app-server 在草稿运行中退出后不再等待线程取消订阅", async () => {
    const writes: Array<Record<string, unknown>> = [];
    const child = { stdin: { write: (line: string) => (writes.push(JSON.parse(line)), true) } };
    const client = Reflect.construct(CodexAppClient, [child, () => undefined, emptyEventHistory]) as CodexAppClient;
    const testClient = client as unknown as TestClient;

    const starting = client.startSkillDraftThread("D:\\site");
    const threadRequest = writes.find((item) => item.method === "thread/start");
    assert.ok(threadRequest);
    testClient.handle({ id: threadRequest.id, result: { thread: { id: "draft-thread", ephemeral: true } } });
    await starting;

    const generating = client.generateSkillDraft("draft-thread", "提炼流程", { type: "object" });
    const turnRequest = writes.find((item) => item.method === "turn/start");
    assert.ok(turnRequest);
    testClient.handle({ id: turnRequest.id, result: { turn: { id: "draft-turn" } } });
    await new Promise((resolve) => setImmediate(resolve));
    testClient.failAll("Codex app-server exited: 1");

    await assert.rejects(generating, /Codex app-server exited/);
    const writeCount = writes.length;
    await client.closeSkillDraftThread("draft-thread");
    assert.equal(writes.length, writeCount);
    await assert.rejects(client.listModels(), /Codex app-server exited/);
    assert.equal(writes.length, writeCount);
});

test("画布 Skill 草稿源保留流程信息并移除媒体、本地路径、凭据和临时任务字段", () => {
    const source = canvasSkillSource({
        projectId: "private-project",
        clientId: "private-client",
        title: "商品图流程",
        viewport: { x: 100, y: 200, k: 1.5 },
        nodes: [{
            id: "prompt-node",
            type: "text",
            title: "提示词",
            position: { x: 20, y: 30 },
            width: 480,
            height: 240,
            metadata: {
                content: "保留这段可复用流程；API Key=secret-api-key；Bearer abcdefghijklmnop",
                sourceUrl: "https://example.com/reference.png",
                extensionlessMediaUrl: "https://cdn.example.com/private-media/abc123",
                sensitiveUrl: "https://example.com/reference.png?token=secret-value",
                signedUrl: "https://example.com/reference.png?X-Amz-Signature=secret-value",
                basicAuthUrl: "https://user:password@example.com/reference.png",
                dataUrl: "data:image/png;base64,c2VjcmV0",
                blobUrl: "blob:http://localhost/private-image",
                reference: "D:\\private\\reference.png",
                referenceNote: "本地文件 D:\\private\\reference.png 参考图 https://example.com/reference.png",
                unixReference: "/var/lib/private/reference.png",
                unixReferenceNote: "文件 /root/private.png 与 file:///opt/private.png",
                batchRootId: "output-node",
                batchChildIds: ["output-node", "missing-node"],
                primaryImageId: "output-node",
                groupId: "prompt-node",
                storageKey: "canvas-private-key",
                apiKey: "secret-api-key",
                credentials: { token: "secret-token" },
                status: "running",
                progress: 75,
                errorDetails: "temporary failure",
                taskId: "task-private",
                createdAt: "2026-08-03",
                nested: { keep: "保留", password: "secret-password", preview: "blob:http://localhost/nested" },
            },
        }, {
            id: "output-node",
            type: "image",
            title: "结果图片",
            position: { x: 600, y: 30 },
            width: 480,
            height: 480,
            metadata: { content: "data:image/png;base64,c2VjcmV0" },
        }],
        connections: [{ id: "connection-1", fromNodeId: "prompt-node", toNodeId: "output-node" }],
        selectedNodeIds: ["prompt-node"],
    });

    assert.deepEqual(source, {
        title: "商品图流程",
        nodes: [{
            ref: "node-1",
            type: "text",
            title: "提示词",
            metadata: {
                content: "保留这段可复用流程；[敏感凭证已移除]；[敏感凭证已移除]",
                referenceNote: "本地文件 [本地路径已移除] 参考图 [外部地址已移除]",
                unixReferenceNote: "文件 [本地路径已移除] 与 [本地路径已移除]",
                batchRootRef: "node-2",
                batchChildRefs: ["node-2"],
                primaryImageRef: "node-2",
                groupRef: "node-1",
                nested: { keep: "保留" },
            },
        }, {
            ref: "node-2",
            type: "image",
            title: "结果图片",
        }],
        connections: [{ from: "node-1", to: "node-2" }],
        selectedNodeRefs: ["node-1"],
    });
    assert.doesNotMatch(JSON.stringify(source), /prompt-node|output-node|connection-1|secret-value|secret-api-key|abcdefghijklmnop|D:\\\\private|\/var\/|\/root\/|\/opt\/|file:|https?:\/\//);
});

test("画布 Skill 草稿源保留普通中文斜杠文本和斜杠命令", () => {
    const source = canvasSkillSource({
        nodes: [{
            id: "prompt-node",
            type: "text",
            title: "提示词",
            position: { x: 0, y: 0 },
            width: 320,
            height: 180,
            metadata: {
                content: "故事概念/剧本圣经 → 配音/音效/音乐",
                prompt: "/imagine 商品图",
            },
        }],
        connections: [],
    });

    assert.deepEqual(source, {
        nodes: [{
            ref: "node-1",
            type: "text",
            title: "提示词",
            metadata: {
                content: "故事概念/剧本圣经 → 配音/音效/音乐",
                prompt: "/imagine 商品图",
            },
        }],
        connections: [],
    });
});

test("画布 Skill 草稿源匿名化任意字符串中的已知节点 ID", () => {
    const imageNodeId = "8f36ab15-30f1-4c73-b169-f12c36584ddb";
    const source = canvasSkillSource({
        nodes: [{
            id: "prompt-node",
            type: "text",
            title: "提示词",
            position: { x: 0, y: 0 },
            width: 320,
            height: 180,
            metadata: { composerContent: `参考 @[node:${imageNodeId}] 生成商品图` },
        }, {
            id: imageNodeId,
            type: "image",
            title: "参考图",
            position: { x: 400, y: 0 },
            width: 320,
            height: 320,
            metadata: {},
        }],
        connections: [],
    });

    assert.equal(
        ((source.nodes as Array<Record<string, unknown>>)[0]?.metadata as Record<string, unknown>).composerContent,
        "参考 @[node:node-2] 生成商品图",
    );
    assert.doesNotMatch(JSON.stringify(source), new RegExp(imageNodeId));
});

test("画布 Skill 草稿源匿名化 metadata 对象键中的已知节点 ID", () => {
    const imageNodeId = "8f36ab15-30f1-4c73-b169-f12c36584ddb";
    const source = canvasSkillSource({
        nodes: [{
            id: "prompt-node",
            type: "text",
            title: "提示词",
            position: { x: 0, y: 0 },
            width: 320,
            height: 180,
            metadata: { pluginState: { [`node:${imageNodeId}`]: { label: "参考图" } } },
        }, {
            id: imageNodeId,
            type: "image",
            title: "参考图",
            position: { x: 400, y: 0 },
            width: 320,
            height: 320,
            metadata: {},
        }],
        connections: [],
    });
    const metadata = (source.nodes as Array<Record<string, unknown>>)[0]?.metadata as Record<string, unknown>;

    assert.deepEqual(metadata.pluginState, { "node:node-2": { label: "参考图" } });
    assert.doesNotMatch(JSON.stringify(source), new RegExp(imageNodeId));
});

test("画布 Skill 草稿源为截断节点保留完整快照范围内的安全引用", () => {
    const targetNodeId = "target-node-id";
    const nodes = Array.from({ length: 301 }, (_, index) => ({
        id: index === 300 ? targetNodeId : `filler-node-${index + 1}`,
        type: "text" as const,
        title: index === 0 ? "提示词" : `节点 ${index + 1}`,
        position: { x: index * 10, y: 0 },
        width: 320,
        height: 180,
        metadata: index === 0 ? { composerContent: `参考 @[node:${targetNodeId}]` } : {},
    }));
    const source = canvasSkillSource({ nodes, connections: [] });
    const firstMetadata = (source.nodes as Array<Record<string, unknown>>)[0]?.metadata as Record<string, unknown>;

    assert.equal(firstMetadata.composerContent, "参考 @[node:node-301]");
    assert.equal(source.truncated, true);
    assert.doesNotMatch(JSON.stringify(source), new RegExp(targetNodeId));
});

test("画布 Skill 草稿源限制总长度并优先保留选中流程", () => {
    const nodes = Array.from({ length: 320 }, (_, index) => ({
        id: `node-${index + 1}`,
        type: "text" as const,
        title: index === 318 ? "关联节点" : index === 319 ? "选中节点" : `普通节点 ${index + 1}`,
        position: { x: index * 10, y: 0 },
        width: 320,
        height: 180,
        metadata: { content: "流程说明".repeat(2_000) },
    }));
    const source = canvasSkillSource({
        nodes,
        connections: [{ id: "private-connection", fromNodeId: "node-319", toNodeId: "node-320" }],
        selectedNodeIds: ["node-320"],
    });
    const sourceNodes = source.nodes as Array<Record<string, unknown>>;

    assert.ok(JSON.stringify(source).length <= 120_000);
    assert.equal(sourceNodes[0]?.title, "选中节点");
    assert.equal(sourceNodes[1]?.title, "关联节点");
    assert.deepEqual(source.connections, [{ from: "node-2", to: "node-1" }]);
    assert.deepEqual(source.selectedNodeRefs, ["node-1"]);
    assert.equal(source.truncated, true);
});

test("Skill 草稿拒绝普通外部 URL，避免对话内容泄露媒体地址", () => {
    const draft = {
        name: "product-image-flow",
        displayName: "Product image flow",
        description: "Reusable image generation workflow",
        instructions: "参考图地址：https://example.com/reference.png",
        shortDescription: "Generate product images from a reusable workflow",
        defaultPrompt: "$product-image-flow",
    };

    assert.throws(() => assertDraftHasNoSensitiveValues(draft, []), /外部地址/);
});

test("Skill 草稿允许普通动作名称，但拒绝任意本地绝对路径", () => {
    const draft = {
        name: "request-review",
        displayName: "Review request",
        description: "Use node-workflow-builder to review a reusable flow",
        instructions: "Run generation-status-check, then use job-application-helper.",
        shortDescription: "Review a reusable workflow",
        defaultPrompt: "$request-review",
    };

    assert.doesNotThrow(() => assertDraftHasNoSensitiveValues(draft, []));
    assert.throws(() => assertDraftHasNoSensitiveValues({ ...draft, instructions: "读取 /var/lib/private.png" }, []), /本地路径/);
    assert.throws(() => assertDraftHasNoSensitiveValues({ ...draft, instructions: "读取 file:///root/private.png" }, []), /本地路径/);
});

test("turn/started 早于 turn/start 响应时保持完整事件归属", async () => {
    const writes: Array<Record<string, unknown>> = [];
    const events: Array<{ type: string; payload: unknown }> = [];
    const child = { stdin: { write: (line: string) => (writes.push(JSON.parse(line)), true) } };
    const client = Reflect.construct(CodexAppClient, [child, (type: string, payload: unknown) => events.push({ type, payload }), emptyEventHistory]) as CodexAppClient;
    const testClient = client as unknown as TestClient;

    const turnIds: string[] = [];
    const running = client.startTurn("thread-1", "测试", [], "request", undefined, undefined, (turnId) => turnIds.push(turnId));
    const request = writes.find((item) => item.method === "turn/start");
    assert.ok(request);

    testClient.handleNotification("turn/started", { turn: { id: "turn-1", status: "inProgress" } });
    assert.deepEqual(turnIds, ["turn-1"]);
    testClient.handleNotification("item/started", { item: { id: "reasoning-1", type: "reasoning" } });
    testClient.handleNotification("turn/completed", { turn: { id: "turn-1", status: "completed" } });
    testClient.handle({ id: request.id, result: { turn: { id: "turn-1" } } });
    await running;

    assert.deepEqual(turnIds, ["turn-1"]);
    const scopedEvents = events.filter((item) => item.type === "agent_event");
    assert.deepEqual(scopedEvents.map((item) => eventScope(item.payload)), [
        { threadId: "thread-1", turnId: "turn-1" },
        { threadId: "thread-1", turnId: "turn-1" },
        { threadId: "thread-1", turnId: "turn-1" },
    ]);
    assert.deepEqual(eventScope(events.find((item) => item.type === "agent_done")?.payload), { threadId: "thread-1", turnId: "turn-1" });
});

test("turn/start 响应早于通知时 onTurn 仍只调用一次", async () => {
    const writes: Array<Record<string, unknown>> = [];
    const events: Array<{ type: string; payload: unknown }> = [];
    const child = { stdin: { write: (line: string) => (writes.push(JSON.parse(line)), true) } };
    const client = Reflect.construct(CodexAppClient, [child, (type: string, payload: unknown) => events.push({ type, payload }), emptyEventHistory]) as CodexAppClient;
    const testClient = client as unknown as TestClient;
    const turnIds: string[] = [];

    const running = client.startTurn("thread-1", "测试", [], "request", undefined, undefined, (turnId) => turnIds.push(turnId));
    const request = writes.find((item) => item.method === "turn/start");
    assert.ok(request);
    testClient.handle({ id: request.id, result: { turn: { id: "turn-1" } } });
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(turnIds, ["turn-1"]);

    testClient.handleNotification("turn/started", { threadId: "thread-1", turn: { id: "turn-1", status: "inProgress" } });
    testClient.handleNotification("turn/completed", { threadId: "thread-1", turn: { id: "turn-1", status: "completed" } });
    await running;

    assert.deepEqual(turnIds, ["turn-1"]);
    assert.equal(events.filter((item) => item.type === "agent_event" && eventType(item.payload) === "turn.started").length, 1);
});

test("turn/started 通知缺失时使用 turn/start 响应回调", async () => {
    const writes: Array<Record<string, unknown>> = [];
    const child = { stdin: { write: (line: string) => (writes.push(JSON.parse(line)), true) } };
    const client = Reflect.construct(CodexAppClient, [child, () => undefined, emptyEventHistory]) as CodexAppClient;
    const testClient = client as unknown as TestClient;
    const turnIds: string[] = [];

    const running = client.startTurn("thread-1", "测试", [], "request", undefined, undefined, (turnId) => turnIds.push(turnId));
    const request = writes.find((item) => item.method === "turn/start");
    assert.ok(request);
    testClient.handle({ id: request.id, result: { turn: { id: "turn-1" } } });
    await new Promise((resolve) => setImmediate(resolve));

    assert.deepEqual(turnIds, ["turn-1"]);
    testClient.handleNotification("turn/completed", { threadId: "thread-1", turn: { id: "turn-1", status: "completed" } });
    await running;
    assert.deepEqual(turnIds, ["turn-1"]);
});

test("onTurn 按 threadId 和 turnId 去重", async () => {
    const writes: Array<Record<string, unknown>> = [];
    const child = { stdin: { write: (line: string) => (writes.push(JSON.parse(line)), true) } };
    const client = Reflect.construct(CodexAppClient, [child, () => undefined, emptyEventHistory]) as CodexAppClient;
    const testClient = client as unknown as TestClient;
    const turnIds: string[] = [];

    const first = client.startTurn("thread-1", "测试", [], "request", undefined, undefined, (turnId) => turnIds.push(`thread-1:${turnId}`));
    const firstRequest = writes.find((item) => item.method === "turn/start");
    assert.ok(firstRequest);
    testClient.handle({ id: firstRequest.id, result: { turn: { id: "turn-1" } } });
    await new Promise((resolve) => setImmediate(resolve));
    testClient.handleNotification("turn/started", { threadId: "thread-1", turn: { id: "turn-1", status: "inProgress" } });
    testClient.handleNotification("turn/completed", { threadId: "thread-1", turn: { id: "turn-1", status: "completed" } });
    await first;

    const second = client.startTurn("thread-2", "测试", [], "request", undefined, undefined, (turnId) => turnIds.push(`thread-2:${turnId}`));
    const secondRequest = writes.filter((item) => item.method === "turn/start").at(-1);
    assert.ok(secondRequest);
    testClient.handle({ id: secondRequest.id, result: { turn: { id: "turn-1" } } });
    await new Promise((resolve) => setImmediate(resolve));
    testClient.handleNotification("turn/started", { threadId: "thread-2", turn: { id: "turn-1", status: "inProgress" } });
    testClient.handleNotification("turn/completed", { threadId: "thread-2", turn: { id: "turn-1", status: "completed" } });
    await second;

    assert.deepEqual(turnIds, ["thread-1:turn-1", "thread-2:turn-1"]);
});

test("稀疏的命令完成通知会保留开始通知中的命令内容", () => {
    const events: Array<{ type: string; payload: unknown }> = [];
    const persisted: unknown[] = [];
    const child = { stdin: { write: () => true } };
    const history = { record: (entry: unknown) => (persisted.push(entry), Promise.resolve()) };
    const client = Reflect.construct(CodexAppClient, [child, (type: string, payload: unknown) => events.push({ type, payload }), history]) as CodexAppClient;
    const testClient = client as unknown as TestClient;

    testClient.handleNotification("item/started", { threadId: "thread-1", turnId: "turn-1", item: { id: "command-1", type: "commandExecution", command: "Get-Location", cwd: "D:\\infinite-canvas" } });
    testClient.handleNotification("item/commandExecution/outputDelta", { threadId: "thread-1", turnId: "turn-1", itemId: "command-1", delta: "D:\\infinite-canvas" });
    testClient.handleNotification("item/completed", { threadId: "thread-1", turnId: "turn-1", item: { id: "command-1", type: "commandExecution", status: "completed", exitCode: 0 } });

    const completed = events.find((event) => event.type === "agent_event" && eventType(event.payload) === "item.completed");
    const item = (completed?.payload as { item?: Record<string, unknown> })?.item;
    assert.equal(item?.command, "Get-Location");
    assert.equal(item?.cwd, "D:\\infinite-canvas");
    assert.equal(item?.status, "completed");
    assert.equal(item?.aggregatedOutput, "D:\\infinite-canvas");
    assert.deepEqual(persisted, [{
        threadId: "thread-1",
        turnId: "turn-1",
        itemId: "command-1",
        sequence: 1,
        item,
    }]);
});

test("稀疏的 plan 完成通知会保留流式正文", () => {
    const events: Array<{ type: string; payload: unknown }> = [];
    const persisted: unknown[] = [];
    const child = { stdin: { write: () => true } };
    const history = { record: (entry: unknown) => (persisted.push(entry), Promise.resolve()), recordTurn: () => Promise.resolve() };
    const client = Reflect.construct(CodexAppClient, [child, (type: string, payload: unknown) => events.push({ type, payload }), history]) as CodexAppClient;
    const testClient = client as unknown as TestClient;

    testClient.handleNotification("item/plan/delta", { threadId: "thread-1", turnId: "turn-1", itemId: "plan-1", delta: "第一步\n第二步" });
    testClient.handleNotification("item/completed", { threadId: "thread-1", turnId: "turn-1", item: { id: "plan-1", type: "plan", status: "completed" } });

    const completed = events.find((event) => event.type === "agent_event" && eventType(event.payload) === "item.completed");
    assert.equal((completed?.payload as { item?: { text?: string } })?.item?.text, "第一步\n第二步");
    assert.equal(((persisted[0] as { item?: { text?: string } })?.item?.text), "第一步\n第二步");
});

test("reasoning 完成通知缺少 summary 时保留流式摘要", () => {
    const events: Array<{ type: string; payload: unknown }> = [];
    const persisted: unknown[] = [];
    const child = { stdin: { write: () => true } };
    const history = { record: (entry: unknown) => (persisted.push(entry), Promise.resolve()), recordTurn: () => Promise.resolve() };
    const client = Reflect.construct(CodexAppClient, [child, (type: string, payload: unknown) => events.push({ type, payload }), history]) as CodexAppClient;
    const testClient = client as unknown as TestClient;

    testClient.handleNotification("item/reasoning/summaryTextDelta", { threadId: "thread-1", turnId: "turn-1", itemId: "reasoning-1", summaryIndex: 0, delta: "分析结果" });
    testClient.handleNotification("item/completed", { threadId: "thread-1", turnId: "turn-1", item: { id: "reasoning-1", type: "reasoning", status: "completed" } });

    const completed = events.find((event) => event.type === "agent_event" && eventType(event.payload) === "item.completed");
    assert.equal((completed?.payload as { item?: { summary?: string } })?.item?.summary, "分析结果");
    assert.equal(((persisted[0] as { item?: { summary?: string } })?.item?.summary), "分析结果");
});

test("流式更新只发送当前增量而不重复传输累计正文", async () => {
    const events: Array<{ type: string; payload: unknown }> = [];
    const child = { stdin: { write: () => true } };
    const client = Reflect.construct(CodexAppClient, [child, (type: string, payload: unknown) => events.push({ type, payload }), emptyEventHistory]) as CodexAppClient;
    const testClient = client as unknown as TestClient;

    testClient.handleNotification("item/agentMessage/delta", { threadId: "thread-1", turnId: "turn-1", itemId: "assistant-1", delta: "第一段" });
    await new Promise((resolve) => setTimeout(resolve, 50));
    testClient.handleNotification("item/agentMessage/delta", { threadId: "thread-1", turnId: "turn-1", itemId: "assistant-1", delta: "第二段" });
    await new Promise((resolve) => setTimeout(resolve, 50));

    const updates = events.filter((event) => event.type === "agent_event" && eventType(event.payload) === "item.updated");
    assert.deepEqual(updates.map((event) => (event.payload as { item: { delta?: string; text?: string } }).item), [
        { id: "assistant-1", type: "agent_message", delta: "第一段" },
        { id: "assistant-1", type: "agent_message", delta: "第二段" },
    ]);
});

test("新版协作工具完成通知会归一化并写入补充历史", () => {
    const events: Array<{ type: string; payload: unknown }> = [];
    const persisted: unknown[] = [];
    const child = { stdin: { write: () => true } };
    const history = { record: (entry: unknown) => (persisted.push(entry), Promise.resolve()), recordTurn: () => Promise.resolve() };
    const client = Reflect.construct(CodexAppClient, [child, (type: string, payload: unknown) => events.push({ type, payload }), history]) as CodexAppClient;
    const testClient = client as unknown as TestClient;

    testClient.handleNotification("item/completed", { threadId: "thread-1", turnId: "turn-1", item: { id: "collab-1", type: "collabAgentToolCall", status: "completed" } });

    const completed = events.find((event) => event.type === "agent_event" && eventType(event.payload) === "item.completed");
    assert.equal((completed?.payload as { item?: { type?: string } })?.item?.type, "collab_tool_call");
    assert.equal(((persisted[0] as { item?: { type?: string } })?.item?.type), "collab_tool_call");
});

test("并行条目按开始顺序保存而不是完成顺序", () => {
    const persisted: unknown[] = [];
    const child = { stdin: { write: () => true } };
    const history = { record: (entry: unknown) => (persisted.push(entry), Promise.resolve()) };
    const client = Reflect.construct(CodexAppClient, [child, () => undefined, history]) as CodexAppClient;
    const testClient = client as unknown as TestClient;

    testClient.handleNotification("item/started", { threadId: "thread-1", turnId: "turn-1", item: { id: "first", type: "commandExecution", command: "first" } });
    testClient.handleNotification("item/started", { threadId: "thread-1", turnId: "turn-1", item: { id: "second", type: "commandExecution", command: "second" } });
    testClient.handleNotification("item/completed", { threadId: "thread-1", turnId: "turn-1", item: { id: "second", type: "commandExecution", status: "completed" } });
    testClient.handleNotification("item/completed", { threadId: "thread-1", turnId: "turn-1", item: { id: "first", type: "commandExecution", status: "completed" } });

    assert.deepEqual(persisted.map((entry) => ({ itemId: (entry as { itemId: string }).itemId, sequence: (entry as { sequence: number }).sequence })), [
        { itemId: "second", sequence: 2 },
        { itemId: "first", sequence: 1 },
    ]);
});

test("turn 完成通知会保存本轮输入与终态 turn", async () => {
    const persistedTurns: unknown[] = [];
    const writes: Array<Record<string, unknown>> = [];
    const child = { stdin: { write: (line: string) => (writes.push(JSON.parse(line)), true) } };
    const history = { record: () => Promise.resolve(), recordTurn: (entry: unknown) => (persistedTurns.push(entry), Promise.resolve()) };
    const client = Reflect.construct(CodexAppClient, [child, () => undefined, history]) as CodexAppClient;
    const testClient = client as unknown as TestClient;

    const running = client.startTurn("thread-1", "$command-runner 执行 Get-Location", [], "request", undefined, undefined, undefined, undefined, "执行 Get-Location");
    const request = writes.find((item) => item.method === "turn/start");
    assert.ok(request);
    testClient.handle({ id: request.id, result: { turn: { id: "turn-1" } } });
    await new Promise((resolve) => setImmediate(resolve));
    testClient.handleNotification("turn/completed", { threadId: "thread-1", turn: { id: "turn-1", status: "completed", durationMs: 120 } });
    await running;

    assert.deepEqual(persistedTurns, [{ threadId: "thread-1", turnId: "turn-1", turn: { id: "turn-1", status: "completed", durationMs: 120, input: "$command-runner 执行 Get-Location", messageText: "执行 Get-Location" } }]);
});

test("turn 完成状态会等待补充历史落盘后再广播", async () => {
    const events: Array<{ type: string; payload: unknown }> = [];
    let release!: () => void;
    const persisted = new Promise<void>((resolve) => { release = resolve; });
    const child = { stdin: { write: () => true } };
    const history = { record: () => Promise.resolve(), recordTurn: () => persisted };
    const client = Reflect.construct(CodexAppClient, [child, (type: string, payload: unknown) => events.push({ type, payload }), history]) as CodexAppClient;
    const testClient = client as unknown as TestClient;

    testClient.handleNotification("turn/completed", { threadId: "thread-1", turn: { id: "turn-1", status: "completed" } });
    assert.equal(events.some((event) => event.type === "agent_event" && eventType(event.payload) === "turn.completed"), false);
    assert.equal(events.some((event) => event.type === "agent_done"), false);

    release();
    await new Promise((resolve) => setImmediate(resolve));

    assert.equal(events.some((event) => event.type === "agent_event" && eventType(event.payload) === "turn.completed"), true);
    assert.equal(events.some((event) => event.type === "agent_done"), true);
});

test("app-server 失效时清除不能跨进程复用的 turn 状态", () => {
    const child = { stdin: { write: () => true } };
    const client = Reflect.construct(CodexAppClient, [child, () => undefined, emptyEventHistory]) as CodexAppClient;
    const testClient = client as unknown as TestClient;
    testClient.completedTurns.set("thread-1\0turn-1", null);
    testClient.plansByTurn.set("thread-1\0turn-1", { threadId: "thread-1" });
    testClient.usageByTurn.set("thread-1\0turn-1", { inputTokens: 1 });

    testClient.failAll("app-server stopped");

    assert.equal(testClient.completedTurns.size, 0);
    assert.equal(testClient.plansByTurn.size, 0);
    assert.equal(testClient.usageByTurn.size, 0);
});

test("app-server 在 turn 完成通知前退出时保存失败终态", async () => {
    const events: Array<{ type: string; payload: unknown }> = [];
    const persistedTurns: unknown[] = [];
    const child = { stdin: { write: () => true } };
    const history = { record: () => Promise.resolve(), recordTurn: (entry: unknown) => (persistedTurns.push(entry), Promise.resolve()) };
    const client = Reflect.construct(CodexAppClient, [child, (type: string, payload: unknown) => events.push({ type, payload }), history]) as CodexAppClient;
    const testClient = client as unknown as TestClient;

    const running = client.startTurn("thread-1", "$failure-check 执行失败任务", [], "request", undefined, undefined, undefined, undefined, "执行失败任务");
    testClient.handle({ id: 1, result: { turn: { id: "turn-1" } } });
    await new Promise((resolve) => setImmediate(resolve));
    testClient.failAll("Codex app-server exited: 1");
    await assert.rejects(running, /Codex app-server exited/);

    assert.deepEqual(persistedTurns, [{
        threadId: "thread-1",
        turnId: "turn-1",
        turn: { id: "turn-1", status: "failed", error: { message: "Codex app-server exited: 1" }, input: "$failure-check 执行失败任务", messageText: "执行失败任务" },
    }]);
    const completed = events.find((event) => event.type === "agent_event" && eventType(event.payload) === "turn.completed");
    assert.equal((completed?.payload as { status?: string })?.status, "failed");
});

test("turn/started 已到达但 turn/start 尚未响应时退出仍保存失败终态", async () => {
    const writes: Array<Record<string, unknown>> = [];
    const events: Array<{ type: string; payload: unknown }> = [];
    const persistedTurns: unknown[] = [];
    const child = { stdin: { write: (line: string) => (writes.push(JSON.parse(line)), true) } };
    const history = { record: () => Promise.resolve(), recordTurn: (entry: unknown) => (persistedTurns.push(entry), Promise.resolve()) };
    const client = Reflect.construct(CodexAppClient, [child, (type: string, payload: unknown) => events.push({ type, payload }), history]) as CodexAppClient;
    const testClient = client as unknown as TestClient;

    const running = client.startTurn("thread-1", "响应前退出", [], "request");
    assert.ok(writes.some((item) => item.method === "turn/start"));
    testClient.handleNotification("turn/started", { threadId: "thread-1", turn: { id: "turn-1", status: "inProgress" } });
    testClient.failAll("Codex app-server exited: 1");
    await assert.rejects(running, /Codex app-server exited/);

    assert.deepEqual(persistedTurns, [{
        threadId: "thread-1",
        turnId: "turn-1",
        turn: { id: "turn-1", status: "failed", error: { message: "Codex app-server exited: 1" }, input: "响应前退出" },
    }]);
    assert.equal(events.some((event) => event.type === "agent_event" && eventType(event.payload) === "turn.completed"), true);
    assert.equal(events.some((event) => event.type === "agent_done"), true);
});

test("app-server 退出时等待失败历史落盘后再结束 turn", async () => {
    const writes: Array<Record<string, unknown>> = [];
    const events: Array<{ type: string; payload: unknown }> = [];
    let release!: () => void;
    const persisted = new Promise<void>((resolve) => { release = resolve; });
    const child = { stdin: { write: (line: string) => (writes.push(JSON.parse(line)), true) } };
    const history = { record: () => Promise.resolve(), recordTurn: () => persisted };
    const client = Reflect.construct(CodexAppClient, [child, (type: string, payload: unknown) => events.push({ type, payload }), history]) as CodexAppClient;
    const testClient = client as unknown as TestClient;

    const running = client.startTurn("thread-1", "等待落盘", [], "request");
    const request = writes.find((item) => item.method === "turn/start");
    assert.ok(request);
    testClient.handle({ id: request.id, result: { turn: { id: "turn-1" } } });
    await new Promise((resolve) => setImmediate(resolve));
    let settled = false;
    const outcome = running.then(() => { settled = true; }, () => { settled = true; });

    testClient.failAll("Codex app-server exited: 1");
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(settled, false);
    assert.equal(events.some((event) => event.type === "agent_event" && eventType(event.payload) === "turn.completed"), false);
    assert.equal(events.some((event) => event.type === "agent_done"), false);

    release();
    await outcome;
    assert.equal(settled, true);
    assert.equal(events.some((event) => event.type === "agent_event" && eventType(event.payload) === "turn.completed"), true);
    assert.equal(events.some((event) => event.type === "agent_done"), true);
});

test("Codex 配置监听路径解析相对与绝对模型目录，且签名能感知原子替换", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "canvas-codex-sig-"));
    try {
        const rel = codexConfigWatchPaths({ model_catalog_json: "imported-model-catalog.json" }, { CODEX_HOME: root });
        assert.deepEqual(rel, [path.join(root, "config.toml"), path.join(root, "imported-model-catalog.json")]);
        const absCatalog = path.join(root, "sub", "models.json");
        const abs = codexConfigWatchPaths({ model_catalog_json: absCatalog }, { CODEX_HOME: root });
        assert.deepEqual(abs, [path.join(root, "config.toml"), absCatalog]);

        const catalogFile = path.join(root, "imported-model-catalog.json");
        await fs.writeFile(catalogFile, '{"models":[{"slug":"a"}]}');
        const before = await readFileSignature(rel);
        const tempFile = path.join(root, "imported-model-catalog.json.tmp");
        await fs.writeFile(tempFile, '{"models":[{"slug":"a"},{"slug":"b"}]}');
        await fs.rename(tempFile, catalogFile);
        const after = await readFileSignature(rel);
        assert.notEqual(before, after);
    } finally {
        await fs.rm(root, { recursive: true, force: true });
    }
});

function eventScope(payload: unknown) {
    const value = payload && typeof payload === "object" ? payload as Record<string, unknown> : {};
    return { threadId: value.thread_id, turnId: value.turn_id };
}

function eventType(payload: unknown) {
    return payload && typeof payload === "object" ? (payload as Record<string, unknown>).type : undefined;
}
