import { getActiveWorkspace } from "@/lib/workspace";
import type { SharedAsset } from "@/stores/use-asset-store";

async function request<T>(path: string, init?: RequestInit): Promise<T> {
    const workspace = getActiveWorkspace();
    if (!workspace) throw new Error("请先选择工作区");
    if (init?.method === "POST" && workspace.role === "viewer") throw new Error("当前工作区为只读，不能复制素材");
    const response = await fetch(`/api/assets/shared${path}`, {
        ...init, cache: "no-store",
        headers: { "x-infinite-canvas-workspace": workspace.id, ...(init?.body ? { "Content-Type": "application/json" } : {}) },
    });
    const result = await response.json() as T & { error?: string };
    if (!response.ok) throw new Error(result.error || `素材请求失败（${response.status}）`);
    if (getActiveWorkspace()?.id !== workspace.id) throw new Error("工作区已切换，请重新操作");
    return result;
}

export async function listSharedAssets() {
    return (await request<{ items: SharedAsset[] }>("")).items;
}

export function copySharedAssetMedia(sourceWorkspaceId: string, storageKey: string) {
    return request<{ storageKey: string; url: string }>("/media/copy", {
        method: "POST", body: JSON.stringify({ sourceWorkspaceId, storageKey }),
    });
}
