import { saveAs } from "file-saver";

import { safeFileName } from "@/lib/utils";
import { normalizeHex } from "@/lib/color/color-math";
import { createZip, readZip } from "@/lib/zip";
import { getImageBlob, setImageBlob, uploadImage } from "@/services/image-storage";
import { assetKinds, type Asset } from "@/stores/use-asset-store";
import type { CanvasMaterialData, MaterialCategory, MaterialFinish, MaterialScale, MaterialTintColor } from "@/types/canvas";

const MATERIAL_CATEGORIES = new Set<MaterialCategory>(["fabric", "leather", "wood", "stone", "metal"]);
const MATERIAL_FINISHES = new Set<MaterialFinish>(["matte", "soft", "satin", "brushed", "glossy"]);
const MATERIAL_SCALES = new Set<MaterialScale>(["fine", "medium", "coarse"]);
const optionalString = (value: unknown) => value === undefined || typeof value === "string";

function normalizeMaterialData(value: unknown): CanvasMaterialData | null {
    if (!value || typeof value !== "object" || Array.isArray(value)) return null;
    const raw = value as Record<string, unknown>;
    if (!MATERIAL_CATEGORIES.has(raw.category as MaterialCategory) || !MATERIAL_FINISHES.has(raw.finish as MaterialFinish) || !MATERIAL_SCALES.has(raw.scale as MaterialScale)) return null;
    if (typeof raw.dyeable !== "boolean") return null;
    if (raw.followUpstreamPalette !== undefined && typeof raw.followUpstreamPalette !== "boolean") return null;
    if (!optionalString(raw.code) || !optionalString(raw.promptHint) || !optionalString(raw.sourceAssetId)) return null;
    let tintColor: MaterialTintColor | undefined;
    if (raw.tintColor !== undefined) {
        if (!raw.tintColor || typeof raw.tintColor !== "object" || Array.isArray(raw.tintColor)) return null;
        const tint = raw.tintColor as Record<string, unknown>;
        const hex = typeof tint.hex === "string" ? normalizeHex(tint.hex) : null;
        if (!hex || !optionalString(tint.code) || !optionalString(tint.book) || !optionalString(tint.name) || !optionalString(tint.nameZh)) return null;
        tintColor = { hex, code: tint.code as string | undefined, book: tint.book as string | undefined, name: tint.name as string | undefined, nameZh: tint.nameZh as string | undefined };
    }
    return {
        category: raw.category as MaterialCategory,
        finish: raw.finish as MaterialFinish,
        scale: raw.scale as MaterialScale,
        dyeable: raw.dyeable,
        followUpstreamPalette: raw.followUpstreamPalette as boolean | undefined,
        code: raw.code as string | undefined,
        promptHint: raw.promptHint as string | undefined,
        sourceAssetId: raw.sourceAssetId as string | undefined,
        tintColor,
    };
}

type AssetExportFile = {
    app: "infinite-canvas";
    version: 1;
    exportedAt: string;
    assets: Asset[];
    files: AssetExportItem[];
};

type AssetExportItem = {
    storageKey: string;
    path: string;
    mimeType: string;
    bytes: number;
};

export async function exportAssets(assets: Asset[], filename: string) {
    const files: AssetExportItem[] = [];
    const zipFiles: { name: string; data: BlobPart }[] = [];
    const exportedKeys = new Set<string>();
    const requiredKeys = collectRequiredMediaKeys(assets);

    await Promise.all(
        assets.map(async (asset) => {
            if (asset.kind === "text" || asset.kind === "palette") return;
            const storageKey = asset.data.storageKey;
            if (!storageKey || exportedKeys.has(storageKey)) return;
            exportedKeys.add(storageKey);
            const blob = await getImageBlob(storageKey);
            if (!blob && requiredKeys.has(storageKey)) throw new Error("Missing asset image");
            if (!blob) return;
            const path = `files/${safeFileName(storageKey)}.${fileExtension(blob.type)}`;
            files.push({ storageKey, path, mimeType: blob.type || asset.data.mimeType, bytes: blob.size });
            zipFiles.push({ name: path, data: blob });
        }),
    );

    const data: AssetExportFile = { app: "infinite-canvas", version: 1, exportedAt: new Date().toISOString(), assets, files };
    const zip = await createZip([{ name: "assets.json", data: JSON.stringify(data, null, 2) }, ...zipFiles]);
    saveAs(zip, filename);
}

export async function readAssetPackage(file: File) {
    const zip = await readZip(file);
    const assetFile = zip.get("assets.json");
    if (!assetFile) throw new Error("missing assets.json");
    const data = JSON.parse(await assetFile.text()) as AssetExportFile;
    if (data.app !== "infinite-canvas" || data.version !== 1 || !Array.isArray(data.assets) || !Array.isArray(data.files)) throw new Error("Invalid asset package");
    if (data.assets.some((asset) => !asset || !assetKinds.includes(asset.kind))) throw new Error("Unsupported asset kind");
    for (const asset of data.assets) {
        asset.shared = false;
        delete (asset as Record<string, unknown>).builtIn;
        delete (asset as Record<string, unknown>).ownerWorkspaceId;
        delete (asset as Record<string, unknown>).ownerWorkspaceName;
        if (asset?.kind === "palette") {
            const swatches = asset.data?.swatches;
            if (!optionalString(asset.data?.note) || !Array.isArray(swatches) || !swatches.length || swatches.some((swatch) => !swatch || typeof swatch.id !== "string" || typeof swatch.name !== "string" || !optionalString(swatch.code) || !optionalString(swatch.book) || !optionalString(swatch.nameZh) || !optionalString(swatch.role) || !Number.isFinite(swatch.ratio) || swatch.ratio <= 0 || typeof swatch.hex !== "string" || !normalizeHex(swatch.hex))) throw new Error("Invalid palette asset");
            asset.data.swatches = swatches.map((swatch) => ({ ...swatch, hex: normalizeHex(swatch.hex)! }));
        }
        if (asset?.kind === "material") {
            const material = normalizeMaterialData(asset.data?.material);
            if (!material || (!asset.data?.storageKey && !asset.data?.dataUrl?.startsWith("data:image/"))) throw new Error("Invalid material asset");
            asset.data.material = { ...material, sourceAssetId: undefined };
        }
        if (asset.kind === "background" && (!optionalString(asset.placement) || !optionalString(asset.data?.storageKey)
            || (!asset.data?.storageKey && !asset.data?.dataUrl?.startsWith("data:image/")))) throw new Error("Invalid background asset");
    }
    const requiredKeys = collectRequiredMediaKeys(data.assets);
    const imageKeys = new Set(data.assets.flatMap((asset) => asset.kind !== "text" && asset.kind !== "palette" && asset.data.storageKey ? [asset.data.storageKey] : []));
    const filesByKey = new Map(data.files.map((item) => [item.storageKey, item]));
    if ([...requiredKeys].some((key) => !zip.has(filesByKey.get(key)?.path || ""))) throw new Error("Missing material texture or background image");
    const importedImages = new Map<string, Awaited<ReturnType<typeof uploadImage>>>();
    const importedUrls = new Map<string, string>();
    await Promise.all(
        data.files.filter((item) => imageKeys.has(item.storageKey)).map(async (item) => {
            const blob = zip.get(item.path);
            if (!blob) return;
            const typedBlob = blob.type ? blob : blob.slice(0, blob.size, item.mimeType);
            if (requiredKeys.has(item.storageKey)) importedImages.set(item.storageKey, await uploadImage(typedBlob));
            else importedUrls.set(item.storageKey, await setImageBlob(item.storageKey, typedBlob));
        }),
    );
    return Promise.all(data.assets.map(async (asset): Promise<Asset> => {
        if (asset.kind === "text" || asset.kind === "palette") return asset;
        const key = asset.data.storageKey;
        if (!key && asset.kind === "image") return asset;
        const image = key ? importedImages.get(key) : asset.data.dataUrl.startsWith("data:image/") ? await uploadImage(asset.data.dataUrl) : undefined;
        if (!image) {
            if (asset.kind !== "image") throw new Error("Missing material texture or background image");
            const dataUrl = key && importedUrls.get(key);
            if (!dataUrl) return asset;
            return { ...asset, coverUrl: asset.coverUrl === asset.data.dataUrl || asset.coverUrl.startsWith("blob:") ? dataUrl : asset.coverUrl, data: { ...asset.data, dataUrl } };
        }
        return { ...asset, coverUrl: asset.kind !== "image" || asset.coverUrl === asset.data.dataUrl || asset.coverUrl.startsWith("blob:") ? image.url : asset.coverUrl,
            data: { ...asset.data, dataUrl: image.url, storageKey: image.storageKey, width: image.width, height: image.height, bytes: image.bytes, mimeType: image.mimeType } } as Asset;
    }));
}

function collectRequiredMediaKeys(assets: Asset[]) {
    return new Set(assets.flatMap((asset) => (asset.kind === "material" || asset.kind === "background") && asset.data.storageKey ? [asset.data.storageKey] : []));
}

function fileExtension(mimeType: string) {
    if (mimeType.includes("png")) return "png";
    if (mimeType.includes("jpeg")) return "jpg";
    if (mimeType.includes("webp")) return "webp";
    if (mimeType.includes("gif")) return "gif";
    return "png";
}
