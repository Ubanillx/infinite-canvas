import { beforeEach, expect, mock, test } from "bun:test";
import type { AiConfig } from "../../src/stores/use-config-store";
import type { CreateGenerationTask, GenerationTask, GenerationTaskOutput } from "../../src/types/generation-task";

const records = new Map<string, unknown>();
let workspace = "workspace";
let userId = "owner";
let claimed = false;
let failUpload = false;
let failFinish = false;
let changeWorkspaceOnClaim = false;
let onGenerated = () => {};
let generationCount = 0;
let finishCount = 0;
let source = "return image;";
let uploadedWorkspaces: string[] = [];
const task = { id: "task", requestId: "request", workspaceId: "workspace", status: "needs_attention", outputs: [] } as unknown as GenerationTask;
mock.module("localforage", () => ({ default: { createInstance: () => ({
    getItem: async (key: string) => structuredClone(records.get(key)),
    setItem: async (key: string, value: unknown) => { records.set(key, structuredClone(value)); },
    removeItem: async (key: string) => { records.delete(key); },
}) } }));
mock.module("@/lib/workspace", () => ({ getActiveWorkspace: () => ({ id: workspace, role: "owner" }) }));
mock.module("@/stores/use-session-store", () => ({ useSessionStore: { getState: () => ({ user: { id: userId } }) } }));
mock.module("@/stores/use-config-store", () => ({ resolveModelScript: () => source }));
mock.module("@/services/api/generation-tasks", () => ({
    claimCreationScript: async () => {
        if (changeWorkspaceOnClaim) workspace = "other";
        if (claimed) return { task };
        claimed = true;
        return { task, claimToken: "private-token" };
    },
    finishCreationScript: async (_workspace: string, _task: string, token: string, receipt: { outputs: GenerationTaskOutput[] }) => {
        finishCount += 1;
        expect(token).toBe("private-token");
        expect(receipt.outputs).toHaveLength(1);
        if (failFinish) throw new Error("finish unavailable");
        return { ...task, status: "succeeded", outputs: receipt.outputs };
    },
}));
mock.module("@/services/api/image", () => ({ requestScriptImage: async () => { generationCount += 1; onGenerated(); return [{ dataUrl: "https://provider/image.png" }]; } }));
mock.module("@/services/api/audio", () => ({ requestAudioGeneration: async () => { generationCount += 1; return new Blob(["audio"], { type: "audio/mpeg" }); } }));
mock.module("@/services/api/video", () => ({ requestScriptVideo: async () => { generationCount += 1; onGenerated(); return { blob: new Blob(["video"], { type: "video/mp4" }) }; } }));
mock.module("@/services/api/remote-media", () => ({ readRemoteMediaBlob: async () => new Blob(["image"], { type: "image/png" }) }));
async function upload(blob: Blob) {
    if (failUpload) throw new Error("upload unavailable");
    return { storageKey: "media:stored", mimeType: blob.type, bytes: blob.size, width: 1, height: 1 };
}
mock.module("@/services/image-storage", () => ({ uploadImage: upload }));
mock.module("@/services/file-storage", () => ({ uploadMediaFile: async (blob: Blob, _kind: string, options: { workspaceId: string }) => { uploadedWorkspaces.push(options.workspaceId); return upload(blob); } }));
const { digestScript, finishSavedCreationScript, hasSavedScriptResult, startCreationScript } = await import("../../src/pages/create/creation-script");
const request: CreateGenerationTask = { requestId: "request", kind: "image", prompt: "test", model: "script", settings: {}, references: [] };
const config = {} as AiConfig;
const start = async (input = request, digest?: string, signal?: AbortSignal) => startCreationScript("workspace", input, "session", digest || await digestScript(source), config, () => {}, signal);

beforeEach(() => {
    records.clear(); workspace = "workspace"; userId = "owner"; claimed = false; failUpload = false; failFinish = false; changeWorkspaceOnClaim = false; onGenerated = () => {}; generationCount = 0; finishCount = 0; source = "return image;"; uploadedWorkspaces = [];
});

test("one token permits one execution and repeat claim returns existing task", async () => {
    expect((await start()).status).toBe("succeeded");
    expect((await start()).status).toBe("needs_attention");
    expect(generationCount).toBe(1);
    expect(records.size).toBe(0);
});

test("saved provider output survives upload failure and only archiving resumes", async () => {
    failUpload = true;
    await expect(start()).rejects.toThrow("upload unavailable");
    expect(await hasSavedScriptResult("workspace", "request")).toBe(true);
    failUpload = false;
    expect((await finishSavedCreationScript("workspace", "request")).status).toBe("succeeded");
    expect(generationCount).toBe(1);
});

test("completion receipt can retry without uploading or generating again", async () => {
    failFinish = true;
    await expect(start()).rejects.toThrow("finish unavailable");
    failUpload = true;
    failFinish = false;
    await finishSavedCreationScript("workspace", "request");
    expect(generationCount).toBe(1);
    expect(finishCount).toBe(2);
});

test("workspace switch after claim prevents execution", async () => {
    changeWorkspaceOnClaim = true;
    await expect(start()).rejects.toThrow("工作区");
    expect(generationCount).toBe(0);
    expect(records.size).toBe(0);
});

test("a result returned during workspace switch is retained for its original account and workspace", async () => {
    onGenerated = () => { workspace = "other"; };
    await expect(start()).rejects.toThrow("工作区已切换");
    await expect(finishSavedCreationScript("other", "request")).rejects.toThrow("结果未知");
    workspace = "workspace";
    userId = "another-editor";
    expect(await hasSavedScriptResult("workspace", "request")).toBe(false);
    await expect(finishSavedCreationScript("workspace", "request")).rejects.toThrow("结果未知");
    userId = "owner";
    expect((await finishSavedCreationScript("workspace", "request")).status).toBe("succeeded");
    expect(generationCount).toBe(1);
});

test("an aborted page saves a returned video before stopping archival", async () => {
    const controller = new AbortController();
    onGenerated = () => controller.abort();
    await expect(start({ ...request, kind: "video" }, undefined, controller.signal)).rejects.toMatchObject({ name: "AbortError" });
    expect(await hasSavedScriptResult("workspace", "request")).toBe(true);
    expect(finishCount).toBe(0);
    expect((await finishSavedCreationScript("workspace", "request")).status).toBe("succeeded");
    expect(generationCount).toBe(1);
});

test("changed source rejects before claim", async () => {
    const digest = await digestScript(source);
    source = "return changed;";
    await expect(start(request, digest)).rejects.toMatchObject({ code: "script_confirmation_changed" });
    expect(claimed).toBe(false);
    expect(generationCount).toBe(0);
});

test("audio and video results archive under pinned workspace", async () => {
    await start({ ...request, kind: "audio" });
    claimed = false;
    await start({ ...request, kind: "video" });
    expect(generationCount).toBe(2);
    expect(uploadedWorkspaces).toEqual(["workspace", "workspace"]);
});

test("missing raw result cannot restart generation", async () => {
    await expect(finishSavedCreationScript("workspace", "request")).rejects.toThrow("结果未知");
    expect(generationCount).toBe(0);
});
