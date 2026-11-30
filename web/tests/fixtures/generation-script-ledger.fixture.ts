import { beforeEach, expect, mock, test } from "bun:test";
import { createHash } from "node:crypto";
import type { GenerationTaskRow } from "../../src/server/generation-tasks";

const context = { id: "workspace-a", userId: "actor-a", role: "editor" as const };
const script = "return generate();";
const digest = createHash("sha256").update(script).digest("hex");
const input = { requestId: "request-a", kind: "image" as const, prompt: "test", model: "channel::model", settings: { count: 2 }, references: [] };
const body = { ...input, creationSessionId: "session-a", scriptDigest: digest };
const rows = new Map<string, GenerationTaskRow>();
const media = new Map<string, { mime_type: string; bytes: string; remote_path: string }>();
let confirmedBy: string;
let confirmedDigest: string;
let confirmedRequest: typeof input;
let memberRole: string;
let resolvedScript: string;
let transactionQueue = Promise.resolve();

async function queryOne(_tx: unknown, sql: string, ...params: unknown[]) {
    if (sql.includes("FROM workspace_members")) return { role: memberRole };
    if (sql.includes("FROM backup_runs")) return null;
    if (sql.includes("FROM workspace_data")) return { updated_by: confirmedBy, payload: JSON.stringify({ sessions: [{ id: "session-a", items: [{ requestId: input.requestId, request: confirmedRequest, scriptDigest: confirmedDigest }] }] }) };
    if (sql.includes("SELECT * FROM generation_tasks")) return [...rows.values()].find((row) => row.workspace_id === params[0] && (sql.includes("request_id =") ? row.request_id === params[1] : row.id === params[1])) || null;
    if (sql.includes("INSERT INTO generation_tasks")) {
        const row = {
            id: params[0], workspace_id: params[1], actor_user_id: params[2], request_id: params[3], request_hash: params[4], kind: params[5],
            request_snapshot: JSON.parse(String(params[6])), provider_snapshot: JSON.parse(String(params[7])),
            script_digest: params[8], script_claim_hash: params[9], script_claimed_by: params[2], script_claimed_at: new Date(),
            status: "needs_attention", error_code: "script_claimed", outputs: [], submissions: [], upstream: null, raw_result: null,
            revision: 1, hidden: false, poll_count: 0, next_poll_at: null, worker_id: null, created_at: new Date(), updated_at: new Date(),
        } as GenerationTaskRow;
        rows.set(row.id, row);
        return row;
    }
    if (sql.includes("FROM media_files")) return media.get(`${params[0]}:${params[1]}`) || null;
    if (sql.startsWith("UPDATE generation_tasks SET outputs")) {
        const row = rows.get(String(params[0]))!;
        row.outputs = JSON.parse(String(params[2]));
        row.status = params[3] as GenerationTaskRow["status"];
        row.error_code = null;
        row.revision++;
        return row;
    }
    throw new Error(`Unexpected query ${sql}`);
}

mock.module("../../src/server/db", () => ({
    databaseUrl: () => { throw new Error("real database forbidden"); },
    getPool: async () => ({}), queryOne, queryMany: async () => [], execute: async () => {},
    toIso: (value: Date) => value.toISOString(),
    withTransaction: async (work: (tx: unknown) => Promise<unknown>) => {
        const previous = transactionQueue;
        let release!: () => void;
        transactionQueue = new Promise<void>((resolve) => { release = resolve; });
        await previous;
        try { return await work({}); } finally { release(); }
    },
}));

const { claimCreationScript, createGenerationTask, finishCreationScript, resumeGenerationTask } = await import("../../src/server/generation-tasks");
const options = { resolveChannel: async () => ({ id: "channel", model: "model", script: resolvedScript, baseUrl: "https://example.test/v1", apiFormat: "openai" as const, apiKey: "server-secret" }) };
const output = { id: "client-id", storageKey: "image:one", mimeType: "image/png", bytes: 3 };

beforeEach(() => {
    rows.clear();
    media.clear();
    media.set("workspace-a:image:one", { mime_type: "image/png", bytes: "3", remote_path: "" });
    media.set("workspace-a:image:two", { mime_type: "image/png", bytes: "3", remote_path: "" });
    confirmedBy = context.userId;
    confirmedDigest = digest;
    confirmedRequest = input;
    memberRole = "editor";
    resolvedScript = `\n ${script}\n `;
});

test("concurrent claims produce exactly one token and one row with hashed ownership", async () => {
    const claims = await Promise.all(Array.from({ length: 8 }, () => claimCreationScript(context, body, options)));
    expect(rows.size).toBe(1);
    const initial = claims.filter((claim) => claim.claimToken);
    expect(initial).toHaveLength(1);
    const row = [...rows.values()][0];
    expect(row.script_claim_hash).toBe(createHash("sha256").update(initial[0].claimToken!).digest("hex"));
    expect(row.script_claim_hash).not.toBe(initial[0].claimToken);
    expect(JSON.stringify(initial[0].task)).not.toContain(row.script_claim_hash!);
    expect(JSON.stringify(initial[0].task)).not.toContain("server-secret");
    expect(row.status).toBe("needs_attention");
    expect(row.submissions).toEqual([]);
});

test("same request ordinary route returns ledger receipt without dispatch", async () => {
    const claimed = await claimCreationScript(context, body, options);
    expect((await createGenerationTask(context, input, { resolveChannel: async () => { throw new Error("dispatch forbidden"); } })).id).toBe(claimed.task.id);
    await expect(resumeGenerationTask(context, claimed.task.id)).rejects.toThrow("不能安全自动恢复");
});

test("claim cannot replace a provider row with the same request", async () => {
    const claimed = await claimCreationScript(context, body, options);
    rows.get(claimed.task.id)!.script_digest = null;
    await expect(claimCreationScript(context, body, options)).rejects.toThrow("未重复执行");
    expect(rows.size).toBe(1);
});

test("changed digest or request never creates a new task", async () => {
    await claimCreationScript(context, body, options);
    await expect(claimCreationScript(context, { ...body, scriptDigest: "f".repeat(64) }, options)).rejects.toThrow("未重复执行");
    await expect(claimCreationScript(context, { ...body, prompt: "changed" }, options)).rejects.toThrow("未重复执行");
    expect(rows.size).toBe(1);
});

test("first claim binds confirmer, confirmed request, saved digest and current script", async () => {
    confirmedBy = "other-editor";
    await expect(claimCreationScript(context, body, options)).rejects.toThrow("确认人");
    confirmedBy = context.userId;
    confirmedRequest = { ...input, prompt: "changed" };
    await expect(claimCreationScript(context, body, options)).rejects.toThrow("不一致");
    confirmedRequest = input;
    confirmedDigest = "a".repeat(64);
    await expect(claimCreationScript(context, body, options)).rejects.toThrow("确认记录已变化");
    confirmedDigest = digest;
    resolvedScript = "different script";
    await expect(claimCreationScript(context, body, options)).rejects.toMatchObject({ status: 409, code: "script_confirmation_changed" });
    expect(rows.size).toBe(0);
});

test("legacy model names, canvas, text and revoked write role cannot claim", async () => {
    confirmedRequest = { ...input, model: "model" };
    await expect(claimCreationScript(context, { ...body, model: "model" }, options)).rejects.toThrow("明确的脚本模型");
    await expect(claimCreationScript(context, { ...body, canvasTarget: { projectId: "p", nodeId: "n" } }, options)).rejects.toThrow("创作工作台");
    await expect(claimCreationScript(context, { ...body, kind: "text" }, options)).rejects.toThrow("创作工作台");
    memberRole = "viewer";
    await expect(claimCreationScript(context, body, options)).rejects.toThrow("写入权限");
    expect(rows.size).toBe(0);
});

test("finish validates actor, token, workspace, saved bytes and nonempty receipt", async () => {
    const claimed = await claimCreationScript(context, body, options);
    const finish = (receipt = { outputs: [output] }) => finishCreationScript(context, claimed.task.id, claimed.claimToken!, receipt);
    await expect(finishCreationScript({ ...context, userId: "other" }, claimed.task.id, claimed.claimToken!, { outputs: [output] })).rejects.toThrow("凭据无效");
    await expect(finishCreationScript(context, claimed.task.id, "bad", { outputs: [output] })).rejects.toThrow("凭据无效");
    await expect(finishCreationScript({ ...context, id: "workspace-b" }, claimed.task.id, claimed.claimToken!, { outputs: [output] })).rejects.toThrow("不存在");
    await expect(finish({ outputs: [] })).rejects.toThrow("尚未确认");
    await expect(finish({ outputs: [{ ...output, bytes: 4 }] })).rejects.toThrow("类型不匹配");
    await expect(finish({ outputs: [{ ...output, storageKey: "image:missing" }] })).rejects.toThrow("类型不匹配");
    expect(rows.get(claimed.task.id)!.status).toBe("needs_attention");
    const task = await finish();
    expect(task.status).toBe("partial");
    expect(task.outputs[0].bytes).toBe(3);
    expect(task.outputs[0].id).toBe(`${task.id}-script-0`);
    expect((await finish()).revision).toBe(task.revision);
    await expect(finish({ outputs: [{ ...output, storageKey: "image:two" }] })).rejects.toThrow("不同的结果回执");
});

test("complete result succeeds and restored credentials cannot finish or reclaim", async () => {
    const claimed = await claimCreationScript(context, body, options);
    const task = await finishCreationScript(context, claimed.task.id, claimed.claimToken!, { outputs: [output, { ...output, storageKey: "image:two" }] });
    expect(task.status).toBe("succeeded");
    rows.get(task.id)!.script_claim_hash = null;
    await expect(finishCreationScript(context, task.id, claimed.claimToken!, { outputs: [output] })).rejects.toThrow("不存在");
    expect((await claimCreationScript(context, body, options)).claimToken).toBeUndefined();
});
