import { expect, mock, test } from "bun:test";
import type { MaterialAsset } from "../../src/stores/use-asset-store";

const imagePreview = mock((_key?: string) => "thumbnail");
const materialPreview = mock((_source?: string, _key?: string, _tint?: string) => "tinted");
mock.module("../../src/hooks/use-image-preview", () => ({ useImagePreview: imagePreview }));
mock.module("../../src/components/canvas/nodes/palette-material-nodes", () => ({ useMaterialPreview: materialPreview }));
mock.module("../../src/stores/use-asset-store", () => ({
    isOwnAsset: (asset: MaterialAsset) => !asset.ownerWorkspaceId,
    assetCoverUrl: (asset: MaterialAsset) => asset.coverUrl,
}));
Object.defineProperty(globalThis, "localStorage", { configurable: true, value: { getItem: () => null } });
const { useAssetVisualPreview } = await import("../../src/lib/assets/asset-helpers");
const asset: MaterialAsset = { id: "material", title: "Fabric", kind: "material", tags: [], createdAt: "now", updatedAt: "now", shared: true, ownerWorkspaceId: "source", ownerWorkspaceName: "Source", coverUrl: "/api/assets/shared/media/source/image%3Atexture", data: { dataUrl: "/api/assets/shared/media/source/image%3Atexture", storageKey: "image:texture", width: 10, height: 10, bytes: 4, mimeType: "image/png", material: { category: "fabric", finish: "matte", scale: "fine", dyeable: true, tintColor: { hex: "#AABBCC" } } } };

test("shared material source reaches tinting without a local storage key", () => {
    expect(useAssetVisualPreview(asset)).toEqual({ coverSrc: "tinted", previewSrc: "tinted" });
    expect(imagePreview).toHaveBeenLastCalledWith(undefined);
    expect(materialPreview).toHaveBeenLastCalledWith(asset.data.dataUrl, undefined, "#AABBCC");
});

test("own material previews retain the current-workspace storage key", () => {
    useAssetVisualPreview({ ...asset, ownerWorkspaceId: undefined });
    expect(imagePreview).toHaveBeenLastCalledWith("image:texture");
    expect(materialPreview).toHaveBeenLastCalledWith(asset.data.dataUrl, "image:texture", "#AABBCC");
});
