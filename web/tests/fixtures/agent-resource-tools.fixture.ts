import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import type { Asset, AssetDraft } from "../../src/stores/use-asset-store";
import { parseColorBookJson } from "../../src/lib/color/ase-parser";
import { furnitureColorBook, getLoadedStandardColorBook, type ColorBookEntry, type ColorBookMeta } from "../../src/lib/color/color-books";
import { ciede2000, hexToRgb, rgbToLab } from "../../src/lib/color/color-math";
import { CanvasNodeType, type CanvasNodeMetadata } from "../../src/types/canvas";

const workspace = { id: "workspace-a", name: "A", role: "editor", createdAt: "2026-01-01T00:00:00Z" };
let activeWorkspace = workspace;
let canvasState: any;
let assetState: any;
let canvasCommit: () => Promise<any>;
let assetCommit: () => Promise<any>;
let imageUpload: () => Promise<any>;
let canvasPersistName: string;
let assetPersistName: string;
let originalWindow: PropertyDescriptor | undefined;

const useCanvasStore = Object.assign(() => canvasState, {
    getState: () => canvasState,
    setState: (updater: any) => { canvasState = { ...canvasState, ...(typeof updater === "function" ? updater(canvasState) : updater) }; },
    persist: { getOptions: () => ({ name: canvasPersistName }) },
});
const useAssetStore = Object.assign(() => assetState, { getState: () => assetState, persist: { getOptions: () => ({ name: assetPersistName }) } });

const pack = '{"name":"Test upholstery","system":"pantone-tcx","colors":[{"code":"TEST-01","name":"Test Sage","nameZh":"测试灰绿","hex":"abc","family":"green"}]}';
const importedBook = parseColorBookJson(pack);
const storedBooks = Promise.withResolvers<unknown>();
let savedBooks: unknown = [importedBook];
mock.module("localforage", () => ({ default: { createInstance: ({ storeName }: { storeName: string }) => ({
    getItem: () => storeName === "color_books" ? storedBooks.promise.then(() => savedBooks) : Promise.resolve(null),
    setItem: async (_key: string, value: unknown) => { if (storeName === "color_books") savedBooks = value; return value; },
}) } }));
mock.module("../../src/stores/canvas/use-canvas-store", () => ({ useCanvasStore, flushCanvasSave: () => canvasCommit() }));
mock.module("../../src/stores/use-asset-store", () => ({
    useAssetStore, assetKinds: ["text", "image", "background", "material", "palette"], assetCoverUrl: (item: AssetDraft) => item.coverUrl,
    getVisibleAssets: () => [...assetState.assets, ...assetState.sharedAssets],
    useVisibleAssets: () => [...assetState.assets, ...assetState.sharedAssets],
    isOwnAsset: (item: Asset) => !item.ownerWorkspaceId || item.ownerWorkspaceId === activeWorkspace.id,
}));
mock.module("../../src/services/image-storage", () => ({
    getImageBlob: async () => null,
    uploadImage: () => imageUpload(), resolveImageUrl: async (_key: string, url: string) => url,
    previewUrlFor: () => undefined, subscribeImagePreviews: () => () => {}, imageToDataUrl: async () => "",
}));
mock.module("../../src/services/api/agent-media", () => ({ readAgentMedia: async () => new Blob(["image"], { type: "image/png" }) }));

Object.defineProperty(globalThis, "localStorage", { configurable: true, value: { getItem: () => null } });
Object.defineProperty(globalThis, "window", { configurable: true, value: { localStorage, location: {} } });
const { runResourceTool } = await import("../../src/lib/agent/agent-resource-tools");
const { runSiteTool, SITE_TOOL_LABELS, isSiteTool } = await import("../../src/lib/agent/agent-site-tools");
const { useColorBookStore } = await import("../../src/stores/use-color-book-store");
const { applyCanvasAgentOps } = await import("../../src/lib/canvas/canvas-agent-ops");
const { registerBuiltinNodes } = await import("../../src/components/canvas/nodes/builtin-nodes");
Reflect.deleteProperty(globalThis, "window");

beforeEach(() => {
    originalWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
    activeWorkspace = workspace;
    canvasPersistName = `workspace:${workspace.id}:infinite-canvas:canvas_store`;
    assetPersistName = `workspace:${workspace.id}:infinite-canvas:asset_store`;
    Object.defineProperty(globalThis, "window", {
        configurable: true,
        value: { location: { pathname: "/canvas" }, localStorage: { getItem: (key: string) => key === "infinite-canvas:active-workspace" ? JSON.stringify(activeWorkspace) : null } },
    });
    canvasState = {
        hydrated: true, projects: [], folders: [], deletedProjects: [],
        createProject: (title: string, folderId: string | null, description: string) => {
            canvasState.projects = [{ id: "project-1", title, folderId, description, nodes: [], connections: [], createdAt: "now", updatedAt: "now" }, ...canvasState.projects];
            return "project-1";
        },
        deleteProjects: (ids: string[]) => { canvasState.projects = canvasState.projects.filter((item: any) => !ids.includes(item.id)); },
        deleteFolders: (ids: string[]) => { canvasState.folders = canvasState.folders.filter((item: any) => !ids.includes(item.id)); },
    };
    assetState = {
        hydrated: true, assets: [], sharedAssets: [], loadSharedAssets: async () => {},
        addAssetsAndSave: async ([item]: AssetDraft[]) => {
            const commit = await assetCommit();
            const id = `asset-${assetState.assets.length + 1}`;
            assetState.assets.push({ id, ...item });
            return { ok: true, ids: [id], commit };
        },
        updateAssetAndSave: async (id: string, patch: (item: Asset) => Partial<Asset>) => {
            const commit = await assetCommit();
            assetState.assets = assetState.assets.map((item: Asset) => item.id === id ? { ...item, ...patch(item), updatedAt: "changed" } : item);
            return { ok: true, commit };
        },
        removeAssetAndSave: async (id: string) => {
            const commit = await assetCommit();
            assetState.assets = assetState.assets.filter((item: Asset) => item.id !== id);
            return { ok: true, commit };
        },
    };
    canvasCommit = async () => ({ workspaceId: workspace.id, domain: "canvas", revision: 4, updatedAt: "now" });
    assetCommit = async () => ({ workspaceId: workspace.id, domain: "assets", revision: 8, updatedAt: "now" });
    imageUpload = async () => ({ url: "blob:image", storageKey: "image:1", width: 1, height: 1, bytes: 1, mimeType: "image/png" });
});

afterEach(() => {
    if (originalWindow) Object.defineProperty(globalThis, "window", originalWindow);
    else Reflect.deleteProperty(globalThis, "window");
});

describe("resource tools", () => {
    test("creation reports committed only after the canvas write completes", async () => {
        let resolve!: (value: any) => void;
        canvasCommit = () => new Promise((done) => { resolve = done; });
        let returned = false;
        const pending = runResourceTool("canvas_create_project", { workspaceId: workspace.id, title: "New" }).then((result) => { returned = true; return result; });
        await Promise.resolve();
        expect(returned).toBe(false);
        expect(canvasState.projects[0].title).toBe("New");
        resolve({ workspaceId: workspace.id, domain: "canvas", revision: 4, updatedAt: "now" });
        expect(await pending).toMatchObject({ status: "committed", id: "project-1", revision: 4 });
    });

    test("viewer and mismatched workspace cannot mutate stores", async () => {
        activeWorkspace = { ...workspace, role: "viewer" };
        await expect(runResourceTool("canvas_create_project", { workspaceId: workspace.id, title: "No" })).rejects.toThrow("只读");
        activeWorkspace = workspace;
        await expect(runResourceTool("assets_delete", { workspaceId: "workspace-b", assetId: "asset-1" })).rejects.toThrow("不一致");
        expect(canvasState.projects).toHaveLength(0);
    });

    test("switching workspace before store rehydration rejects both resource writes", async () => {
        activeWorkspace = { ...workspace, id: "workspace-b" };
        await expect(runResourceTool("canvas_create_project", { workspaceId: "workspace-b", title: "No" })).rejects.toThrow("画布数据仍属于");
        await expect(runResourceTool("assets_create", { workspaceId: "workspace-b", kind: "text", title: "No", content: "Text" })).rejects.toThrow("素材数据仍属于");
        expect(canvasState.projects).toHaveLength(0);
        expect(assetState.assets).toHaveLength(0);
    });

    test("folder deletion reports cascade and refuses to delete an open project", async () => {
        canvasState.folders = [{ id: "parent", parentId: null }, { id: "child", parentId: "parent" }];
        canvasState.projects = [{ id: "project-1", folderId: "child", nodes: [], connections: [] }];
        (globalThis.window as any).location.pathname = "/canvas/project-1";
        await expect(runResourceTool("canvas_delete_folder", { workspaceId: workspace.id, folderId: "parent" })).rejects.toThrow("当前打开的画布");
        expect(canvasState.projects).toHaveLength(1);
        (globalThis.window as any).location.pathname = "/canvas";
        expect(await runResourceTool("canvas_delete_folder", { workspaceId: workspace.id, folderId: "parent" })).toMatchObject({
            status: "committed", deletedFolderIds: ["parent", "child"], deletedProjectIds: ["project-1"], revision: 4,
        });
    });

    test("asset write failure never claims a committed result", async () => {
        assetCommit = async () => { throw new Error("save failed"); };
        await expect(runResourceTool("assets_create", { workspaceId: workspace.id, kind: "text", title: "Note", content: "Text" })).rejects.toThrow("save failed");
        expect(assetState.assets).toHaveLength(0);
    });

    test("image update rejects a concurrent deletion or edit during upload", async () => {
        for (const change of ["delete", "edit"]) {
            const original = { id: "asset-1", kind: "image", title: "Original", tags: [], updatedAt: "before", data: { dataUrl: "blob:old" } };
            assetState.assets = [original];
            let finishUpload!: (image: any) => void;
            const uploadStarted = Promise.withResolvers<void>();
            imageUpload = () => new Promise((resolve) => { finishUpload = resolve; uploadStarted.resolve(); });
            const pending = runResourceTool("assets_update", { workspaceId: workspace.id, assetId: "asset-1", imageUrl: "data:image/png;base64,AA==" });
            await uploadStarted.promise;
            assetState.assets = change === "delete" ? [] : [{ ...original, title: "Someone else's edit", updatedAt: "after" }];
            finishUpload({ url: "blob:new", storageKey: "image:new", width: 1, height: 1, bytes: 1, mimeType: "image/png" });
            await expect(pending).rejects.toThrow("素材已被修改或删除");
            if (change === "edit") expect(assetState.assets[0].title).toBe("Someone else's edit");
        }
    });
});

describe("agent CMF", () => {
    const target = { workspaceId: workspace.id };
    const builtin = { bookId: furnitureColorBook.id };
    const swatch = { name: "Denim", nameZh: "丹宁蓝", code: "CMF-067", hex: "5c7487" };
    const navigate = () => { throw new Error("CMF site tools do not navigate"); };
    const query = (input: Record<string, unknown> = {}) => runSiteTool("color_books_query", input, navigate) as Promise<{
        books: Array<ColorBookMeta & { families: string[] }>;
        totalMatches: number;
        matches: Array<ColorBookEntry & Pick<ColorBookMeta, "brand" | "system"> & { bookId: string; deltaE?: number }>;
    }>;

    test("waits for stored color books and finds an imported entry immediately on first query", async () => {
        expect(isSiteTool("color_books_query")).toBe(true);
        expect(SITE_TOOL_LABELS.color_books_query).toBe("查询色卡簿");
        activeWorkspace = { ...workspace, role: "viewer" };
        let done = false;
        const pending = query({ bookId: importedBook.id, keyword: "测试", family: "green", matchHex: "aBc" }).finally(() => { done = true; });
        expect(await query(builtin)).toMatchObject({ books: [{ id: builtin.bookId, count: 112 }] });
        expect(done).toBe(false);
        storedBooks.resolve(undefined);
        expect(await pending).toMatchObject({ books: [{ id: importedBook.id, name: importedBook.name, system: "pantone-tcx", builtin: false, count: 1, families: ["green"] }], totalMatches: 1, matches: [{ bookId: importedBook.id, code: "TEST-01", hex: "#AABBCC", deltaE: 0 }] });
        const another = await useColorBookStore.getState().importBook(new File([pack], "test.json"));
        expect((await query({ bookId: another.id })).matches).toMatchObject([{ code: "TEST-01" }]);
    });

    test("filters the built-in book by keyword and family and returns nearest colors in CIEDE2000 order", async () => {
        storedBooks.resolve(undefined);
        expect(await query({ ...builtin, keyword: " cMf-067 ", family: "blue" })).toMatchObject({
            books: [{ id: builtin.bookId, builtin: true, count: 112 }], totalMatches: 1,
            matches: [{ ...swatch, hex: "#5C7487", family: "blue" }],
        });
        expect((await query({ ...builtin, keyword: "丹宁", family: "blue" })).matches[0]?.deltaE).toBeUndefined();
        expect(await query({ ...builtin, keyword: "cmf-067", family: "wood" })).toMatchObject({ totalMatches: 0, matches: [] });
        const result = await query({ ...builtin, family: "blue", matchHex: "5c7487", limit: 3 });
        expect(result.totalMatches).toBe(16);
        const targetLab = rgbToLab(...hexToRgb("5c7487"));
        const expected = furnitureColorBook.colors.filter((color) => color.family === "blue").map(({ code, hex }) => ({ code, hex, deltaE: ciede2000(targetLab, rgbToLab(...hexToRgb(hex))) })).sort((a, b) => a.deltaE - b.deltaE).slice(0, 3);
        expect(result.matches).toMatchObject(expected.map(({ deltaE, ...color }) => ({ ...color, deltaE: Number(deltaE.toFixed(2)) })));
        expect(result.matches[0]?.deltaE).toBe(0);
        expect((await query(builtin)).matches).toHaveLength(20);
        expect((await query({ ...builtin, matchHex: "#abc" })).matches).toHaveLength(10);
        await expect(query({ matchHex: "red" })).rejects.toThrow("matchHex");
        await expect(query({ bookId: "missing" })).rejects.toThrow("色卡簿");
        await expect(query({ limit: 51 })).rejects.toThrow("limit");
    });

    test("queries each standard book and returns its localized guidance and color data", async () => {
        const cases: Array<{ bookId: string; keyword: string; count: number; brand: string; system: string; systemLabel: string; code: string; hex: string; lab?: ColorBookEntry["lab"] }> = [
            { bookId: "standard-pantone-tcx", keyword: "19-4052", count: 2100, brand: "PANTONE", system: "pantone-tcx", systemLabel: "FHI", code: "19-4052 TCX", hex: "#004C82", lab: [30.6, -4, -37] },
            { bookId: "standard-pantone-tpg", keyword: "19-4052", count: 2100, brand: "PANTONE", system: "pantone-tpg", systemLabel: "FHI", code: "19-4052 TPG", hex: "#104D8A", lab: [31.8, 0, -40] },
            { bookId: "standard-ral-k7", keyword: "炭灰", count: 216, brand: "RAL", system: "ral", systemLabel: "RAL CLASSIC", code: "RAL 7016", hex: "#373F43" },
            { bookId: "standard-pantone-c", keyword: "186C", count: 1846, brand: "PANTONE", system: "pantone-c", systemLabel: "PMS", code: "186 C", hex: "#CC132C", lab: [44.3, 67, 40] },
            { bookId: "standard-pantone-u", keyword: "186 U", count: 1846, brand: "PANTONE", system: "pantone-u", systemLabel: "PMS", code: "186 U", hex: "#D6535E", lab: [53.7, 53, 22] },
        ];
        for (const { bookId, keyword, count, brand, system, systemLabel, code, hex, lab } of cases) {
            expect(getLoadedStandardColorBook(bookId)).toBeUndefined();
            const result = await query({ bookId, keyword, limit: 1 });
            expect(result.books).toMatchObject([{ id: bookId, count, brand, system, systemLabel, builtin: true }]);
            for (const key of ["nameZh", "substrate", "substrateZh", "applications", "applicationsZh"] as const) {
                expect(result.books[0][key]).toBeTruthy();
            }
            expect(result.matches).toMatchObject([{ bookId, brand, system, code, hex }]);
            expect(result.matches[0].lab).toEqual(lab);
        }
    });

    test("searches across standard and imported books and ranks cross-system screen colors", async () => {
        storedBooks.resolve(undefined);
        const result = await query({ keyword: "19-4052", matchHex: "#104D8A" });
        expect(result.books.filter(({ builtin }) => builtin).map(({ id }) => id)).toEqual([
            "builtin-furniture-cmf", "standard-pantone-tcx", "standard-pantone-tpg", "standard-ral-k7", "standard-pantone-c", "standard-pantone-u",
        ]);
        expect(result.books.some(({ id }) => id === importedBook.id)).toBe(true);
        expect(result.totalMatches).toBe(2);
        expect(result.matches).toMatchObject([
            { code: "19-4052 TPG", brand: "PANTONE", system: "pantone-tpg", lab: [31.8, 0, -40], deltaE: 0 },
            { code: "19-4052 TCX", brand: "PANTONE", system: "pantone-tcx", lab: [30.6, -4, -37] },
        ]);
        expect(result.matches[1].deltaE).toBeGreaterThan(0);
        expect((await query({ keyword: "ral7016" })).matches).toMatchObject([{ code: "RAL 7016", system: "ral" }]);
        expect((await query({ keyword: "测试灰绿" })).matches.some(({ bookId }) => bookId === importedBook.id)).toBe(true);
        expect((await query({ keyword: "11-0106" })).matches).toHaveLength(0);
        const closest = await query({ matchHex: "#CC132C", limit: 5 });
        expect(closest.totalMatches).toBe(closest.books.reduce((sum, { count }) => sum + count, 0));
        expect(closest.matches[0]).toMatchObject({ code: "186 C", brand: "PANTONE", system: "pantone-c", lab: [44.3, 67, 40], deltaE: 0 });
        expect(closest.matches.map(({ deltaE }) => deltaE)).toEqual(closest.matches.map(({ deltaE }) => deltaE).sort((a, b) => a! - b!));
    });

    test("exports a standard book directly from the store", async () => {
        storedBooks.resolve(undefined);
        const exportBook = useColorBookStore.getState().exportBookAsync;
        const id = "standard-ral-k7";
        const blob = await exportBook(id, "json");
        if (!blob) throw new Error("Missing RAL export");
        expect(parseColorBookJson(await blob.text()).colors).toHaveLength(216);
        expect(await exportBook("missing", "ase")).toBeUndefined();
    });

    test("creates, finds, updates and returns normalized palette assets with exact write receipts", async () => {
        const palette = { swatches: [swatch], note: "Daylight" };
        expect(await runSiteTool("assets_add", { ...target, kind: "palette", title: "Dining", palette }, navigate)).toMatchObject({ status: "committed", id: "asset-1", revision: 8 });
        const paletteSummary = { swatchCount: 1, note: "Daylight", swatches: [{ ...swatch, hex: "#5C7487", ratio: 1 }] };
        expect(await runResourceTool("assets_list", { ...target, kind: "palette", keyword: "cmf-067" })).toMatchObject({ total: 1, items: [{ palette: paletteSummary }] });
        expect(assetState.assets[0].data.swatches[0].id).toBeTruthy();
        expect(await runResourceTool("assets_list", { ...target, kind: "material", keyword: "cmf-067" })).toMatchObject({ total: 0 });
        await runResourceTool("assets_update", { ...target, assetId: "asset-1", palette: { swatches: [{ ...swatch, id: "replacement", hex: "aBc", ratio: 3 }] } });
        expect(await runResourceTool("assets_get", { ...target, assetId: "asset-1" })).toMatchObject({ asset: { data: { swatches: [{ id: "replacement", hex: "#AABBCC", ratio: 3 }] } } });
        for (const invalid of [[], [{ ...swatch, hex: "bad-hex" }], [{ ...swatch, ratio: 0 }]]) {
            await expect(runResourceTool("assets_create", { ...target, kind: "palette", title: "Invalid", palette: { swatches: invalid } })).rejects.toThrow("palette");
        }
        expect(assetState.assets).toHaveLength(1);
    });

    test("background references keep placement guidance when changing images", async () => {
        const scene = { ...target, title: "花园", storageKey: "image:source", placement: "靠墙摆放", tags: ["户外", "沙发"] };
        await expect(runResourceTool("assets_create", { ...scene, kind: "image" })).rejects.toThrow("不匹配");
        await runResourceTool("assets_create", { ...scene, kind: "background" });
        await runResourceTool("assets_update", { ...target, assetId: "asset-1", placement: "靠窗摆放" });
        await runResourceTool("assets_update", { ...target, assetId: "asset-1", storageKey: "image:source" });
        expect(await runResourceTool("assets_list", { ...target, kind: "background", keyword: "靠窗" })).toMatchObject({ total: 1, items: [{ placement: "靠窗摆放" }] });
        expect(await runResourceTool("assets_list", { ...target, kind: "background", tags: ["户外", "餐桌"] })).toMatchObject({ total: 0 });
        const selection = { ...target, assetId: "asset-1", imageIndex: 2 };
        const prepared = await runResourceTool("assets_prepare_background", selection);
        expect(prepared).toMatchObject({ status: "stored", reference: { storageKey: "image:1" }, promptBlock: expect.stringContaining("靠窗摆放"),
            canvasNode: { nodeType: "image", metadata: { storageKey: "image:1", backgroundReference: { tags: scene.tags, placement: "靠窗摆放" } } } });
        expect(assetState.assets).toHaveLength(1);
        activeWorkspace = { ...workspace, role: "viewer" };
        await expect(runResourceTool("assets_prepare_background", selection)).rejects.toThrow("只读");
    });

    test("imports material textures, indexes descriptions, merges partial edits and replaces textures", async () => {
        const source = { ...target, kind: "material", title: "Fabric", storageKey: "image:source" };
        const material = { category: "fabric", code: "FB-12", promptHint: "紧密斜纹", tintColor: { hex: "abc", code: "TEST-01" }, dyeable: false };
        let uploads = 0;
        imageUpload = async () => ({ url: "blob:image", storageKey: `image:upload-${++uploads}`, width: 1, height: 2, bytes: 10, mimeType: "image/png" });
        await expect(runResourceTool("assets_create", { ...source, material: { ...material, finish: "shiny" } })).rejects.toThrow("finish");
        await expect(runResourceTool("assets_create", { ...source, material, imageUrl: "https://example.com/fabric.png" })).rejects.toThrow("只能提供一个");
        await expect(runResourceTool("assets_create", { ...source, material, storageKey: "video:source" })).rejects.toThrow("图片 storageKey");
        expect(uploads).toBe(0);
        expect(await runResourceTool("assets_create", { ...source, material })).toMatchObject({ status: "committed", revision: 8 });
        expect(await runResourceTool("assets_list", { ...target, kind: "material", keyword: "斜纹" })).toMatchObject({ total: 1, items: [{ material: { ...material, finish: "matte", scale: "medium", followUpstreamPalette: true, tintColor: { hex: "#AABBCC", code: "TEST-01" }, storageKey: "image:upload-1" } }] });
        const update = { ...target, assetId: "asset-1" };
        await expect(runResourceTool("assets_update", { ...update, material: { tintColor: { hex: "blue" } } })).rejects.toThrow("tintColor.hex");
        await runResourceTool("assets_update", { ...update, material: { scale: "fine", tintColor: null } });
        expect(assetState.assets[0].data).toMatchObject({ storageKey: "image:upload-1", material: { ...material, scale: "fine", tintColor: undefined } });
        await runResourceTool("assets_update", { ...update, imageUrl: "https://example.com/new.png", material: { followUpstreamPalette: false } });
        expect(assetState.assets[0].data).toMatchObject({ storageKey: "image:upload-2", material: { code: "FB-12", scale: "fine", tintColor: undefined, followUpstreamPalette: false } });
    });

    test("creates and toggles own sharing while viewers retain read access", async () => {
        await runResourceTool("assets_create", { ...target, kind: "text", title: "Own", content: "Body", shared: true });
        expect(assetState.assets[0].shared).toBe(true);
        expect(await runResourceTool("assets_update", { ...target, assetId: "asset-1", shared: false })).toMatchObject({ status: "committed", revision: 8 });
        expect(assetState.assets[0].shared).toBe(false);
        activeWorkspace = { ...workspace, role: "viewer" };
        await expect(runResourceTool("assets_update", { ...target, assetId: "asset-1", shared: true })).rejects.toThrow("只读");
        await expect(runResourceTool("assets_create", { ...target, kind: "palette", title: "Blocked", palette: { swatches: [swatch] } })).rejects.toThrow("只读");
        expect(await runResourceTool("assets_list", target)).toMatchObject({ total: 1, items: [{ shared: false, editable: false }] });
    });

    test("lists shared scopes and rejects changes to foreign assets", async () => {
        assetState.assets = [{ id: "own", kind: "text", title: "Own", tags: [], data: { content: "Private" } }, { id: "published", kind: "text", title: "Published", shared: true, tags: [], data: { content: "Visible" } }];
        assetState.sharedAssets = [{ id: "foreign", kind: "text", title: "Foreign", shared: true, ownerWorkspaceId: "workspace-b", ownerWorkspaceName: "B", tags: [], data: { content: "Shared" } }];
        expect(await runResourceTool("assets_list", target)).toMatchObject({ total: 3 });
        expect(await runResourceTool("assets_list", { ...target, scope: "workspace" })).toMatchObject({ total: 2, items: [{ id: "own", editable: true }, { id: "published", shared: true }] });
        expect(await runResourceTool("assets_list", { ...target, scope: "shared" })).toMatchObject({ total: 2, items: [{ id: "published" }, { id: "foreign", ownerWorkspaceId: "workspace-b", ownerWorkspaceName: "B", editable: false }] });
        expect(await runResourceTool("assets_get", { ...target, assetId: "foreign" })).toMatchObject({ asset: { id: "foreign", shared: true, editable: false, data: { content: "Shared" } } });
        for (const tool of ["assets_update", "assets_delete"]) await expect(runResourceTool(tool as "assets_update" | "assets_delete", { ...target, assetId: "foreign", title: "Blocked" })).rejects.toThrow("其他工作区");
        expect(assetState.sharedAssets[0].title).toBe("Foreign");
    });

    test("rejects video assets, invalid scope and non-boolean sharing", async () => {
        await expect(runResourceTool("assets_list", { ...target, kind: "video" })).rejects.toThrow();
        await expect(runResourceTool("assets_create", { ...target, kind: "video", title: "Clip" })).rejects.toThrow();
        await expect(runResourceTool("assets_list", { ...target, scope: "foreign" })).rejects.toThrow("范围");
        await expect(runResourceTool("assets_create", { ...target, kind: "text", title: "Text", content: "Body", shared: "true" })).rejects.toThrow("shared");
    });

    test("normalizes agent canvas operations for generic CMF creation and update", () => {
        registerBuiltinNodes();
        const empty = { projectId: "project", title: "Canvas", nodes: [], connections: [], selectedNodeIds: [], viewport: { x: 0, y: 0, k: 1 } };
        const created = applyCanvasAgentOps(empty, [
            { type: "add_node", nodeType: CanvasNodeType.Palette, id: "palette", metadata: { palette: { swatches: [{ ...swatch, hex: "abc", ratio: -2 }] } } as CanvasNodeMetadata },
            { type: "add_node", nodeType: CanvasNodeType.Material, id: "material", metadata: { storageKey: "image:texture", material: { category: "fabric", tintColor: { hex: "123" }, finish: "invalid" } } as unknown as CanvasNodeMetadata },
        ]);
        const [palette, material] = created.nodes;
        expect(palette.metadata?.palette?.swatches[0]).toMatchObject({ hex: "#AABBCC", ratio: 1 });
        expect(palette.metadata?.palette?.swatches[0]?.id).toBeTruthy();
        expect(material.metadata).toMatchObject({ storageKey: "image:texture", content: "image:texture", material: { category: "fabric", finish: "matte", scale: "medium", dyeable: true, followUpstreamPalette: true, tintColor: { hex: "#112233" } } });
        const updated = applyCanvasAgentOps(created, [
            { type: "update_node", id: "palette", patch: { metadata: { palette: { swatches: [{ ...swatch, id: "known", ratio: 2 }] } } } },
            { type: "update_node", id: "material", metadata: { storageKey: "image:next", material: { scale: "fine", tintColor: null } } as unknown as CanvasNodeMetadata },
        ]);
        expect(updated.nodes[0].metadata?.palette?.swatches[0]).toMatchObject({ id: "known", ratio: 2, hex: "#5C7487" });
        expect(updated.nodes[1].metadata).toMatchObject({ storageKey: "image:next", content: "image:next", material: { category: "fabric", scale: "fine", tintColor: undefined } });
        const replaced = applyCanvasAgentOps(updated, [{ type: "update_node", id: "material", metadata: { content: "https://example.com/replacement.png" } }]);
        expect(replaced.nodes[1].metadata).toMatchObject({ content: "https://example.com/replacement.png", storageKey: undefined });
        expect(() => applyCanvasAgentOps(empty, [{ type: "add_node", nodeType: CanvasNodeType.Palette, metadata: { palette: { swatches: [{ ...swatch, id: "bad", ratio: 1, hex: "not a color" }] } } }])).toThrow("HEX");
    });
});
