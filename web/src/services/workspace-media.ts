import localforage from "localforage";

import i18n from "@/i18n";
import { getActiveWorkspace, workspaceHeaders, workspaceStoreName } from "@/lib/workspace";

function url(key: string) {
    const base = `/api/media/blob/${encodeURIComponent(key)}`;
    const workspace = getActiveWorkspace();
    return workspace ? `${base}?workspaceId=${encodeURIComponent(workspace.id)}` : base;
}

function localCache(key: string) {
    return localforage.createInstance({ name: "infinite-canvas", storeName: workspaceStoreName(key.startsWith("image:") ? "image_files" : "media_files") });
}

export function mediaCacheKey(key: string) { return `${getActiveWorkspace()?.id || "unselected"}:${key}`; }

export function resolvedMediaUrl(value?: string, storageKey?: string) {
    return value && value !== storageKey && !/^(?:image|video|audio|video-reference|audio-reference|file):[A-Za-z0-9_-]+$/.test(value) ? value : undefined;
}

export async function saveMediaBlob(key: string, blob: Blob, options?: { workspaceId: string; signal?: AbortSignal }) {
    if (options && getActiveWorkspace()?.id !== options.workspaceId) throw new Error("工作区已切换");
    const headers = options ? { "x-infinite-canvas-workspace": options.workspaceId } : workspaceHeaders();
    const response = await fetch(url(key), { method: "PUT", headers: { ...headers, "content-type": blob.type || "application/octet-stream" }, body: blob, signal: options?.signal });
    if (response.status === 413) throw new Error(i18n.t("common.mediaTooLarge"));
    if (!response.ok) throw new Error(i18n.t("common.mediaSaveFailedStatus", { status: response.status }));
}

/** Read a committed object in an explicitly selected workspace without local migration. */
export async function readWorkspaceMediaBlob(workspaceId: string, key: string, signal?: AbortSignal) {
    if (getActiveWorkspace()?.id !== workspaceId) throw new Error("工作区已切换");
    const response = await fetch(url(key), { headers: { "x-infinite-canvas-workspace": workspaceId }, signal });
    if (!response.ok) throw new Error(`当前工作区媒体读取失败（${response.status}）`);
    const blob = await response.blob();
    if (getActiveWorkspace()?.id !== workspaceId) throw new Error("工作区已切换");
    return blob;
}

export async function loadMediaBlob(key: string): Promise<Blob | null> {
    const cacheKey = mediaCacheKey(key);
    const cache = localCache(key);
    const response = await fetch(url(key), { headers: workspaceHeaders() });
    if (response.ok) return response.blob();
    if (response.status !== 404) throw new Error(`媒体读取失败（${response.status}）`);
    if (mediaCacheKey(key) !== cacheKey) throw new Error("工作区已切换");
    const existing = await cache.getItem<Blob>(key);
    if (!existing) return null;
    if (mediaCacheKey(key) !== cacheKey) throw new Error("工作区已切换");
    await saveMediaBlob(key, existing);
    if (mediaCacheKey(key) !== cacheKey) throw new Error("工作区已切换");
    await cache.removeItem(key).catch(() => undefined);
    return existing;
}

export async function removeMediaBlob(key: string) {
    // A blob can still be referenced by another canvas, asset, or history entry.
    await localCache(key).removeItem(key).catch(() => undefined);
}

export async function migrateWorkspaceMedia() {
    const workspace = getActiveWorkspace();
    if (!workspace) return;
    const marker = `infinite-canvas:server-media-migrated:${workspace.id}`;
    if (window.localStorage.getItem(marker)) return;
    for (const name of ["image_files", "media_files"]) {
        const cache = localforage.createInstance({ name: "infinite-canvas", storeName: workspaceStoreName(name) });
        const keys = await cache.keys();
        for (const key of keys) {
            const response = await fetch(url(key), { method: "HEAD", headers: workspaceHeaders() });
            if (response.status !== 404 && !response.ok) throw new Error(`媒体迁移检查失败（${response.status}）`);
            if (!response.ok) {
                const blob = await cache.getItem<Blob>(key);
                if (blob) await saveMediaBlob(key, blob);
            }
            await cache.removeItem(key);
        }
    }
    window.localStorage.setItem(marker, "1");
}
