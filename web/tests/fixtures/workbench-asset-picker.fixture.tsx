import { beforeEach, expect, mock, test } from "bun:test";
import { isValidElement, type ReactElement, type ReactNode } from "react";
import zhCN from "../../src/i18n/locales/zh-CN";
import type { InsertAssetPayload } from "../../src/lib/assets/asset-helpers";
import type { Asset, MaterialAsset, PaletteAsset } from "../../src/stores/use-asset-store";

const workspace = { id: "asset-test", role: "editor" };
const base = { coverUrl: "", createdAt: "now", updatedAt: "now" };
const image = { dataUrl: "data:image/png;base64,source", storageKey: "image:source", mimeType: "image/png", bytes: 10, width: 4, height: 4 };
const material: MaterialAsset = { ...base, id: "material", title: "Linen", kind: "material", tags: ["natural", "seating"], data: { ...image, material: { category: "fabric", scale: "fine", finish: "matte", dyeable: true } } };
const palette: PaletteAsset = { ...base, id: "palette", title: "Sage", kind: "palette", tags: ["natural", "seating"], data: { swatches: [{ id: "sage", name: "Sage", hex: "#AACCBF", ratio: 1 }] } };
const assets: Asset[] = [material, palette,
    { ...base, id: "image", title: "Room", kind: "image", tags: ["natural"], data: image },
    { ...base, id: "text", title: "Brief", kind: "text", tags: ["seating"], data: { content: "Seat prompt" } },
];

const getImageBlob = mock(async (_key: string) => new Blob(["image"], { type: "image/webp" }) as Blob | null);
const resolveImageUrl = mock(async (_key: string) => "blob:stored");
const uploadImage = mock(async (_source: string, _options: { workspaceId: string }) => ({ url: "blob:uploaded", storageKey: "image:uploaded", mimeType: "image/png", width: 4, height: 4 }));
const renderPalette = mock((_swatches: PaletteAsset["data"]["swatches"]) => "data:image/png;base64,swatches");
const tintImage = mock(async (_source: string, _hex: string) => "data:image/png;base64,tinted");
const swatches = await import("../../src/lib/color/swatch-render");
mock.module("../../src/lib/color/swatch-render", () => ({ ...swatches, renderPaletteReferenceImage: renderPalette, tintMaterialImage: tintImage }));
mock.module("../../src/services/image-storage", () => ({ getImageBlob, resolveImageUrl, uploadImage }));
const workspaceModule = await import("../../src/lib/workspace");
mock.module("../../src/lib/workspace", () => ({ ...workspaceModule, getActiveWorkspace: () => workspace }));
mock.module("../../src/hooks/use-image-preview", () => ({ useImagePreview: () => undefined }));
mock.module("../../src/components/canvas/nodes/palette-material-nodes", () => ({ useMaterialPreview: () => undefined, MaterialDetails: () => null, PaletteDetails: () => null, PaletteStrip: () => null }));
mock.module("../../src/stores/use-asset-store", () => ({ assetKinds: ["text", "image", "background", "material", "palette"], useVisibleAssets: () => assets, assetCoverUrl: (asset: Asset) => asset.coverUrl, isOwnAsset: () => true }));

const states: unknown[] = [];
let stateIndex = 0;
const react = await import("react");
mock.module("react", () => ({ ...react, useMemo: (compute: () => unknown) => compute(), useRef: (current: unknown) => ({ current }), useState: (initial: unknown) => {
    const index = stateIndex++;
    if (!(index in states)) states[index] = initial;
    return [states[index], (value: unknown) => { states[index] = value; }];
} }));
const Input = () => null, Select = () => null;
const component = () => null;
mock.module("antd", () => ({ Input, Select, Button: component, Empty: component, Image: component, Modal: component, Pagination: component, Tag: component, App: { useApp: () => ({ message: {} }) } }));
const reactI18next = await import("react-i18next");
mock.module("react-i18next", () => ({ ...reactI18next, useTranslation: () => ({ t: (key: string) => key.split(".").reduce<unknown>((value, part) => (value as Record<string, unknown>)?.[part], zhCN) || key }) }));
Object.defineProperty(globalThis, "localStorage", { configurable: true, value: { getItem: () => null } });

const { AssetPickerModal } = await import("../../src/components/canvas/asset-picker-modal");
const { appendWorkbenchAssetPrompt, prepareWorkbenchAssetInsertion } = await import("../../src/lib/assets/asset-helpers");
const { formatCmfCompositionDirective } = await import("../../src/lib/color/prompt-format");

beforeEach(() => {
    workspace.id = "asset-test";
    workspace.role = "editor";
    getImageBlob.mockClear();
    uploadImage.mockClear();
    tintImage.mockClear();
    renderPalette.mockClear();
    states.length = 0;
});

const prepare = (payload: InsertAssetPayload) => prepareWorkbenchAssetInsertion(payload, "asset-test");

test("text prepares without reading or uploading media", async () => {
    expect(await prepare({ kind: "text", title: "Brief", content: "seat" })).toEqual({ text: "seat" });
    expect(getImageBlob).not.toHaveBeenCalled();
    expect(uploadImage).not.toHaveBeenCalled();
    expect(appendWorkbenchAssetPrompt("My draft\n", " seat ")).toBe("My draft\n\nseat");
});

test("a stored image reuses its key and actual MIME type", async () => {
    expect(await prepare({ kind: "image", title: "Room", ...image })).toMatchObject({ reference: { storageKey: image.storageKey, url: "blob:stored", mimeType: "image/webp" } });
    expect(uploadImage).not.toHaveBeenCalled();
});

test("an image missing its stored blob is uploaded from its source", async () => {
    getImageBlob.mockResolvedValueOnce(null);
    expect(await prepare({ kind: "image", title: "Room", ...image })).toMatchObject({ reference: { storageKey: "image:uploaded" } });
    expect(uploadImage).toHaveBeenCalledWith(image.dataUrl, { workspaceId: workspace.id });
});

test("non-dyeable material keeps its original key and omits its saved tint", async () => {
    const asset = { ...material, data: { ...material.data, material: { ...material.data.material, dyeable: false, tintColor: { hex: "#334455" } } } } as const;
    const result = await prepare(asset);
    if ("text" in result) throw new Error("Expected a media reference");
    expect(result.reference.storageKey).toBe(image.storageKey);
    const block = result.promptBlock?.("参考图 1");
    expect(block).toContain("【材质约束｜参考图 1｜Linen】");
    expect(block).not.toContain("#334455");
    expect(uploadImage).not.toHaveBeenCalled();
});

test("dyeable material uploads the tinted pixels as a new reference", async () => {
    const result = await prepare({ ...material, data: { ...material.data, material: { ...material.data.material, tintColor: { hex: "#334455" } } } });
    if ("text" in result) throw new Error("Expected a media reference");
    expect(tintImage).toHaveBeenCalledWith("blob:stored", "#334455");
    expect(uploadImage).toHaveBeenCalledWith("data:image/png;base64,tinted", { workspaceId: workspace.id });
    expect(result.reference.storageKey).toBe("image:uploaded");
    expect(result.promptBlock?.("参考图 1")).toContain("#334455");
});

test("palette persists a rendered swatch and image-mode composition is included once", async () => {
    const result = await prepare(palette);
    if ("text" in result || !result.promptBlock) throw new Error("Expected a palette reference and a prompt block");
    expect(renderPalette).toHaveBeenCalledWith(palette.data.swatches);
    expect(uploadImage).toHaveBeenCalledWith("data:image/png;base64,swatches", { workspaceId: workspace.id });
    expect(result.reference.storageKey).toBe("image:uploaded");
    const videoPrompt = appendWorkbenchAssetPrompt("My draft", result.promptBlock("图片1"));
    expect(videoPrompt).toContain("【配色约束｜图片1｜Sage】");
    const directive = formatCmfCompositionDirective();
    expect(videoPrompt).not.toContain(directive);
    const first = appendWorkbenchAssetPrompt("My draft", result.promptBlock("参考图 1"), true);
    const second = appendWorkbenchAssetPrompt(first, "Second block", true);
    expect(second).toBe(`My draft\n\n${result.promptBlock("参考图 1")}\n\nSecond block\n\n${directive}`);
    const existing = `${directive}\n\nMy additional direction`;
    expect(appendWorkbenchAssetPrompt(existing, "Second block", true)).toBe(`${existing}\n\nSecond block`);
});

test("changing workspaces before tint persistence aborts the insertion", async () => {
    tintImage.mockImplementationOnce(async () => { workspace.id = "another"; return "data:image/png;base64,tinted"; });
    await expect(prepare({ ...material, data: { ...material.data, material: { ...material.data.material, tintColor: { hex: "#334455" } } } })).rejects.toThrow("工作区已切换");
    expect(uploadImage).not.toHaveBeenCalled();
});

type Element = ReactElement<Record<string, any>>;
function elements(node: ReactNode): Element[] {
    if (Array.isArray(node)) return node.flatMap(elements);
    if (!isValidElement(node)) return [];
    const element = node as Element;
    return [element, ...elements(element.props.children)];
}

function picker(flat: boolean) {
    stateIndex = 0;
    const modal = AssetPickerModal({ open: true, flat, onClose() {}, onInsert() {} }) as Element;
    const tab: Element = modal.props.children;
    return elements((tab.type as (props: Element["props"]) => ReactNode)(tab.props));
}

const typeButtons = (nodes: Element[]) => nodes.filter((node) => node.type === "button" && "aria-pressed" in node.props);
const titles = (nodes: Element[]) => nodes.flatMap(({ props }) => props.asset ? [props.asset.title] : []);

test("flat and canvas pickers both show a separate background tab", () => {
    for (const flat of [true, false]) {
        const nodes = picker(flat);
        expect(typeButtons(nodes).map(({ props }) => props.children)).toEqual(["全部", "文本", "图片", "背景", "材质", "配色卡"]);
        expect(titles(nodes)).toEqual(["Linen", "Sage", "Room", "Brief"]);
    }
});

test("two tags match their intersection across kind switches and clear with the empty-state action", () => {
    picker(true).find((node) => node.type === Select)!.props.onChange(["natural", "seating"]);
    let nodes = picker(true);
    expect(titles(nodes)).toEqual(["Linen", "Sage"]);
    typeButtons(nodes).find(({ props }) => props.children === "材质")!.props.onClick();
    nodes = picker(true);
    expect(titles(nodes)).toEqual(["Linen"]);
    expect(nodes.find((node) => node.type === Select)?.props.value).toEqual(["natural", "seating"]);
    typeButtons(nodes).find(({ props }) => props.children === "文本")!.props.onClick();
    nodes = picker(true);
    expect(titles(nodes)).toEqual([]);
    nodes.find(({ props }) => props.children === "清除筛选")!.props.onClick();
    nodes = picker(true);
    expect(titles(nodes)).toEqual(["Linen", "Sage", "Room", "Brief"]);
    expect(nodes.find((node) => node.type === Select)?.props.value).toEqual([]);
});
