import localforage from "localforage";

import { getActiveWorkspace } from "@/lib/workspace";
import { requestAudioGeneration } from "@/services/api/audio";
import { claimCreationScript, finishCreationScript } from "@/services/api/generation-tasks";
import { requestScriptImage } from "@/services/api/image";
import { readRemoteMediaBlob } from "@/services/api/remote-media";
import { requestScriptVideo, type VideoGenerationResult } from "@/services/api/video";
import { uploadImage } from "@/services/image-storage";
import { uploadMediaFile } from "@/services/file-storage";
import { resolveModelScript, type AiConfig } from "@/stores/use-config-store";
import { useSessionStore } from "@/stores/use-session-store";
import { SCRIPT_CONFIRMATION_CHANGED, type CreateGenerationTask, type GenerationTask, type GenerationTaskOutput } from "@/types/generation-task";

type ScriptResult = { kind: "image"; images: string[] } | { kind: "audio"; blob: Blob } | { kind: "video"; video: VideoGenerationResult };
type ScriptReceipt = { taskId: string; claimToken: string; result?: ScriptResult; outputs: GenerationTaskOutput[] };
const receipts = localforage.createInstance({ name: "infinite-canvas", storeName: "creation_script_receipts" });
const currentUserId = () => useSessionStore.getState().user?.id;
const receiptKey = (userId: string, workspaceId: string, requestId: string) => JSON.stringify([userId, workspaceId, requestId]);

function assertWorkspace(workspaceId: string, userId: string | undefined, signal?: AbortSignal): asserts userId is string {
    signal?.throwIfAborted();
    const workspace = getActiveWorkspace();
    if (!userId || userId !== currentUserId() || workspace?.id !== workspaceId || workspace.role === "viewer") throw new Error("账号或工作区已切换，或没有写入权限");
}

export async function digestScript(script: string) {
    const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(script));
    return [...new Uint8Array(hash)].map((value) => value.toString(16).padStart(2, "0")).join("");
}

export async function hasSavedScriptResult(workspaceId: string, requestId: string) {
    const userId = currentUserId();
    return Boolean(userId && (await receipts.getItem<ScriptReceipt>(receiptKey(userId, workspaceId, requestId)).catch(() => null))?.result);
}

export async function finishSavedCreationScript(workspaceId: string, requestId: string, signal?: AbortSignal) {
    const userId = currentUserId();
    assertWorkspace(workspaceId, userId, signal);
    const key = receiptKey(userId, workspaceId, requestId);
    const receipt = await receipts.getItem<ScriptReceipt>(key);
    if (!receipt?.result) throw new Error("脚本结果未知，请先核对供应商记录");
    const result = receipt.result;
    const count = result.kind === "image" ? result.images.length : 1;
    for (let index = receipt.outputs.length; index < count; index += 1) {
        assertWorkspace(workspaceId, userId, signal);
        const blob = result.kind === "image" ? await readRemoteMediaBlob(result.images[index], signal) : result.kind === "audio" ? result.blob : result.video.blob || await readRemoteMediaBlob(result.video.url!, signal);
        assertWorkspace(workspaceId, userId, signal);
        const stored = result.kind === "image" ? await uploadImage(blob, { workspaceId, signal }) : await uploadMediaFile(blob, result.kind, { workspaceId, signal });
        if (!stored.storageKey) throw new Error("生成结果尚未归档");
        receipt.outputs.push({ id: `${receipt.taskId}-${index}`, slotIndex: index, storageKey: stored.storageKey, mimeType: stored.mimeType, bytes: stored.bytes, width: stored.width, height: stored.height, ...("durationMs" in stored ? { durationMs: stored.durationMs } : {}) });
        await receipts.setItem(key, receipt);
    }
    assertWorkspace(workspaceId, userId, signal);
    const task = await finishCreationScript(workspaceId, receipt.taskId, receipt.claimToken, { outputs: receipt.outputs });
    await receipts.removeItem(key);
    return task;
}

export async function startCreationScript(workspaceId: string, request: CreateGenerationTask, sessionId: string, digest: string, config: AiConfig, onClaim: (task: GenerationTask) => void, signal?: AbortSignal) {
    const userId = currentUserId();
    assertWorkspace(workspaceId, userId, signal);
    if (!["image", "audio", "video"].includes(request.kind)) throw new Error("不支持此脚本生成类型");
    if (await digestScript(resolveModelScript(config, request.model)) !== digest) throw Object.assign(new Error("生成脚本已变化，请重新确认"), { code: SCRIPT_CONFIRMATION_CHANGED });
    assertWorkspace(workspaceId, userId, signal);
    const claimed = await claimCreationScript(workspaceId, request, sessionId, digest);
    assertWorkspace(workspaceId, userId, signal);
    onClaim(claimed.task);
    if (!claimed.claimToken) return claimed.task;
    const key = receiptKey(userId, workspaceId, request.requestId);
    const receipt: ScriptReceipt = { taskId: claimed.task.id, claimToken: claimed.claimToken, outputs: [] };
    await receipts.setItem(key, receipt);
    assertWorkspace(workspaceId, userId, signal);
    const images = request.references.filter((reference) => reference.kind === "image").map((reference) => ({ id: reference.storageKey, name: reference.name || "reference.png", type: reference.mimeType || "image/png", dataUrl: "", storageKey: reference.storageKey }));
    const options = { workspaceId, signal, beforeRun: () => assertWorkspace(workspaceId, userId, signal) };
    if (request.kind === "image") {
        const result = await requestScriptImage(config, request.prompt, images, options);
        receipt.result = { kind: "image", images: result.map((image) => image.dataUrl) };
    } else if (request.kind === "audio") {
        receipt.result = { kind: "audio", blob: await requestAudioGeneration(config, request.prompt, { signal }) };
    } else if (request.kind === "video") {
        const videos = request.references.filter((reference) => reference.kind === "video").map((reference) => ({ id: reference.storageKey, name: reference.name || "reference.mp4", type: reference.mimeType || "video/mp4", url: "", storageKey: reference.storageKey, durationMs: reference.durationMs }));
        const audios = request.references.filter((reference) => reference.kind === "audio").map((reference) => ({ id: reference.storageKey, name: reference.name || "reference.mp3", type: reference.mimeType || "audio/mpeg", url: "", storageKey: reference.storageKey, durationMs: reference.durationMs }));
        receipt.result = { kind: "video", video: await requestScriptVideo(config, request.prompt, images, { ...options, videos, audios }) };
    }
    await receipts.setItem(key, receipt);
    assertWorkspace(workspaceId, userId, signal);
    return finishSavedCreationScript(workspaceId, request.requestId, signal);
}
