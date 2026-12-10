// 验证 AtlasCloud 的输入校验发生在建单之前：校验失败时不得执行 INSERT，用户直接看到明确提示。
import { expect, mock, test } from "bun:test";
import type { GenerationTaskRow } from "../../src/server/generation-tasks";

const context = { id: "workspace-a", userId: "actor-a", role: "editor" as const };
let inserts = 0;
const media = new Map<string, { object_version: string; mime_type: string; remote_path: string }>();

async function queryOne(_tx: unknown, sql: string, ...params: unknown[]) {
    if (sql.includes("FROM workspace_members")) return { role: "editor" };
    if (sql.includes("FROM backup_runs")) return null;
    if (sql.includes("FROM workspace_data")) return null;
    if (sql.includes("SELECT * FROM generation_tasks")) return null;
    if (sql.includes("INSERT INTO generation_tasks")) {
        inserts += 1;
        return { id: params[0], workspace_id: params[1], actor_user_id: params[2], request_id: params[3], request_hash: params[4], kind: params[5], request_snapshot: JSON.parse(String(params[6])), provider_snapshot: JSON.parse(String(params[7])), status: "queued", submissions: JSON.parse(String(params[8])), outputs: [], revision: 1, hidden: false, created_at: new Date(), updated_at: new Date() } as unknown as GenerationTaskRow;
    }
    if (sql.includes("FROM media_files")) return media.get(`${params[0]}:${params[1]}`) || null;
    if (sql.includes("INSERT INTO generation_task_references") || sql.startsWith("DELETE")) return null;
    throw new Error(`Unexpected query ${sql}`);
}

mock.module("../../src/server/db", () => ({
    databaseUrl: () => { throw new Error("real database forbidden"); },
    getPool: async () => ({}), queryOne, queryMany: async () => [], execute: async () => {},
    toIso: (value: Date) => value.toISOString(),
    withTransaction: async (work: (tx: unknown) => Promise<unknown>) => work({}),
}));

const { createGenerationTask } = await import("../../src/server/generation-tasks");

const channel = { id: "atlas", baseUrl: "https://atlas.example.test/api/v1", apiKey: "test", apiFormat: "atlas" as const, model: "bytedance/seedream-v5.0-pro/text-to-image" };
const reference = { kind: "image" as const, storageKey: "image:abc123" };
const request = (model: string, references: unknown[]) => ({ requestId: `request-${model}-${references.length}`, kind: "image" as const, prompt: "test", model, settings: { count: 1 }, references });

test("rejects a text-to-image endpoint with a reference before creating any task", async () => {
    inserts = 0;
    media.set("workspace-a:image:abc123", { object_version: "v1", mime_type: "image/png", remote_path: "" });
    const error = await createGenerationTask(context, request(channel.model, [reference]), { resolveChannel: async () => channel }).catch((failure: unknown) => failure);
    expect(error).toMatchObject({ message: "该 AtlasCloud 文生图模型不接受参考图", status: 422 });
    expect(inserts).toBe(0);
});

test("rejects an edit endpoint without references before creating any task", async () => {
    inserts = 0;
    const error = await createGenerationTask(context, request("bytedance/seedream-v5.0-pro/edit", []), { resolveChannel: async () => ({ ...channel, model: "bytedance/seedream-v5.0-pro/edit" }) }).catch((failure: unknown) => failure);
    expect(error).toMatchObject({ message: "该 AtlasCloud 图生图模型需要参考图", status: 422 });
    expect(inserts).toBe(0);
});

test("rejects endpoints the image workbench cannot use before creating any task", async () => {
    inserts = 0;
    media.set("workspace-a:image:abc123", { object_version: "v1", mime_type: "image/png", remote_path: "" });
    const error = await createGenerationTask(context, request("hi3d/v3.0-master/image-to-3d", [reference]), { resolveChannel: async () => ({ ...channel, model: "hi3d/v3.0-master/image-to-3d" }) }).catch((failure: unknown) => failure);
    expect(error).toMatchObject({ message: "该 AtlasCloud 模型输出 3D 文件，图片工作台暂不支持", status: 422 });
    expect(inserts).toBe(0);
});

test("still creates a task for a valid text-to-image request", async () => {
    inserts = 0;
    const task = await createGenerationTask(context, request(channel.model, []), { resolveChannel: async () => channel });
    expect(task).toMatchObject({ id: expect.any(String) });
    expect(inserts).toBe(1);
});
