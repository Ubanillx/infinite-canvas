import { afterEach, beforeEach, expect, test } from "bun:test";

import enUS from "../src/i18n/locales/en-US";
import zhCN from "../src/i18n/locales/zh-CN";
import type { Asset, AssetDraft, MaterialAsset, PaletteAsset, SharedAsset } from "../src/stores/use-asset-store";
import { workspaceStorageKey } from "../src/lib/workspace";
import { createZip } from "../src/lib/zip";
import { backgroundPresets, formatBackgroundPromptBlock, syncBackgroundPrompt } from "../src/lib/assets/backgrounds";

const originalStorage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
if (!originalStorage) Object.defineProperty(globalThis, "localStorage", { configurable: true, value: { getItem: () => null } });
const { assetMatchesTags, assetSearchText, assetSummary, copyAssetToWorkspace, formatPaletteCopyText, prepareAssetInsertPayload } = await import("../src/lib/assets/asset-helpers");
const { assetCoverUrl, assetKinds, getVisibleAssets, useAssetStore } = await import("../src/stores/use-asset-store");
const { getWorkspaceDataError, waitForWorkspaceDataSave } = await import("../src/services/workspace-data");
const { readAssetPackage } = await import("../src/pages/assets/asset-transfer");
if (!originalStorage) Reflect.deleteProperty(globalThis, "localStorage");

const timestamps = { createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z" };
const text = (title: string): AssetDraft => ({ kind: "text", title, tags: [], coverUrl: "", data: { content: "Text body" } });
const material: MaterialAsset = {
    ...timestamps, id: "mat", kind: "material", title: "Sample", tags: ["Spring"], source: "Supplier", note: "Studio reference", coverUrl: "",
    data: { dataUrl: "", width: 800, height: 600, bytes: 1024, mimeType: "image/webp", material: {
        category: "fabric", finish: "matte", scale: "fine", code: "LN-05", dyeable: true, promptHint: "亚麻织纹 / linen weave",
        tintColor: { hex: "#8FA39A", code: "CMF-067", name: "Soft Sage", nameZh: "柔和鼠尾草" },
    } },
};
const palette: PaletteAsset = {
    ...timestamps, id: "pal", kind: "palette", title: "Dining palette", coverUrl: "", tags: [], note: "Daylight sample",
    data: { note: "Match the swatches", swatches: [
        { id: "a", code: "CMF-067", hex: "#8FA39A", name: "Soft Sage", nameZh: "柔和鼠尾草", role: "椅面", ratio: 2 },
        { id: "b", hex: "#554433", name: "Oak", role: "Frame", ratio: 1 },
    ] },
};

test("asset search indexes metadata, material specs, color codes and bilingual names", () => {
    const materialIndex = assetSearchText(material);
    for (const term of ["supplier", "spring", "studio reference", "fabric", "布艺", "matte", "哑光", "fine", "细纹", "ln-05", "亚麻", "linen weave", "cmf-067", "#8fa39a", "soft sage", "柔和鼠尾草", "image/webp"]) {
        expect(materialIndex).toContain(term);
    }
    for (const term of ["cmf-067", "#8fa39a", "soft sage", "柔和鼠尾草", "椅面", "match the swatches", "daylight sample"]) {
        expect(assetSearchText(palette)).toContain(term);
    }
    expect(assetSearchText({ ...text("Prompt"), ...timestamps, id: "text" })).toContain("text body");
    expect(assetSummary(material)).toContain("800×600");
});

test.each([
    { tags: [], ids: ["both", "mat", "pal"] },
    { tags: ["Spring"], ids: ["both", "mat"] },
    { tags: ["Spring", "outdoor"], ids: ["both"] },
    { tags: ["Spring", "Spring", "outdoor"], ids: ["both"] },
    { tags: ["outdoor", "missing"], ids: [] },
])("asset filtering intersects $tags", ({ tags, ids }) => {
    const assets = [{ ...material, id: "both", tags: ["outdoor", "Spring", "fabric"] }, material, palette];
    expect(assets.filter((asset) => assetMatchesTags(asset, tags)).map(({ id }) => id)).toEqual(ids);
});

test("palette copy includes localized names, normalized weights and notes", () => {
    expect(formatPaletteCopyText(palette)).toBe("Dining palette\n\nC1 · CMF-067 · 柔和鼠尾草 · 椅面 · #8FA39A · 66.7%\nC2 · Oak · Frame · #554433 · 33.3%\n\nMatch the swatches\n\nDaylight sample");
    expect(formatPaletteCopyText(palette, "en-US")).toContain("CMF-067 · Soft Sage");
});

test("asset locale keys are in parity", () => {
    expect(Object.keys(enUS.assets).sort()).toEqual(Object.keys(zhCN.assets).sort());
    expect(Object.keys(enUS.assets.fields).sort()).toEqual(Object.keys(zhCN.assets.fields).sort());
    expect(Object.keys(enUS.assets.kinds).sort()).toEqual(Object.keys(zhCN.assets.kinds).sort());
    expect(Object.keys(enUS.assets.scopes).sort()).toEqual(Object.keys(zhCN.assets.scopes).sort());
    expect(zhCN.assets.kinds).not.toHaveProperty("video");
    expect(enUS.assets.kinds).not.toHaveProperty("video");
    expect(zhCN.canvas.nodeTypes.video).toBe("视频");
    expect(enUS.canvas.nodeTypes.video).toBe("Video");
});

let originalWindow: PropertyDescriptor | undefined;
let originalFetch: typeof fetch;
let sequence = 0;
let role: "editor" | "viewer";
let revision: number;
let remote: Asset[];
let requests: string[];
let load: () => Response;
let save: (submitted: Asset[]) => Response | Promise<Response>;
let shared: SharedAsset[];
let copy: () => Response | Promise<Response>;
let workspaceId: string;

const sharedMaterial = (): SharedAsset => ({ ...material, shared: true, ownerWorkspaceId: "source", ownerWorkspaceName: "Source", coverUrl: "/api/assets/shared/media/source/image%3Atexture", data: { ...material.data, dataUrl: "/api/assets/shared/media/source/image%3Atexture", storageKey: "image:texture", material: { ...material.data.material, sourceAssetId: "foreign" } } });

beforeEach(async () => {
    originalWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
    originalFetch = globalThis.fetch;
    const id = `assets-management-${++sequence}`;
    workspaceId = id;
    role = "editor";
    revision = 0;
    remote = [];
    requests = [];
    shared = [];
    copy = () => Response.json({ storageKey: "image:copied", url: `/api/media/blob/image%3Acopied?workspaceId=${id}` });
    load = () => Response.json({ payload: { version: 0, state: { assets: remote } }, revision });
    save = (submitted) => { remote = submitted; return Response.json({ revision: ++revision }); };
    Object.defineProperty(globalThis, "window", { configurable: true, value: {
        localStorage: {
            getItem: (key: string) => key === "infinite-canvas:active-workspace" ? JSON.stringify({ id: workspaceId, name: "Test", role }) : null,
            removeItem: () => undefined,
        },
        dispatchEvent: () => true,
        setTimeout: () => undefined,
    } });
    globalThis.fetch = async (_url, init) => {
        const method = init?.method || "GET";
        if (String(_url) === "/api/assets/shared") { requests.push("SHARED"); return Response.json({ items: shared }); }
        if (String(_url) === "/api/assets/shared/media/copy") {
            requests.push("COPY");
            expect(JSON.parse(String(init?.body))).toEqual({ sourceWorkspaceId: "source", storageKey: "image:texture" });
            expect(new Headers(init?.headers).get("x-infinite-canvas-workspace")).toBe(id);
            return copy();
        }
        requests.push(method);
        if (method === "GET") return load();
        const body = JSON.parse(String(init?.body));
        expect(body.revision).toBe(revision);
        expect(new Headers(init?.headers).get("x-infinite-canvas-workspace")).toBe(id);
        return save(body.payload.state.assets);
    };
    useAssetStore.persist.setOptions({ name: workspaceStorageKey("infinite-canvas:asset_store") });
    await useAssetStore.persist.rehydrate();
    requests.length = 0;
});

afterEach(() => {
    globalThis.fetch = originalFetch;
    if (originalWindow) Object.defineProperty(globalThis, "window", originalWindow);
    else Reflect.deleteProperty(globalThis, "window");
});

test("batch add publishes one store update and waits for one server write", async () => {
    let finish!: () => void;
    const started = Promise.withResolvers<void>();
    save = (submitted) => new Promise((resolve) => {
        finish = () => { remote = submitted; resolve(Response.json({ revision: ++revision })); };
        started.resolve();
    });
    let updates = 0;
    const unsubscribe = useAssetStore.subscribe(() => { updates += 1; });
    try {
        let settled = false;
        const pending = useAssetStore.getState().addAssetsAndSave([text("One"), text("Two")]).then((result) => { settled = true; return result; });
        await started.promise;
        const calls = [...requests];
        const wasSettled = settled;
        finish();
        const result = await pending;
        expect(calls).toEqual(["PUT"]);
        expect(wasSettled).toBe(false);
        expect(result).toMatchObject({ ok: true, ids: remote.map(({ id }) => id), count: 2, commit: { domain: "assets", revision: 1 } });
        expect(remote.map(({ title }) => title)).toEqual(["One", "Two"]);
        expect(updates).toBe(1);
    } finally { unsubscribe(); }
});

test("a conflict reloads the authoritative list without writing back the rejected batch", async () => {
    save = () => {
        remote = [{ ...text("Server copy"), ...timestamps, id: "server" }];
        return Response.json({ error: "conflict", payload: { state: { assets: remote } }, revision: ++revision }, { status: 409 });
    };
    const result = await useAssetStore.getState().addAssetsAndSave([text("Rejected"), text("Also rejected")]);
    expect(result).toMatchObject({ ok: false, reason: "conflict" });
    expect(requests).toEqual(["PUT", "GET"]);
    expect(useAssetStore.getState().assets).toEqual(remote);
});

test("a queued command excludes a failed draft and keeps its own receipt", async () => {
    const persist = save;
    save = () => { save = persist; return Response.json({ error: "Write failed" }, { status: 500 }); };
    const { addAssetsAndSave } = useAssetStore.getState();
    const rejected = addAssetsAndSave([text("Rejected")]);
    const accepted = addAssetsAndSave([text("Accepted")]);
    expect(await rejected).toEqual({ ok: false, reason: "error", message: "Write failed" });
    expect(await accepted).toMatchObject({ ok: true, count: 1 });
    expect(requests).toEqual(["PUT", "PUT"]);
    expect(remote.map(({ title }) => title)).toEqual(["Accepted"]);
});

test("a disconnected save preserves confirmed local state without triggering read errors", async () => {
    const { addAssetsAndSave } = useAssetStore.getState();
    await addAssetsAndSave([text("Previously saved")]);
    requests.length = 0;
    save = () => { throw new TypeError("Offline"); };
    load = () => { throw new TypeError("Offline"); };
    expect(await addAssetsAndSave([text("Rejected")])).toEqual({ ok: false, reason: "error", message: "Offline" });
    expect(useAssetStore.getState().assets).toEqual(remote);
    expect(requests).toEqual(["PUT", "GET"]);
    expect(getWorkspaceDataError()).toBeNull();
});

test("concurrent legacy addAsset never writes a rejected addAssetsAndSave draft", async () => {
    let failExplicit!: () => void;
    const explicitStarted = Promise.withResolvers<void>();
    const persist = save;
    save = (submitted) => new Promise((resolve) => {
        save = persist;
        failExplicit = () => resolve(Response.json({ error: "Write failed" }, { status: 500 }));
        explicitStarted.resolve();
        void submitted;
    });
    const workspaceId = JSON.parse(window.localStorage.getItem("infinite-canvas:active-workspace")!).id as string;
    const explicitPending = useAssetStore.getState().addAssetsAndSave([text("Failed Draft")]);
    await explicitStarted.promise;
    useAssetStore.getState().addAsset(text("Legacy Success"));
    failExplicit();
    expect(await explicitPending).toEqual({ ok: false, reason: "error", message: "Write failed" });
    await useAssetStore.getState().addAssetsAndSave([]);
    await waitForWorkspaceDataSave("assets", workspaceId).catch(() => undefined);
    expect(remote.map(({ title }) => title)).toEqual(["Legacy Success"]);
    expect(useAssetStore.getState().assets.map(({ title }) => title)).toEqual(["Legacy Success"]);
});

test("concurrent addAssetsAndSave (200) and legacy addAsset preserve both items in server and store", async () => {
    let finishFirst!: () => void;
    const firstStarted = Promise.withResolvers<void>();
    const persist = save;
    save = (submitted) => new Promise((resolve) => {
        save = persist;
        finishFirst = () => { remote = submitted; resolve(Response.json({ revision: ++revision })); };
        firstStarted.resolve();
    });
    const firstPending = useAssetStore.getState().addAssetsAndSave([text("First Confirmed")]);
    await firstStarted.promise;
    useAssetStore.getState().addAsset(text("Second Legacy"));
    finishFirst();
    expect(await firstPending).toMatchObject({ ok: true, count: 1 });
    // Wait for queued legacy write to settle through the shared commit queue.
    await useAssetStore.getState().addAssetsAndSave([]);
    const drain = await useAssetStore.getState().updateAssetAndSave("missing", { title: "noop" });
    expect(drain.ok).toBe(false);
    expect(remote.map(({ title }) => title)).toEqual(["Second Legacy", "First Confirmed"]);
    expect(useAssetStore.getState().assets.map(({ title }) => title)).toEqual(["Second Legacy", "First Confirmed"]);
});

test("offline reload after 409 conflict keeps conflict mode instead of overwriting with read error", async () => {
    save = () => Response.json({ error: "conflict", payload: { state: { assets: remote } }, revision: ++revision }, { status: 409 });
    load = () => { throw new TypeError("Offline after conflict"); };
    const result = await useAssetStore.getState().addAssetsAndSave([text("Draft")]);
    expect(result).toMatchObject({ ok: false, reason: "conflict" });
    expect(getWorkspaceDataError()?.mode).toBe("conflict");
});

test("own sharing toggles and deletes preserve their own server receipts", async () => {
    const { addAssetsAndSave, updateAssetAndSave, removeAssetAndSave } = useAssetStore.getState();
    const result = await addAssetsAndSave([text("Own")]);
    if (!result.ok) throw new Error("Expected a successful insert");
    const id = result.ids![0];
    expect(await updateAssetAndSave(id, { shared: true, title: "Edited" })).toMatchObject({ ok: true, commit: { domain: "assets", revision: 2 } });
    expect(remote[0]).toMatchObject({ title: "Edited", kind: "text", shared: true });
    expect(await removeAssetAndSave(id)).toMatchObject({ ok: true, commit: { domain: "assets", revision: 3 } });
    expect(remote).toEqual([]);
    expect(requests).toEqual(["PUT", "PUT", "PUT"]);
});

test("concurrent Agent material edits merge into the latest committed asset with separate revisions", async () => {
    const { runResourceTool } = await import("../src/lib/agent/agent-resource-tools");
    const { addAssetsAndSave } = useAssetStore.getState();
    const created = await addAssetsAndSave([material]);
    if (!created.ok || !created.ids?.[0]) throw new Error("Expected a successful insert");
    const target = { workspaceId: JSON.parse(window.localStorage.getItem("infinite-canvas:active-workspace")!).id, assetId: created.ids[0] };
    const initialSave = save;
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    save = async (submitted) => {
        save = initialSave;
        started.resolve();
        await release.promise;
        return initialSave(submitted);
    };
    const first = runResourceTool("assets_update", { ...target, material: { scale: "coarse" } });
    await started.promise;
    const second = runResourceTool("assets_update", { ...target, material: { tintColor: null, finish: "soft" } });
    release.resolve();
    expect(await first).toMatchObject({ status: "committed", revision: 2 });
    expect(await second).toMatchObject({ status: "committed", revision: 3 });
    expect(remote[0]).toMatchObject({ data: { material: { scale: "coarse", finish: "soft", code: "LN-05" } } });
    expect((remote[0] as MaterialAsset).data.material.tintColor).toBeUndefined();
});

test("video packages are rejected before any media upload", async () => {
    const oldUrl = "blob:https://example.com/expired";
    const storageKey = "video:zip-test";
    const asset = { ...timestamps, id: "video", kind: "video", title: "Clip", tags: [], coverUrl: "",
        data: { url: oldUrl, storageKey, width: 640, height: 360, bytes: 4, mimeType: "video/mp4" },
    };
    const path = "files/test.mp4";
    const zip = await createZip([
        { name: "assets.json", data: JSON.stringify({ app: "infinite-canvas", version: 1, assets: [asset], files: [{ storageKey, path, mimeType: "video/mp4", bytes: 4 }] }) },
        { name: path, data: new Uint8Array([1, 2, 3, 4]) },
    ]);
    await expect(readAssetPackage(new File([zip], "assets.zip"))).rejects.toThrow("Unsupported asset kind");
    expect(requests).toEqual([]);
});

test("asset kinds and loaded records exclude video", async () => {
    expect(assetKinds).toEqual(["text", "image", "background", "material", "palette"]);
    remote = [{ ...text("Retained"), ...timestamps, id: "text" }, { kind: "video", id: "old" } as unknown as Asset];
    await useAssetStore.persist.rehydrate();
    expect(useAssetStore.getState().assets.map(({ id }) => id)).toEqual(["text"]);
    expect(await useAssetStore.getState().addAssetsAndSave([{ kind: "video" } as unknown as AssetDraft])).toMatchObject({ ok: false });
});

test("shared loading stays in memory and never enters an own persistence payload", async () => {
    shared = [sharedMaterial()];
    await useAssetStore.getState().loadSharedAssets();
    expect(requests).toEqual(["SHARED"]);
    expect(getVisibleAssets()).toEqual([...shared, ...backgroundPresets]);
    expect(useAssetStore.getState().assets).toEqual([]);
    await useAssetStore.getState().addAssetsAndSave([{ ...text("Own"), ownerWorkspaceId: workspaceId, ownerWorkspaceName: "Test" }]);
    expect(remote).toHaveLength(1);
    expect(remote[0].title).toBe("Own");
    expect(remote[0]).not.toHaveProperty("ownerWorkspaceId");
    expect(remote[0]).not.toHaveProperty("ownerWorkspaceName");
    expect(useAssetStore.getState().sharedAssets).toHaveLength(1);
    expect(await useAssetStore.getState().updateAssetAndSave("mat", { title: "Forbidden" })).toMatchObject({ ok: false });
    expect(await useAssetStore.getState().removeAssetAndSave("mat")).toMatchObject({ ok: false });
    expect(requests).toEqual(["SHARED", "PUT"]);
});

test("backgrounds have a separate gallery and only private copies persist after reload", async () => {
    expect(backgroundPresets.every((asset) => asset.kind === "background" && asset.builtIn && asset.tags.includes("欧洲系列"))).toBe(true);
    expect((await useAssetStore.getState().addAssetsAndSave(backgroundPresets)).ok).toBe(false);
    const { builtIn, ...scene } = backgroundPresets[0];
    const data = { ...scene.data, dataUrl: "blob:temp", storageKey: "image:scene" };
    expect((await useAssetStore.getState().addAssetsAndSave([{ ...scene, data, coverUrl: data.dataUrl }])).ok).toBe(true);
    expect(remote).toMatchObject([{ kind: "background", coverUrl: "", data: { dataUrl: "", storageKey: "image:scene" } }]);
    await useAssetStore.persist.rehydrate();
    const saved = useAssetStore.getState().assets[0];
    expect(assetCoverUrl(saved)).toContain(`/api/media/blob/image%3Ascene?workspaceId=${workspaceId}`);
    expect(assetSearchText(saved)).toContain(scene.placement!);
    expect(assetMatchesTags(saved, ["户外", "沙发"])).toBe(true);
    expect(await prepareAssetInsertPayload(saved)).toMatchObject({ kind: "background", placement: scene.placement, data: { storageKey: "image:scene" } });
});

test("moving and removing a background updates its generated block and preserves the product brief", () => {
    const label = (i: number) => `图片${i + 1}`;
    const product = {}, scene = {};
    const brief = "保留图片1的编织细节";
    const block = (i: number) => formatBackgroundPromptBlock(label(i), "客厅", "靠窗摆放");
    const prompt = `${brief}\n\n${block(1)}`;
    const moved = syncBackgroundPrompt(prompt, [product, scene], [scene, product], label);
    expect(moved).toBe(`${brief}\n\n${block(0)}`);
    expect(syncBackgroundPrompt(moved, [scene, product], [product], label)).toBe(brief);
    expect(syncBackgroundPrompt(prompt, [product, scene], [scene], label)).toBe(moved);
    expect(syncBackgroundPrompt(prompt, [product, scene], [product, {}], label)).toBe(prompt);
    const palette = {};
    const mixed = `${prompt}\n\n【配色约束｜图片3｜象牙白】\n图片3的 C1：白色`;
    expect(syncBackgroundPrompt(mixed, [product, scene, palette], [product, palette], label)).toBe(`${brief}\n\n【配色约束｜图片2｜象牙白】\n图片2的 C1：白色`);
    expect(syncBackgroundPrompt(`${prompt}\n补充文字`, [product, scene], [product], label)).toBe(`${brief}\n\n补充文字`);
});

test("shared material previews use the source URL and insertion copies media to the active workspace", async () => {
    const asset = sharedMaterial();
    expect(assetCoverUrl(asset)).toBe(asset.coverUrl);
    const payload = await prepareAssetInsertPayload(asset);
    expect(payload).toMatchObject({ kind: "material", data: { storageKey: "image:copied", dataUrl: expect.stringContaining(workspaceId), material: { tintColor: material.data.material.tintColor } } });
    if (payload.kind !== "material") throw new Error("Expected material");
    expect(payload.assetId).toBeUndefined();
    expect(payload.data.material.sourceAssetId).toBeUndefined();
    expect(asset.data.storageKey).toBe("image:texture");
    expect(requests).toEqual(["COPY"]);
    expect(remote).toEqual([]);
});

test("shared image insertion copies media and stale shared-list responses stay isolated", async () => {
    const image = { ...sharedMaterial(), kind: "image" } as SharedAsset;
    expect(await prepareAssetInsertPayload(image)).toMatchObject({ kind: "image", storageKey: "image:copied", dataUrl: expect.stringContaining(workspaceId) });
    const pending = Promise.withResolvers<Response>();
    globalThis.fetch = () => pending.promise;
    const loading = useAssetStore.getState().loadSharedAssets();
    workspaceId = "switched";
    pending.resolve(Response.json({ items: [image] }));
    await expect(loading).rejects.toThrow("工作区已切换");
    expect(useAssetStore.getState().sharedAssets).toEqual([]);
    expect(remote).toEqual([]);
});

test("saving a shared copy strips ownership and starts private with a new identity", async () => {
    const draft = await copyAssetToWorkspace(sharedMaterial());
    expect(draft.shared).toBe(false);
    for (const key of ["id", "createdAt", "updatedAt", "ownerWorkspaceId", "ownerWorkspaceName"]) expect(draft).not.toHaveProperty(key);
    expect(await useAssetStore.getState().addAssetsAndSave([draft])).toMatchObject({ ok: true });
    expect(remote[0].id).not.toBe("mat");
    expect(remote[0]).toMatchObject({ shared: false, data: { storageKey: "image:copied" } });
});

test("own images and shared text or palettes insert without media copying", async () => {
    for (const asset of [material, { ...palette, shared: true, ownerWorkspaceId: "source" }, { ...text("Shared text"), ...timestamps, id: "text", shared: true, ownerWorkspaceId: "source" }] as Asset[]) {
        expect((await prepareAssetInsertPayload(asset)).kind).toBe(asset.kind);
    }
    expect(requests).toEqual([]);
});

test("revoked shared media and workspace changes reject insertion without own writes", async () => {
    copy = () => Response.json({ error: "素材未共享" }, { status: 403 });
    await expect(prepareAssetInsertPayload(sharedMaterial())).rejects.toThrow("未共享");
    copy = () => { workspaceId = "switched"; return Response.json({ storageKey: "image:copied", url: "/copied" }); };
    await expect(prepareAssetInsertPayload(sharedMaterial())).rejects.toThrow("工作区已切换");
    expect(remote).toEqual([]);
});

test("viewer workspaces reject all asset commands before touching store or network", async () => {
    role = "viewer";
    const before = useAssetStore.getState();
    const readonly = { ok: false, reason: "readonly" };
    expect(await before.addAssetsAndSave([text("Blocked")])).toEqual(readonly);
    expect(await before.updateAssetAndSave("any", { title: "Blocked" })).toEqual(readonly);
    expect(await before.removeAssetAndSave("any")).toEqual(readonly);
    await expect(prepareAssetInsertPayload(sharedMaterial())).rejects.toThrow("只读");
    await expect(prepareAssetInsertPayload(palette)).rejects.toThrow("只读");
    await expect(copyAssetToWorkspace(sharedMaterial())).rejects.toThrow("只读");
    expect(useAssetStore.getState()).toBe(before);
    expect(requests).toEqual([]);
});
