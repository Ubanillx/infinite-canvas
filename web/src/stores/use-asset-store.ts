import { create } from "zustand";
import { persist, type PersistStorage, type StorageValue } from "zustand/middleware";

import { nanoid } from "nanoid";
import { useEffect, useMemo } from "react";
import { backgroundPresets } from "@/lib/assets/backgrounds";
import { localForageStorage } from "@/lib/localforage-storage";
import { workspaceStorageKey, getActiveWorkspace } from "@/lib/workspace";
import { loadWorkspaceData, saveWorkspaceData, type WorkspaceDataCommit } from "@/services/workspace-data";
import { cleanupUnusedImages, previewUrlFor, uploadImage } from "@/services/image-storage";
import { listSharedAssets } from "@/services/api/assets";
import type { CanvasMaterialData, CanvasPaletteData } from "@/types/canvas";

export const assetKinds = ["text", "image", "background", "material", "palette"] as const;
export type AssetKind = (typeof assetKinds)[number];
export type TextAsset = AssetBase<"text"> & { data: { content: string } };
export type ImageAsset = AssetBase<"image"> & { data: { dataUrl: string; storageKey?: string; width: number; height: number; bytes: number; mimeType: string } };
export type BackgroundAsset = AssetBase<"background"> & { data: ImageAsset["data"]; placement?: string };
export type MaterialAsset = AssetBase<"material"> & { data: ImageAsset["data"] & { material: CanvasMaterialData } };
export type PaletteAsset = AssetBase<"palette"> & { data: CanvasPaletteData };
export type Asset = TextAsset | ImageAsset | BackgroundAsset | MaterialAsset | PaletteAsset;
export type SharedAsset = Asset & { shared: true; ownerWorkspaceId: string; ownerWorkspaceName: string };
export type AssetDraft<T extends Asset = Asset> = T extends Asset ? Omit<T, "id" | "createdAt" | "updatedAt"> : never;
export type AssetMutationResult =
    | { ok: true; ids?: string[]; count?: number; commit?: WorkspaceDataCommit }
    | { ok: false; reason: "readonly" | "conflict" | "error"; message?: string };

type AssetBase<T extends AssetKind> = {
    id: string;
    kind: T;
    title: string;
    coverUrl: string;
    tags: string[];
    source?: string;
    note?: string;
    createdAt: string;
    updatedAt: string;
    metadata?: Record<string, unknown>;
    readonly builtIn?: true;
    shared?: boolean;
    readonly ownerWorkspaceId?: string;
    readonly ownerWorkspaceName?: string;
};

type AssetPatch = Partial<Omit<Asset, "id" | "createdAt">>;

type AssetStore = {
    hydrated: boolean;
    assets: Asset[];
    sharedAssets: SharedAsset[];
    loadSharedAssets: () => Promise<void>;
    addAsset: (asset: Omit<Asset, "id" | "createdAt" | "updatedAt">) => string;
    updateAsset: (id: string, patch: Partial<Omit<Asset, "id" | "createdAt">>) => void;
    removeAsset: (id: string) => void;
    replaceAssets: (assets: Asset[]) => void;
    addAssetsAndSave: (assets: AssetDraft[]) => Promise<AssetMutationResult>;
    updateAssetAndSave: (id: string, patch: AssetPatch | ((asset: Asset) => AssetPatch)) => Promise<AssetMutationResult>;
    removeAssetAndSave: (id: string) => Promise<AssetMutationResult>;
    cleanupImages: (extra?: unknown) => void;
};

// 卡片用缩略图渲染，自定义封面（远程地址或单独上传的封面）保持原样。
export function assetCoverUrl(asset: AssetDraft) {
    if (!isOwnAsset(asset)) return asset.coverUrl;
    if (asset.kind === "material" || asset.kind === "background") return previewUrlFor(asset.data.storageKey) || asset.data.dataUrl || asset.coverUrl;
    if (asset.kind === "image") return asset.coverUrl && asset.coverUrl !== asset.data.dataUrl ? asset.coverUrl : previewUrlFor(asset.data.storageKey) || asset.data.dataUrl;
    return asset.coverUrl;
}

export function isOwnAsset(asset: Pick<Asset, "ownerWorkspaceId" | "builtIn">, workspaceId = getActiveWorkspace()?.id) {
    return !asset.builtIn && (!asset.ownerWorkspaceId || asset.ownerWorkspaceId === workspaceId);
}

export function getVisibleAssets() {
    const { assets, sharedAssets } = useAssetStore.getState();
    return [...assets, ...sharedAssets, ...backgroundPresets];
}

export function useVisibleAssets() {
    const assets = useAssetStore((state) => state.assets);
    const sharedAssets = useAssetStore((state) => state.sharedAssets);
    const load = useAssetStore((state) => state.loadSharedAssets);
    useEffect(() => { void load().catch(console.error); }, [load]);
    return useMemo(() => [...assets, ...sharedAssets, ...backgroundPresets], [assets, sharedAssets]);
}

function ownAssets(assets: Asset[]) {
    return assets.filter((asset) => asset && assetKinds.includes(asset.kind) && isOwnAsset(asset)).map(({ ownerWorkspaceId: _id, ownerWorkspaceName: _name, ...asset }) => asset as Asset);
}

const ASSET_STORE_KEY = "infinite-canvas:asset_store";
type PersistedAssets = Pick<AssetStore, "assets">;

function persistAssets(name: string, value: StorageValue<PersistedAssets>, explicit = false) {
    const assets = ownAssets(value.state.assets).map((asset) => {
        if (asset.kind === "text" || asset.kind === "palette") return asset;
        if (!asset.data.storageKey) return asset;
        const coverUrl = asset.coverUrl.startsWith("blob:") || asset.coverUrl.startsWith("/api/media/blob/") ? "" : asset.coverUrl;
        return { ...asset, coverUrl: asset.kind === "image" ? coverUrl : "", data: { ...asset.data, dataUrl: "" } };
    });
    const write = saveWorkspaceData("assets", { ...value, state: { assets } }, explicit ? { retryable: false, reconcileLostResponse: true } : undefined);
    void write.then(() => localForageStorage.removeItem(name)).catch(() => undefined);
    return write;
}

/** 素材图不在应用启动时下载；列表直接使用服务端地址，由浏览器按可见性并发加载并缓存。 */
function storedMediaUrl(storageKey: string) {
    const workspace = getActiveWorkspace();
    return `/api/media/blob/${encodeURIComponent(storageKey)}${workspace ? `?workspaceId=${encodeURIComponent(workspace.id)}` : ""}`;
}

async function resolveStoredAssets(assets: Asset[], readOnly: boolean): Promise<Asset[]> {
    return Promise.all(
        ownAssets(assets).map(async (asset): Promise<Asset> => {
            if (asset.kind === "text" || asset.kind === "palette") return asset;
            if (asset.data.storageKey) {
                const dataUrl = storedMediaUrl(asset.data.storageKey);
                const coverUrl = !asset.coverUrl || asset.coverUrl.startsWith("blob:") || asset.coverUrl === asset.data.dataUrl ? dataUrl : asset.coverUrl;
                return withAssetImage(asset, { dataUrl }, coverUrl);
            }
            if (readOnly || !asset.data.dataUrl.startsWith("data:image/")) return asset;
            const image = await uploadImage(asset.data.dataUrl).catch(() => null);
            return image ? withAssetImage(asset, { dataUrl: image.url, storageKey: image.storageKey, bytes: image.bytes, mimeType: image.mimeType }, asset.coverUrl.startsWith("data:image/") ? image.url : asset.coverUrl) : asset;
        }),
    );
}

const assetStorage: PersistStorage<PersistedAssets> = {
    getItem: async (name) => {
        const readOnly = getActiveWorkspace()?.role === "viewer";
        const remote = await loadWorkspaceData<StorageValue<PersistedAssets>>("assets");
        const value = remote ? null : await localForageStorage.getItem(name);
        if (!remote && !value) return null;
        const parsed = remote || JSON.parse(value!) as StorageValue<PersistedAssets>;
        parsed.state.assets = ownAssets(parsed.state.assets);
        if (!remote && !readOnly) {
            await saveWorkspaceData("assets", parsed);
            await Promise.resolve(localForageStorage.removeItem(name)).catch(() => undefined);
        }
        parsed.state.assets = await resolveStoredAssets(parsed.state.assets, readOnly);
        return parsed;
    },
    setItem: (name, value) => {
        if (getActiveWorkspace()?.role === "viewer") return;
        persistAssets(name, value);
    },
    removeItem: (name) => localForageStorage.removeItem(name),
};

function withAssetImage<T extends ImageAsset | BackgroundAsset | MaterialAsset>(asset: T, patch: Partial<ImageAsset["data"]>, coverUrl: string): T {
    return { ...asset, coverUrl, data: { ...asset.data, ...patch } };
}

export const useAssetStore = create<AssetStore>()<[["zustand/persist", PersistedAssets]]>((setLocal, getState, api) => {
    let pending: Promise<unknown> = Promise.resolve();
    let sharedLoad: { workspaceId: string; promise: Promise<void> } | undefined;

    // Queue commands through recovery so a later submission cannot include a rejected draft.
    // Publish to local store only after server receipt so concurrent legacy writes never pick up unconfirmed items.
    async function commit(change: (assets: Asset[]) => Asset[] | undefined, receipt: Extract<AssetMutationResult, { ok: true }> = { ok: true }): Promise<AssetMutationResult> {
        const requestedWorkspace = getActiveWorkspace();
        if (requestedWorkspace?.role === "viewer") return { ok: false, reason: "readonly" };
        const write = pending.then(async (): Promise<AssetMutationResult> => {
            const workspace = getActiveWorkspace();
            const { name, version } = useAssetStore.persist.getOptions();
            if (workspace?.role === "viewer") return { ok: false, reason: "readonly" };
            if (!workspace || workspace.id !== requestedWorkspace?.id || name !== workspaceStorageKey(ASSET_STORE_KEY) || !useAssetStore.persist.hasHydrated()) return { ok: false, reason: "error" };
            const assets = change(getState().assets);
            if (!assets) return { ok: false, reason: "error" };
            try {
                const saved = await persistAssets(name, { state: { assets }, version }, true);
                if (workspace.id === getActiveWorkspace()?.id && useAssetStore.persist.getOptions().name === name) {
                    setLocal({ assets });
                }
                return { ...receipt, commit: saved };
            } catch (error) {
                const conflict = (error as { code?: string })?.code === "conflict";
                if (conflict && workspace.id === getActiveWorkspace()?.id && useAssetStore.persist.getOptions().name === name) {
                    const remote = await loadWorkspaceData<StorageValue<PersistedAssets>>("assets", { reportError: false }).catch(() => null);
                    if (remote?.state?.assets && workspace.id === getActiveWorkspace()?.id && useAssetStore.persist.getOptions().name === name) {
                        const resolved = await resolveStoredAssets(remote.state.assets, getActiveWorkspace()?.role === "viewer");
                        if (workspace.id === getActiveWorkspace()?.id && useAssetStore.persist.getOptions().name === name) setLocal({ assets: resolved });
                    }
                }
                return { ok: false, reason: conflict ? "conflict" : "error", message: error instanceof Error ? error.message : undefined };
            }
        });
        pending = write.catch(() => undefined);
        return write;
    }

    return persist<AssetStore, [], [], PersistedAssets>(
        (set, get) => ({
            hydrated: false,
            assets: [],
            sharedAssets: [],
            loadSharedAssets: () => {
                const workspaceId = getActiveWorkspace()?.id;
                if (!workspaceId) return Promise.resolve();
                if (sharedLoad?.workspaceId === workspaceId) return sharedLoad.promise;
                const promise = listSharedAssets().then((items) => {
                    if (getActiveWorkspace()?.id === workspaceId) setLocal({ sharedAssets: items.filter((asset) => !isOwnAsset(asset, workspaceId)) });
                }).finally(() => { if (sharedLoad?.promise === promise) sharedLoad = undefined; });
                sharedLoad = { workspaceId, promise };
                return promise;
            },
            addAsset: (asset) => {
                if (getActiveWorkspace()?.role === "viewer") return "";
                if (!assetKinds.includes(asset.kind) || !isOwnAsset(asset)) return "";
                const now = new Date().toISOString();
                const id = nanoid();
                void commit((assets) => [{ ...asset, id, createdAt: now, updatedAt: now } as Asset, ...assets], { ok: true, ids: [id], count: 1 });
                return id;
            },
            updateAsset: (id, patch) => {
                if (getActiveWorkspace()?.role === "viewer") return;
                void commit((assets) => assets.some((asset) => asset.id === id)
                    ? assets.map((asset) => (asset.id === id ? ({ ...asset, ...patch, updatedAt: new Date().toISOString() } as Asset) : asset))
                    : undefined);
            },
            removeAsset: (id) => {
                if (getActiveWorkspace()?.role === "viewer") return;
                const workspaceId = getActiveWorkspace()?.id;
                void commit((assets) => assets.some((asset) => asset.id === id) ? assets.filter((asset) => asset.id !== id) : undefined).then((result) => {
                    if (result.ok && getActiveWorkspace()?.id === workspaceId) get().cleanupImages();
                });
            },
            replaceAssets: (assets) => set({ assets: ownAssets(assets) }),
            addAssetsAndSave: async (drafts) => {
                if (getActiveWorkspace()?.role === "viewer") return { ok: false, reason: "readonly" };
                if (!drafts.length) return { ok: true, ids: [], count: 0 };
                if (drafts.some((asset) => !assetKinds.includes(asset.kind) || !isOwnAsset(asset))) return { ok: false, reason: "error" };
                const now = new Date().toISOString();
                const additions = drafts.map((asset) => ({ ...asset, id: nanoid(), createdAt: now, updatedAt: now }));
                return commit((assets) => [...additions, ...assets], { ok: true, ids: additions.map(({ id }) => id), count: additions.length });
            },
            updateAssetAndSave: (id, patch) => commit((assets) => assets.some((asset) => asset.id === id)
                ? assets.map((asset) => asset.id === id ? { ...asset, ...(typeof patch === "function" ? patch(asset) : patch), updatedAt: new Date().toISOString() } as Asset : asset)
                : undefined),
            removeAssetAndSave: async (id) => {
                const workspaceId = getActiveWorkspace()?.id;
                const result = await commit((assets) => assets.some((asset) => asset.id === id) ? assets.filter((asset) => asset.id !== id) : undefined);
                if (result.ok && getActiveWorkspace()?.id === workspaceId) get().cleanupImages();
                return result;
            },
            cleanupImages: (extra) => {
                const workspaceId = getActiveWorkspace()?.id;
                window.setTimeout(() => void (async () => {
                    const [{ useCanvasStore }, { useCanvasTemplateStore }] = await Promise.all([
                        import("@/stores/canvas/use-canvas-store"), import("@/stores/canvas/use-canvas-template-store"),
                    ]);
                    if (getActiveWorkspace()?.id !== workspaceId) return;
                    const used = { assets: get().assets, projects: useCanvasStore.getState().projects, templates: useCanvasTemplateStore.getState().templates, extra };
                    await cleanupUnusedImages(used);
                })().catch(console.error), 0);
            },
        }),
        {
            name: workspaceStorageKey(ASSET_STORE_KEY),
            storage: assetStorage,
            partialize: (state) => ({ assets: state.assets }),
            merge: (persisted, current) => ({ ...current, assets: (persisted as PersistedAssets | undefined)?.assets ?? [], sharedAssets: [], hydrated: true }),
            onRehydrateStorage: () => (_state, error) => { if (error) setLocal({ hydrated: true }); },
        },
    )(setLocal, getState, api);
});
