import localforage from "localforage";

import { nanoid } from "nanoid";
import i18n from "@/i18n";
import { readFileAsDataUrl } from "@/lib/image-utils";
import { workspaceStoreName } from "@/lib/workspace";
import { createImageThumbnail } from "@/lib/image-thumbnail";
import { loadMediaBlob, mediaCacheKey, readWorkspaceMediaBlob, removeMediaBlob, saveMediaBlob } from "@/services/workspace-media";
import { remoteMediaUrl } from "@/services/api/remote-media";

export type UploadedImage = {
    url: string;
    storageKey?: string;
    width: number;
    height: number;
    bytes: number;
    mimeType: string;
};

const store = localforage.createInstance({ name: "infinite-canvas", storeName: workspaceStoreName("image_files") });
const previewStore = () => localforage.createInstance({ name: "infinite-canvas", storeName: workspaceStoreName("image_previews") });
const imageLogStore = localforage.createInstance({ name: "infinite-canvas", storeName: workspaceStoreName("image_generation_logs") });
const videoLogStore = localforage.createInstance({ name: "infinite-canvas", storeName: workspaceStoreName("video_generation_logs") });
const objectUrls = new Map<string, string>();
const imageLoads = new Map<string, Promise<string | undefined>>();
const previewUrls = new Map<string, string>();
const previewListeners = new Set<() => void>();
const previewListenersByKey = new Map<string, Set<() => void>>();
let previewRevision = 0;
let previewQueue: Promise<unknown> = Promise.resolve();
const queuedPreviewKeys = new Set<string>();
const IMAGE_PREVIEW_VERSION = 1;
const IMAGE_DOWNLOAD_TIMEOUT_MS = 10 * 60_000;
const IMAGE_DECODE_TIMEOUT_MS = 10_000;
const IMAGE_RESPONSE_ERROR = "ImageResponseError";
const IMAGE_TIMEOUT_ERROR = "ImageTimeoutError";

type StoredImagePreview = { version: number; blob?: Blob };

type ImageReadOptions = { signal?: AbortSignal };

type ImageUploadOptions = ImageReadOptions & { workspaceId?: string };

export async function uploadImage(input: string | Blob, options?: ImageUploadOptions): Promise<UploadedImage> {
    if (typeof input !== "string") return storeImage(input, options);
    return storeImage(await fetchImageBlob(input, options), options);
}

async function storeImage(blob: Blob, options?: ImageUploadOptions): Promise<UploadedImage> {
    if (!blob.type.startsWith("image/")) {
        const { fileTypeFromBlob } = await import("file-type");
        const type = await fileTypeFromBlob(blob, { signal: options?.signal });
        if (!type?.mime.startsWith("image/")) throw new Error(i18n.t("common.imageReadFailed"));
        blob = blob.slice(0, blob.size, type.mime);
    }
    const storageKey = `image:${nanoid()}`;
    const cacheKey = mediaCacheKey(storageKey);
    const previewStorage = previewStore();
    const url = URL.createObjectURL(blob);
    try {
        const meta = await loadImageMeta(url, options);
        if (!meta) throw new Error(i18n.t("common.imageReadFailed"));
        throwIfAborted(options?.signal);
        if (mediaCacheKey(storageKey) !== cacheKey) throw new Error("工作区已切换");
        await saveMediaBlob(storageKey, blob, options?.workspaceId ? { workspaceId: options.workspaceId, signal: options.signal } : undefined);
        throwIfAborted(options?.signal);
        if (mediaCacheKey(storageKey) !== cacheKey) throw new Error("工作区已切换");
        objectUrls.set(cacheKey, url);
        await storeImagePreview(storageKey, blob, cacheKey, previewStorage);
        if (mediaCacheKey(storageKey) !== cacheKey) throw new Error("工作区已切换");
        return { url, storageKey, width: meta.width, height: meta.height, bytes: blob.size, mimeType: blob.type.startsWith("image/") ? blob.type : "" };
    } catch (error) {
        URL.revokeObjectURL(url);
        if (mediaCacheKey(storageKey) === cacheKey) await removeMediaBlob(storageKey).catch(() => undefined);
        throw error;
    }
}

async function fetchImageBlob(url: string, options?: ImageReadOptions) {
    const controller = new AbortController();
    let timedOut = false;
    const abort = () => controller.abort();
    if (options?.signal?.aborted) abort();
    else options?.signal?.addEventListener("abort", abort, { once: true });
    const timer = window.setTimeout(() => {
        timedOut = true;
        controller.abort();
    }, IMAGE_DOWNLOAD_TIMEOUT_MS);
    try {
        const response = await fetch(remoteMediaUrl(url), { signal: controller.signal });
        if (!response.ok) throw namedError(IMAGE_RESPONSE_ERROR, i18n.t("common.imageDownloadFailed", { status: response.status }));
        return await response.blob();
    } catch (error) {
        if (timedOut) throw namedError(IMAGE_TIMEOUT_ERROR, i18n.t("common.imageDownloadTimeout"));
        if (options?.signal?.aborted) throw abortReason(options.signal);
        throw error;
    } finally {
        window.clearTimeout(timer);
        options?.signal?.removeEventListener("abort", abort);
    }
}

function loadImageMeta(url: string, options?: ImageReadOptions, timeoutMs = IMAGE_DECODE_TIMEOUT_MS) {
    return new Promise<{ width: number; height: number } | null>((resolve, reject) => {
        if (options?.signal?.aborted) return reject(abortReason(options.signal));
        const image = new Image();
        let settled = false;
        const finish = (value: { width: number; height: number } | null) => {
            if (settled) return;
            settled = true;
            window.clearTimeout(timer);
            options?.signal?.removeEventListener("abort", abort);
            image.onload = null;
            image.onerror = null;
            resolve(value);
        };
        const abort = () => {
            if (settled) return;
            settled = true;
            window.clearTimeout(timer);
            image.onload = null;
            image.onerror = null;
            reject(abortReason(options!.signal!));
        };
        const timer = window.setTimeout(() => finish(null), timeoutMs);
        options?.signal?.addEventListener("abort", abort, { once: true });
        image.onload = () => finish(image.naturalWidth && image.naturalHeight ? { width: image.naturalWidth, height: image.naturalHeight } : null);
        image.onerror = () => finish(null);
        image.src = url;
    });
}

function namedError(name: string, message: string) {
    const error = new Error(message);
    error.name = name;
    return error;
}

function abortReason(signal: AbortSignal) {
    return signal.reason instanceof Error ? signal.reason : new DOMException("Aborted", "AbortError");
}

function throwIfAborted(signal?: AbortSignal) {
    if (signal?.aborted) throw abortReason(signal);
}

export async function resolveImageUrl(storageKey?: string, fallback = "") {
    if (!storageKey) return fallback;
    const key = mediaCacheKey(storageKey);
    const cached = objectUrls.get(key);
    if (cached) return cached;
    let pending = imageLoads.get(key);
    if (!pending) {
        pending = loadMediaBlob(storageKey).then((blob) => {
            if (!blob) return undefined;
            const url = URL.createObjectURL(blob);
            objectUrls.set(key, url);
            return url;
        }).finally(() => imageLoads.delete(key));
        imageLoads.set(key, pending);
    }
    return (await pending) || fallback;
}

export async function getImageBlob(storageKey: string) {
    return loadMediaBlob(storageKey);
}

// 缩略图按图片的 storageKey 另存一份 WebP，只放在本地 IndexedDB 里，不写进节点数据，也不参与导出和 WebDAV 同步。
export function previewUrlFor(storageKey?: string) {
    return storageKey ? previewUrls.get(mediaCacheKey(storageKey)) : undefined;
}

// 缩略图在后台补，生成完成后再让用到它的界面重渲染一次。
export function subscribeImagePreviews(listener: () => void, storageKey?: string) {
    if (storageKey) {
        const cacheKey = mediaCacheKey(storageKey);
        let listeners = previewListenersByKey.get(cacheKey);
        if (!listeners) previewListenersByKey.set(cacheKey, listeners = new Set());
        const subscribers = listeners;
        subscribers.add(listener);
        return () => {
            subscribers.delete(listener);
            if (!subscribers.size && previewListenersByKey.get(cacheKey) === subscribers) previewListenersByKey.delete(cacheKey);
        };
    }
    previewListeners.add(listener);
    return () => {
        previewListeners.delete(listener);
    };
}

export function getImagePreviewRevision() {
    return previewRevision;
}

function notifyImagePreviews(cacheKey: string) {
    previewRevision += 1;
    previewListeners.forEach((listener) => listener());
    previewListenersByKey.get(cacheKey)?.forEach((listener) => listener());
}

export async function ensureImagePreview(storageKey?: string, options?: { cachedOnly?: boolean }) {
    if (!storageKey) return undefined;
    const cacheKey = mediaCacheKey(storageKey);
    const cached = previewUrls.get(cacheKey);
    if (cached) return cached;
    const stored = await previewStore().getItem<StoredImagePreview>(storageKey).catch(() => null);
    if (mediaCacheKey(storageKey) !== cacheKey) return undefined;
    const loaded = previewUrls.get(cacheKey);
    if (loaded) return loaded;
    if (stored?.version === IMAGE_PREVIEW_VERSION) return stored.blob ? cacheImagePreview(cacheKey, stored.blob) : undefined;
    if (!options?.cachedOnly) queueImagePreview(storageKey, cacheKey, previewStore());
    return undefined;
}

// 缩略图生成排成一队，避免一次打开大量图片时同时解码。
function queueImagePreview(storageKey: string, cacheKey: string, store: ReturnType<typeof previewStore>) {
    if (queuedPreviewKeys.has(cacheKey)) return;
    queuedPreviewKeys.add(cacheKey);
    previewQueue = previewQueue
        .then(async () => {
            if (mediaCacheKey(storageKey) !== cacheKey || previewUrls.has(cacheKey)) return;
            const url = await resolveImageUrl(storageKey);
            if (!url || mediaCacheKey(storageKey) !== cacheKey) return;
            const original = await fetch(url).then((response) => response.blob());
            if (mediaCacheKey(storageKey) !== cacheKey) return;
            await storeImagePreview(storageKey, original, cacheKey, store);
        })
        .catch(() => undefined)
        .finally(() => queuedPreviewKeys.delete(cacheKey));
}

async function storeImagePreview(storageKey: string, original: Blob, cacheKey = mediaCacheKey(storageKey), store = previewStore()) {
    const preview = await createImageThumbnail(original).catch(() => undefined);
    if (mediaCacheKey(storageKey) !== cacheKey) return undefined;
    await store.setItem<StoredImagePreview>(storageKey, { version: IMAGE_PREVIEW_VERSION, blob: preview }).catch(() => undefined);
    return preview && mediaCacheKey(storageKey) === cacheKey ? cacheImagePreview(cacheKey, preview) : undefined;
}

function cacheImagePreview(cacheKey: string, preview: Blob) {
    const url = URL.createObjectURL(preview);
    previewUrls.set(cacheKey, url);
    notifyImagePreviews(cacheKey);
    return url;
}

async function deleteImagePreview(storageKey: string) {
    const cacheKey = mediaCacheKey(storageKey);
    const url = previewUrls.get(cacheKey);
    if (url) URL.revokeObjectURL(url);
    previewUrls.delete(cacheKey);
    if (url) notifyImagePreviews(cacheKey);
    await previewStore().removeItem(storageKey).catch(() => undefined);
}

export async function setImageBlob(storageKey: string, blob: Blob) {
    const cacheKey = mediaCacheKey(storageKey);
    const store = previewStore();
    await saveMediaBlob(storageKey, blob);
    if (mediaCacheKey(storageKey) !== cacheKey) throw new Error("工作区已切换");
    await deleteImagePreview(storageKey);
    if (mediaCacheKey(storageKey) !== cacheKey) throw new Error("工作区已切换");
    await storeImagePreview(storageKey, blob, cacheKey, store);
    if (mediaCacheKey(storageKey) !== cacheKey) throw new Error("工作区已切换");
    const url = URL.createObjectURL(blob);
    objectUrls.set(cacheKey, url);
    return url;
}

export async function imageToDataUrl(image: { url?: string; dataUrl?: string; storageKey?: string }, options?: ImageReadOptions & { workspaceId?: string }) {
    const inline = image.dataUrl !== image.storageKey ? image.dataUrl : undefined;
    const fallback = image.url !== image.storageKey ? image.url : undefined;
    if (!inline && image.storageKey && options?.workspaceId) return readFileAsDataUrl(await readWorkspaceMediaBlob(options.workspaceId, image.storageKey, options.signal));
    const url = inline || (await resolveImageUrl(image.storageKey, fallback || ""));
    if (!url || url.startsWith("data:")) return url;
    return readFileAsDataUrl(await fetchImageBlob(url, options));
}

export async function deleteStoredImages(keys: Iterable<string>) {
    await Promise.all(
        Array.from(new Set(keys)).map(async (key) => {
            const cacheKey = mediaCacheKey(key);
            const url = objectUrls.get(cacheKey);
            if (url) URL.revokeObjectURL(url);
            objectUrls.delete(cacheKey);
            await deleteImagePreview(key);
            await removeMediaBlob(key);
        }),
    );
}

export async function cleanupUnusedImages(usedData: unknown) {
    const usedKeys = collectImageStorageKeys(usedData);
    await Promise.all([
        imageLogStore.iterate((value) => {
            collectImageStorageKeys(value, usedKeys);
        }),
        videoLogStore.iterate((value) => {
            collectImageStorageKeys(value, usedKeys);
        }),
    ]);
    const unused: string[] = [];
    await store.iterate((_value, key) => {
        if (!usedKeys.has(key)) unused.push(key);
    });
    const orphanPreviews: string[] = [];
    await previewStore().iterate((_value, key) => {
        if (!usedKeys.has(key)) orphanPreviews.push(key);
    });
    // Cached files can be discarded here; server files may still belong to another client.
    await Promise.all([...unused.map((key) => store.removeItem(key)), ...orphanPreviews.map(deleteImagePreview)]);
}

export function collectImageStorageKeys(value: unknown, keys = new Set<string>()) {
    if (!value || typeof value !== "object") return keys;
    if ("storageKey" in value && typeof value.storageKey === "string" && value.storageKey.startsWith("image:")) keys.add(value.storageKey);
    Object.values(value).forEach((item) => (Array.isArray(item) ? item.forEach((child) => collectImageStorageKeys(child, keys)) : collectImageStorageKeys(item, keys)));
    return keys;
}
