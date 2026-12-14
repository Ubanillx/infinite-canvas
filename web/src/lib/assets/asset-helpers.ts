import { App } from "antd";
import { useCallback } from "react";
import { useTranslation } from "react-i18next";

import { useMaterialPreview } from "@/components/canvas/nodes/palette-material-nodes";
import { useImagePreview } from "@/hooks/use-image-preview";
import enUS from "@/i18n/locales/en-US";
import zhCN from "@/i18n/locales/zh-CN";
import { formatBackgroundPromptBlock } from "@/lib/assets/backgrounds";
import { formatCmfCompositionDirective, formatMaterialPromptBlock, formatPalettePromptBlock } from "@/lib/color/prompt-format";
import { paletteRatios, renderPaletteReferenceImage, tintMaterialImage } from "@/lib/color/swatch-render";
import { formatBytes } from "@/lib/image-utils";
import { getActiveWorkspace } from "@/lib/workspace";
import { copySharedAssetMedia } from "@/services/api/assets";
import { remoteMediaUrl } from "@/services/api/remote-media";
import { getImageBlob, resolveImageUrl, uploadImage } from "@/services/image-storage";
import { resolvedMediaUrl } from "@/services/workspace-media";
import { assetCoverUrl, isOwnAsset, type Asset, type AssetDraft, type AssetMutationResult, type BackgroundAsset, type MaterialAsset, type PaletteAsset } from "@/stores/use-asset-store";
import type { GenerationTaskReference } from "@/types/generation-task";

export type InsertAssetPayload = { kind: "text"; content: string; title: string } | { kind: "image"; dataUrl: string; title: string; storageKey?: string }
    | Pick<BackgroundAsset, "kind" | "title" | "data" | "placement" | "tags">
    | Pick<PaletteAsset, "kind" | "title" | "data"> | (Pick<MaterialAsset, "kind" | "title" | "data"> & { assetId?: string });

export function buildInsertPayload(asset: Asset): InsertAssetPayload {
    if (asset.kind === "text") return { kind: "text", content: asset.data.content, title: asset.title };
    if (asset.kind === "palette") return { kind: "palette", title: asset.title, data: asset.data };
    if (asset.kind === "background") return { kind: "background", title: asset.title, data: asset.data, placement: asset.placement, tags: asset.tags };
    if (asset.kind === "material") return { kind: "material", title: asset.title, data: asset.data, assetId: isOwnAsset(asset) ? asset.id : undefined };
    return { kind: "image", dataUrl: asset.data.dataUrl, storageKey: asset.data.storageKey, title: asset.title };
}

export async function prepareAssetForWorkspace(asset: Asset): Promise<Asset> {
    const workspace = getActiveWorkspace();
    if (workspace?.role === "viewer") throw new Error("当前工作区为只读，不能复制或插入素材");
    if (isOwnAsset(asset) || asset.kind === "text" || asset.kind === "palette") return asset;
    if (asset.kind === "background" && asset.builtIn && !asset.ownerWorkspaceId) {
        if (!workspace) throw new Error("请先选择工作区");
        const { url, ...image } = await uploadImage(asset.data.dataUrl, { workspaceId: workspace.id });
        if (workspace.id !== getActiveWorkspace()?.id) throw new Error("工作区已切换，请重新选择背景参考图");
        return { ...asset, builtIn: undefined, coverUrl: url, data: { ...image, dataUrl: url } };
    }
    const media = asset.data.storageKey ? await copySharedAssetMedia(asset.ownerWorkspaceId!, asset.data.storageKey) : undefined;
    return { ...asset, coverUrl: media?.url || asset.coverUrl, data: {
        ...asset.data, ...(media ? { storageKey: media.storageKey, dataUrl: media.url } : {}),
        ...(asset.kind === "material" ? { material: { ...asset.data.material, sourceAssetId: undefined } } : {}),
    } } as Asset;
}

export async function prepareAssetInsertPayload(asset: Asset) {
    return buildInsertPayload(await prepareAssetForWorkspace(asset));
}

type WorkbenchAssetInsertion = { text: string } | {
    reference: GenerationTaskReference & { kind: "image"; url: string; name: string; mimeType: string };
    promptBlock?: (label: string) => string;
};

export async function prepareWorkbenchAssetInsertion(payload: InsertAssetPayload, workspaceId: string): Promise<WorkbenchAssetInsertion> {
    const assertWorkspace = () => {
        const workspace = getActiveWorkspace();
        if (!workspaceId || workspace?.id !== workspaceId) throw new Error("工作区已切换，请在当前工作区重新选择素材");
        if (workspace.role === "viewer") throw new Error("当前工作区为只读，不能插入素材");
    };
    assertWorkspace();
    if (payload.kind === "text") return { text: payload.content };

    const uploadReference = async (source: string) => {
        assertWorkspace();
        const { url, storageKey, mimeType, width, height } = await uploadImage(source, { workspaceId });
        assertWorkspace();
        if (!storageKey || !url || !mimeType.startsWith("image/")) throw new Error("参考图保存失败");
        return { kind: "image" as const, name: payload.title, url, storageKey, mimeType, width, height };
    };
    if (payload.kind === "palette") return {
        reference: await uploadReference(renderPaletteReferenceImage(payload.data.swatches)),
        promptBlock: (label: string) => formatPalettePromptBlock(label, payload.title, payload.data),
    };

    const media = payload.kind === "image" ? payload : payload.data;
    const storageKey = media.storageKey;
    const blob = storageKey ? await getImageBlob(storageKey) : null;
    assertWorkspace();
    const url = blob?.type.startsWith("image/") ? await resolveImageUrl(storageKey) : "";
    assertWorkspace();
    const source = url || resolvedMediaUrl(media.dataUrl, storageKey);
    if (!source) throw new Error("素材图片无法读取，请重新选择");

    const material = payload.kind === "material" ? payload.data.material : undefined;
    const tint = material?.dyeable ? material.tintColor : undefined;
    const reference = tint?.hex
        ? await uploadReference(await tintMaterialImage(remoteMediaUrl(source), tint.hex))
        : url && storageKey && blob
            ? { kind: "image" as const, name: payload.title, url, storageKey, mimeType: blob.type }
            : await uploadReference(source);
    if (payload.kind === "background") return {
        reference, promptBlock: (label) => formatBackgroundPromptBlock(label, payload.title, payload.placement),
    };
    return { reference, promptBlock: material ? (label: string) => formatMaterialPromptBlock(label, payload.title, material, tint) : undefined };
}

export function appendWorkbenchAssetPrompt(prompt: string, text: string, includeCompositionDirective = false) {
    const directive = includeCompositionDirective ? formatCmfCompositionDirective() : "";
    const existing = prompt.trimEnd();
    const body = directive && (existing === directive || existing.endsWith(`\n\n${directive}`))
        ? existing.slice(0, -directive.length).trimEnd() : existing;
    const combined = [body, text.trim()].filter((part) => part.trim()).join("\n\n");
    return directive && !combined.includes(directive) ? `${combined}\n\n${directive}`.trimStart() : combined;
}

export async function copyAssetToWorkspace(asset: Asset): Promise<AssetDraft> {
    const { id: _id, createdAt: _created, updatedAt: _updated, ownerWorkspaceId: _workspace, ownerWorkspaceName: _name, builtIn: _builtIn, ...draft } = await prepareAssetForWorkspace(asset);
    return { ...draft, shared: false };
}

export function assetSearchText(asset: Asset): string {
    const fields = [asset.title, ...(asset.tags || []), asset.source, asset.note];
    if (asset.kind === "text") fields.push(asset.data.content);
    else if (asset.kind === "palette") {
        fields.push(asset.data.note);
        for (const swatch of asset.data.swatches) {
            fields.push(swatch.code, swatch.name, swatch.nameZh, swatch.hex, swatch.role);
            if ("note" in swatch && typeof swatch.note === "string") fields.push(swatch.note);
        }
    } else {
        fields.push(asset.data.mimeType);
        if (asset.kind === "background") fields.push(asset.placement, "场景 背景图", zhCN.assets.backgroundReference, enUS.assets.backgroundReference);
        if (asset.kind === "material") {
            const { category, finish, scale, code, promptHint, tintColor } = asset.data.material;
            for (const spec of [category, finish, scale]) fields.push(spec, zhCN.cmf[spec], enUS.cmf[spec]);
            fields.push(code, promptHint, tintColor?.code, tintColor?.hex, tintColor?.name, tintColor?.nameZh);
        }
    }
    return fields.filter(Boolean).join(" ").toLowerCase();
}

export function assetMatchesTags(asset: Asset, tags: string[]): boolean {
    return tags.every((tag) => asset.tags?.includes(tag));
}

export function assetSummary(asset: AssetDraft): string {
    if (asset.kind === "text") return asset.note?.trim() || asset.data.content;
    if (asset.kind === "palette") return asset.note?.trim() || asset.data.note?.trim() || asset.data.swatches.map(({ hex }) => hex).join(" · ");
    const { width, height, bytes, mimeType } = asset.data;
    const dimensions = width > 0 && height > 0 ? `${width}×${height}` : "";
    const type = mimeType?.split("/")[1]?.split(/[;+]/)[0]?.toUpperCase() || mimeType;
    return [dimensions, bytes > 0 ? formatBytes(bytes) : "", type].filter(Boolean).join(" · ");
}

export function formatPaletteCopyText(asset: PaletteAsset, language = "zh-CN"): string {
    const { swatches, note } = asset.data;
    const ratios = paletteRatios(swatches);
    const lines = swatches.map((swatch, index) => {
        const name = language.startsWith("zh") ? swatch.nameZh || swatch.name : swatch.name || swatch.nameZh;
        return [`C${index + 1}`, swatch.code, name, swatch.role, swatch.hex, `${+(ratios[index] * 100).toFixed(1)}%`].filter(Boolean).join(" · ");
    });
    const notes = new Set([note?.trim(), asset.note?.trim()].filter(Boolean));
    return [asset.title, lines.join("\n"), ...notes].filter(Boolean).join("\n\n");
}

export function useAssetVisualPreview(asset: AssetDraft | null | undefined) {
    const image = asset && asset.kind !== "text" && asset.kind !== "palette" ? asset.data : undefined;
    const storageKey = asset && isOwnAsset(asset) ? image?.storageKey : undefined;
    const thumbnail = useImagePreview(storageKey);
    const cover = asset ? assetCoverUrl(asset) : "";
    const tint = asset?.kind === "material" && asset.data.material.dyeable ? asset.data.material.tintColor?.hex : undefined;
    const source = image ? image.dataUrl || (image.storageKey ? undefined : cover) : undefined;
    const resolved = useMaterialPreview(source, storageKey, tint);
    return {
        coverSrc: (tint ? resolved : undefined) || cover || thumbnail || resolved || "",
        previewSrc: resolved || cover || thumbnail || "",
    };
}

export function useAssetMutationFeedback() {
    const { message } = App.useApp();
    const { t } = useTranslation();
    return useCallback((result: AssetMutationResult) => {
        if (result.ok) return true;
        if (result.reason === "readonly") message.warning(t("assets.readOnly"));
        if (result.reason === "error") message.error(result.message || t("assets.saveFailed"));
        return false;
    }, [message, t]);
}
