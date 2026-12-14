import { uploadImage } from "@/services/image-storage";
import { readAgentMedia } from "@/services/api/agent-media";
import { flushCanvasSave, useCanvasStore, type CanvasFolder } from "@/stores/canvas/use-canvas-store";
import { assetKinds, getVisibleAssets, isOwnAsset, useAssetStore, type Asset, type AssetDraft, type AssetMutationResult, type ImageAsset } from "@/stores/use-asset-store";
import { assetMatchesTags, assetSearchText, copyAssetToWorkspace, prepareAssetForWorkspace } from "@/lib/assets/asset-helpers";
import { formatBackgroundPromptBlock } from "@/lib/assets/backgrounds";
import { fitNodeSize } from "@/lib/canvas/canvas-node-size";
import { imageReferenceLabel } from "@/lib/image-reference-prompt";
import { createImageThumbnail } from "@/lib/image-thumbnail";
import { readFileAsDataUrl } from "@/lib/image-utils";
import { readRemoteMediaBlob } from "@/services/api/remote-media";
import { mergeAgentMaterial, normalizeAgentPalette, readAgentMaterial, readAgentMaterialPatch } from "@/lib/agent/agent-cmf-data";
import { assertAgentWorkspace, requireAgentWorkspace } from "@/lib/agent/agent-tool-context";
import { getActiveWorkspace, workspaceStorageKey } from "@/lib/workspace";

export const RESOURCE_TOOL_NAMES = [
    "canvas_list_projects", "canvas_get_project", "canvas_create_project", "canvas_update_project", "canvas_delete_project",
    "canvas_list_folders", "canvas_create_folder", "canvas_update_folder", "canvas_delete_folder",
    "assets_list", "assets_get", "assets_prepare_background", "assets_create", "assets_update", "assets_delete",
] as const;

export type ResourceToolName = (typeof RESOURCE_TOOL_NAMES)[number];
export function isResourceTool(name: string): name is ResourceToolName {
    return (RESOURCE_TOOL_NAMES as readonly string[]).includes(name);
}

type Input = Record<string, unknown>;

function required(input: Input, key: string) {
    const value = input[key];
    if (typeof value !== "string" || !value.trim()) throw new Error(`请提供 ${key}`);
    return value.trim();
}

function optionalText(input: Input, key: string) {
    if (!(key in input)) return undefined;
    if (typeof input[key] !== "string") throw new Error(`${key} 必须是文本`);
    return (input[key] as string).trim();
}

function optionalFolder(input: Input, key: string) {
    if (!(key in input)) return undefined;
    if (input[key] === null) return null;
    return required(input, key);
}

function tags(input: Input) {
    if (!("tags" in input)) return undefined;
    if (!Array.isArray(input.tags) || input.tags.some((tag) => typeof tag !== "string")) throw new Error("tags 必须是文本数组");
    return input.tags as string[];
}

function canvas() {
    if (useCanvasStore.persist.getOptions().name !== workspaceStorageKey("infinite-canvas:canvas_store")) throw new Error("画布数据仍属于切换前的工作区，请刷新页面");
    const state = useCanvasStore.getState();
    if (!state.hydrated) throw new Error("画布还在加载中");
    return state;
}

function assets() {
    if (useAssetStore.persist.getOptions().name !== workspaceStorageKey("infinite-canvas:asset_store")) throw new Error("素材数据仍属于切换前的工作区，请刷新页面");
    const state = useAssetStore.getState();
    if (!state.hydrated) throw new Error("素材还在加载中");
    return state;
}

function folderExists(id: string | null | undefined) {
    if (id && !canvas().folders.some((folder) => folder.id === id)) throw new Error("文件夹不存在");
}

function project(id: string) {
    const found = canvas().projects.find((item) => item.id === id);
    if (!found) throw new Error("画布不存在");
    return found;
}

function folder(id: string) {
    const found = canvas().folders.find((item) => item.id === id);
    if (!found) throw new Error("文件夹不存在");
    return found;
}

function asset(id: string, write = false) {
    assets();
    const found = getVisibleAssets().find((item) => item.id === id && assetKinds.includes(item.kind));
    if (!found) throw new Error("素材不存在");
    if (write && found.builtIn) throw new Error("内置背景为只读，请先保存到本工作区");
    if (write && !isOwnAsset(found)) throw new Error("共享素材属于其他工作区，不能修改或删除");
    return found;
}

function activeProjectId() {
    const match = window.location.pathname.match(/^\/canvas\/([^/]+)/);
    return match ? decodeURIComponent(match[1]) : null;
}

function assertNotOpen(ids: string[]) {
    if (ids.includes(activeProjectId() || "")) throw new Error("当前打开的画布不能删除，请先返回画布库");
}

function page(input: Input, total: number) {
    const pageSize = Math.max(1, Math.min(100, Math.floor(Number(input.pageSize)) || 20));
    const page = Math.min(Math.max(1, Math.ceil(total / pageSize)), Math.max(1, Math.floor(Number(input.page)) || 1));
    return { page, pageSize, start: (page - 1) * pageSize };
}

function projectSummary(item: ReturnType<typeof project>) {
    return { id: item.id, title: item.title, description: item.description, folderId: item.folderId, createdAt: item.createdAt, updatedAt: item.updatedAt, nodeCount: item.nodes.length, connectionCount: item.connections.length };
}

function assetSummary(item: Asset) {
    return {
        id: item.id, kind: item.kind, title: item.title, tags: item.tags, source: item.source, note: item.note, createdAt: item.createdAt, updatedAt: item.updatedAt, coverUrl: item.coverUrl || undefined,
        shared: item.shared === true, ownerWorkspaceId: item.builtIn ? undefined : item.ownerWorkspaceId || getActiveWorkspace()?.id,
        ownerWorkspaceName: item.builtIn ? undefined : item.ownerWorkspaceName || getActiveWorkspace()?.name,
        editable: isOwnAsset(item) && getActiveWorkspace()?.role !== "viewer",
        content: item.kind === "text" ? item.data.content : undefined,
        ...(item.kind === "background" ? {
            builtIn: Boolean(item.builtIn), placement: item.placement, width: item.data.width, height: item.data.height,
            storageKey: isOwnAsset(item) ? item.data.storageKey : undefined,
        } : {}),
        ...(item.kind === "palette" ? { palette: { swatchCount: item.data.swatches.length, note: item.data.note, swatches: item.data.swatches } } : {}),
        ...(item.kind === "material" ? { material: { ...item.data.material, storageKey: item.data.storageKey } } : {}),
    };
}

function descendantIds(folders: CanvasFolder[], id: string) {
    const ids = new Set([id]);
    let size = 0;
    while (size !== ids.size) {
        size = ids.size;
        folders.forEach((item) => { if (item.parentId && ids.has(item.parentId)) ids.add(item.id); });
    }
    return ids;
}

async function committedCanvas(workspaceId: string, id?: string, extra: Record<string, unknown> = {}) {
    const receipt = await flushCanvasSave(workspaceId);
    return { status: "committed" as const, ...receipt, id, ...extra };
}

function committedAssets(result: AssetMutationResult, id?: string, extra: Record<string, unknown> = {}) {
    if (!result.ok) throw new Error(result.message || (result.reason === "readonly" ? "当前工作区为只读，不能修改数据" : result.reason === "conflict" ? "素材发生保存冲突，请重新读取后操作" : "素材未保存，请重新读取后操作"));
    if (!result.commit) throw new Error("未收到素材保存回执");
    return { status: "committed" as const, ...result.commit, id: id ?? result.ids?.[0], ...extra };
}

async function importAssetImage(input: Input, workspaceId: string): Promise<ImageAsset["data"]> {
    let source: string | Blob;
    if (input.storageKey !== undefined) {
        if (input.imageUrl !== undefined) throw new Error("imageUrl 和 storageKey 只能提供一个");
        const key = required(input, "storageKey");
        if (!/^image:[A-Za-z0-9_-]+$/.test(key)) throw new Error("请提供当前工作区的图片 storageKey");
        source = await readAgentMedia(workspaceId, key);
        requireAgentWorkspace(input, true);
    } else source = required(input, "imageUrl");
    const { url, storageKey, width, height, bytes, mimeType } = await uploadImage(source, { workspaceId });
    assertAgentWorkspace(workspaceId);
    return { dataUrl: url, storageKey, width, height, bytes, mimeType };
}

function validateAssetFields(kind: Asset["kind"], input: Input) {
    if ((input.content !== undefined && kind !== "text")
        || ((input.imageUrl !== undefined || input.storageKey !== undefined) && kind !== "image" && kind !== "background" && kind !== "material")
        || (input.placement !== undefined && kind !== "background")
        || (input.palette !== undefined && kind !== "palette")
        || (input.material !== undefined && kind !== "material")) throw new Error("素材类型与内容不匹配");
}

function sharedField(input: Input) {
    if (input.shared !== undefined && typeof input.shared !== "boolean") throw new Error("shared 必须是布尔值");
    return input.shared as boolean | undefined;
}

async function prepareBackground(input: Input, workspaceId: string) {
    const item = asset(required(input, "assetId"));
    if (item.kind !== "background") throw new Error("请选择 kind=background 的背景参考图");
    const imageIndex = input.imageIndex ?? 1;
    if (typeof imageIndex !== "number" || !Number.isInteger(imageIndex) || imageIndex < 1) throw new Error("imageIndex 必须是从 1 开始的图片序号");
    if (input.saveCopy && isOwnAsset(item)) throw new Error("该背景已在本工作区，可直接使用");
    const prepared = input.saveCopy === true ? await copyAssetToWorkspace(item) : await prepareAssetForWorkspace(item);
    requireAgentWorkspace(input, true);
    if (prepared.kind !== "background" || !prepared.data.storageKey) throw new Error("背景图片尚未保存，请重新选择");
    const { title, tags, placement, data } = prepared;
    const { width, height, mimeType, bytes, storageKey } = data;
    const receipt = input.saveCopy === true ? committedAssets(await assets().addAssetsAndSave([prepared])) : { status: "stored" };
    return {
        ...receipt, workspaceId, assetId: item.id,
        reference: { kind: "image", name: title, storageKey, mimeType, width, height },
        promptBlock: formatBackgroundPromptBlock(imageReferenceLabel(imageIndex - 1), title, placement),
        canvasNode: {
            nodeType: "image", title, ...fitNodeSize(width, height),
            metadata: { content: storageKey, storageKey, mimeType, bytes, naturalWidth: width, naturalHeight: height, status: "success", backgroundReference: { tags, placement } },
        },
    };
}

export async function runResourceTool(name: ResourceToolName, input: Input): Promise<unknown> {
    const write = ["canvas_create_project", "canvas_update_project", "canvas_delete_project", "canvas_create_folder", "canvas_update_folder", "canvas_delete_folder", "assets_prepare_background", "assets_create", "assets_update", "assets_delete"].includes(name);
    const { id: workspaceId } = requireAgentWorkspace(input, write);
    if (["assets_list", "assets_get", "assets_prepare_background", "assets_update", "assets_delete"].includes(name)) {
        await assets().loadSharedAssets();
        requireAgentWorkspace(input, write);
    }

    switch (name) {
        case "canvas_list_projects": {
            const keyword = optionalText(input, "keyword")?.toLowerCase() || "";
            const matches = canvas().projects.filter((item) => !keyword || `${item.title} ${item.description || ""}`.toLowerCase().includes(keyword));
            const { page: current, pageSize, start } = page(input, matches.length);
            return { workspaceId, total: matches.length, page: current, pageSize, items: matches.slice(start, start + pageSize).map(projectSummary) };
        }
        case "canvas_get_project": {
            const item = project(required(input, "projectId"));
            const { chatSessions: _chatSessions, ...detail } = item;
            return { workspaceId, project: detail };
        }
        case "canvas_create_project": {
            const title = required(input, "title");
            const folderId = optionalFolder(input, "folderId") ?? null;
            folderExists(folderId);
            const id = canvas().createProject(title, folderId, optionalText(input, "description") || "");
            return committedCanvas(workspaceId, id);
        }
        case "canvas_update_project": {
            const id = required(input, "projectId");
            project(id);
            const title = optionalText(input, "title");
            const description = optionalText(input, "description");
            const folderId = optionalFolder(input, "folderId");
            if (title === undefined && description === undefined && folderId === undefined) throw new Error("请提供画布修改内容");
            if (folderId !== undefined) folderExists(folderId);
            if (title !== undefined) {
                if (!title) throw new Error("请提供 title");
                canvas().renameProject(id, title);
            }
            if (folderId !== undefined) canvas().moveProject(id, folderId);
            if (description !== undefined) useCanvasStore.setState((state) => ({ projects: state.projects.map((item) => item.id === id ? { ...item, description, updatedAt: new Date().toISOString() } : item) }));
            return committedCanvas(workspaceId, id);
        }
        case "canvas_delete_project": {
            const id = required(input, "projectId");
            project(id);
            assertNotOpen([id]);
            canvas().deleteProjects([id]);
            return committedCanvas(workspaceId, id, { deletedProjectIds: [id] });
        }
        case "canvas_list_folders": {
            const state = canvas();
            return { workspaceId, total: state.folders.length, items: state.folders };
        }
        case "canvas_create_folder": {
            const title = required(input, "title");
            const parentId = optionalFolder(input, "parentId") ?? null;
            folderExists(parentId);
            const id = canvas().createFolder(title, parentId);
            return committedCanvas(workspaceId, id);
        }
        case "canvas_update_folder": {
            const id = required(input, "folderId");
            folder(id);
            const title = optionalText(input, "title");
            const parentId = optionalFolder(input, "parentId");
            if (title === undefined && parentId === undefined) throw new Error("请提供文件夹修改内容");
            if (parentId !== undefined) {
                folderExists(parentId);
                if (parentId === id || (parentId && descendantIds(canvas().folders, id).has(parentId))) throw new Error("不能把文件夹移入自身或子文件夹");
            }
            if (title !== undefined) {
                if (!title) throw new Error("请提供 title");
                canvas().renameFolder(id, title);
            }
            if (parentId !== undefined) canvas().moveFolder(id, parentId);
            return committedCanvas(workspaceId, id);
        }
        case "canvas_delete_folder": {
            const id = required(input, "folderId");
            folder(id);
            const deletedFolderIds = [...descendantIds(canvas().folders, id)];
            const deletedProjectIds = canvas().projects.filter((item) => item.folderId && deletedFolderIds.includes(item.folderId)).map((item) => item.id);
            assertNotOpen(deletedProjectIds);
            canvas().deleteFolders([id]);
            return committedCanvas(workspaceId, id, { deletedFolderIds, deletedProjectIds });
        }
        case "assets_list": {
            const kind = optionalText(input, "kind") || "all";
            if (kind !== "all" && !assetKinds.some((value) => value === kind)) throw new Error("素材类型无效");
            const keyword = optionalText(input, "keyword")?.toLowerCase() || "";
            const scope = optionalText(input, "scope") || "all";
            const selectedTags = tags(input) || [];
            if (!["all", "workspace", "shared", "builtin"].includes(scope)) throw new Error("素材范围无效");
            const matches = getVisibleAssets().filter((item) => {
                if (!assetKinds.includes(item.kind) || (kind !== "all" && item.kind !== kind)) return false;
                if (scope === "workspace" && !isOwnAsset(item)) return false;
                if (scope === "shared" && !item.shared) return false;
                if (scope === "builtin" && !item.builtIn) return false;
                return assetMatchesTags(item, selectedTags) && (!keyword || assetSearchText(item).includes(keyword));
            });
            const { page: current, pageSize, start } = page(input, matches.length);
            return { workspaceId, total: matches.length, page: current, pageSize, items: matches.slice(start, start + pageSize).map(assetSummary) };
        }
        case "assets_get": {
            const item = asset(required(input, "assetId"));
            const detail = { workspaceId, asset: { ...item, ...assetSummary(item) } };
            if (item.kind !== "background") return detail;
            const { width, height, bytes, mimeType } = item.data;
            const background = { ...detail.asset, data: { width, height, bytes, mimeType, storageKey: isOwnAsset(item) ? item.data.storageKey : undefined } };
            if (!input.includePreview) return { workspaceId, asset: background };
            const blob = isOwnAsset(item) && item.data.storageKey
                ? await readAgentMedia(workspaceId, item.data.storageKey) : await readRemoteMediaBlob(item.coverUrl);
            const preview = await createImageThumbnail(blob) || blob;
            const dataUrl = await readFileAsDataUrl(preview);
            assertAgentWorkspace(workspaceId);
            return { workspaceId, asset: background, preview: { type: "image", mimeType: preview.type, data: dataUrl.split(",")[1] } };
        }
        case "assets_prepare_background":
            return prepareBackground(input, workspaceId);
        case "assets_create": {
            assets();
            const requestedKind = required(input, "kind");
            const kind = assetKinds.find((value) => value === requestedKind);
            if (!kind) throw new Error("新增素材仅支持文本、图片、背景参考图、配色卡和材质");
            validateAssetFields(kind, input);
            const title = required(input, "title");
            const base = { title, tags: tags(input) || [], source: optionalText(input, "source") || "Agent", note: optionalText(input, "note"), shared: sharedField(input) ?? false, metadata: { source: "agent" } };
            let draft: AssetDraft;
            if (kind === "text") {
                draft = { ...base, kind, coverUrl: "", data: { content: required(input, "content") } };
            } else if (kind === "palette") {
                draft = { ...base, kind, coverUrl: "", data: normalizeAgentPalette(input.palette) };
            } else if (kind === "material") {
                const material = mergeAgentMaterial(readAgentMaterial(input.material));
                const image = await importAssetImage(input, workspaceId);
                draft = { ...base, kind, coverUrl: image.dataUrl, data: { ...image, material } };
            } else {
                const placement = optionalText(input, "placement");
                const data = await importAssetImage(input, workspaceId);
                draft = { ...base, kind, coverUrl: data.dataUrl, data, ...(placement ? { placement } : {}) };
            }
            return committedAssets(await assets().addAssetsAndSave([draft]));
        }
        case "assets_update": {
            const id = required(input, "assetId");
            const current = asset(id, true);
            validateAssetFields(current.kind, input);
            const title = optionalText(input, "title");
            const nextTags = tags(input);
            const source = optionalText(input, "source");
            const note = optionalText(input, "note");
            const shared = sharedField(input);
            const content = optionalText(input, "content");
            const placement = optionalText(input, "placement");
            const replaceImage = input.imageUrl !== undefined || input.storageKey !== undefined;
            const palette = input.palette === undefined ? undefined : normalizeAgentPalette(input.palette);
            const material = input.material === undefined ? undefined : readAgentMaterialPatch(input.material);
            if (title !== undefined && !title) throw new Error("请提供 title");
            if (content !== undefined && !content) throw new Error("请提供 content");
            const patch: Partial<Asset> = {
                ...(title !== undefined ? { title } : {}), ...(nextTags !== undefined ? { tags: nextTags } : {}),
                ...(source !== undefined ? { source } : {}), ...(note !== undefined ? { note } : {}),
                ...(placement !== undefined ? { placement } : {}), ...(shared !== undefined ? { shared } : {}),
            };
            if (content !== undefined) patch.data = { content };
            if (palette) patch.data = palette;
            if (!Object.keys(patch).length && !replaceImage && (!material || !Object.keys(material).length)) throw new Error("请提供素材修改内容");
            const image = replaceImage ? await importAssetImage(input, workspaceId) : undefined;
            if (image && assets().assets.find((item) => item.id === id) !== current) throw new Error("素材已被修改或删除，请重新读取后操作");
            const result = await assets().updateAssetAndSave(id, (latest) => {
                if (latest.kind !== current.kind || (image && latest !== current)) throw new Error("素材已被修改或删除，请重新读取后操作");
                if (latest.kind === "material" && (image || material)) {
                    return { ...patch, ...(image ? { coverUrl: image.dataUrl } : {}), data: { ...latest.data, ...image, material: mergeAgentMaterial(material || {}, latest.data.material) } };
                }
                return image ? { ...patch, coverUrl: image.dataUrl, data: image } : patch;
            });
            return committedAssets(result, id);
        }
        case "assets_delete": {
            const id = required(input, "assetId");
            asset(id, true);
            return committedAssets(await assets().removeAssetAndSave(id), id, { deletedAssetIds: [id] });
        }
    }
}
