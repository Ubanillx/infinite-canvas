import i18n from "@/i18n";
import { CanvasNodeType } from "@/types/canvas";
import type { CanvasMaterialData, CanvasNodeMetadata, CanvasPaletteData } from "@/types/canvas";
import { getNodeSpec as getRegistryNodeSpec } from "@/lib/canvas/node-registry";
import { furnitureColorBook } from "@/lib/color/color-books";

type CanvasNodeSpec = {
    width: number;
    height: number;
    title: string;
    metadata?: CanvasNodeMetadata;
};

export const NODE_DEFAULT_SIZE = {
    [CanvasNodeType.Image]: { width: 340, height: 240, get title() { return i18n.t("canvas.nodeTypes.image"); } },
    [CanvasNodeType.Text]: { width: 340, height: 240, get title() { return i18n.t("canvas.nodeTypes.text"); } },
    [CanvasNodeType.Config]: { width: 340, height: 240, get title() { return i18n.t("canvas.nodeTypes.config"); } },
    [CanvasNodeType.Video]: { width: 420, height: 236, get title() { return i18n.t("canvas.nodeTypes.video"); } },
    [CanvasNodeType.Audio]: { width: 340, height: 120, get title() { return i18n.t("canvas.nodeTypes.audio"); } },
    [CanvasNodeType.Group]: { width: 760, height: 480, get title() { return i18n.t("canvas.nodeTypes.group"); } },
    [CanvasNodeType.Palette]: { width: 280, height: 220, get title() { return i18n.t("canvas.nodeTypes.palette"); } },
    [CanvasNodeType.Material]: { width: 260, height: 260, get title() { return i18n.t("canvas.nodeTypes.material"); } },
} satisfies Record<CanvasNodeType, { width: number; height: number; title: string }>;

export const defaultPalette: CanvasPaletteData = {
    swatches: ([["CMF-001", 60], ["CMF-033", 25], ["CMF-081", 15]] as const).map(([code, ratio]) => {
        const { name, nameZh, hex } = furnitureColorBook.colors.find((color) => color.code === code)!;
        return { id: code, code, name, nameZh, hex, book: furnitureColorBook.name, ratio };
    }),
};
export const defaultMaterial: CanvasMaterialData = { category: "fabric", finish: "matte", scale: "medium", dyeable: true, followUpstreamPalette: true };

export const NODE_SPECS = {
    [CanvasNodeType.Image]: {
        width: 340, height: 240, get title() { return NODE_DEFAULT_SIZE[CanvasNodeType.Image].title; },
        metadata: { content: "", status: "idle" },
    },
    [CanvasNodeType.Text]: {
        width: 340, height: 240, get title() { return NODE_DEFAULT_SIZE[CanvasNodeType.Text].title; },
        metadata: { content: "", status: "idle", fontSize: 14 },
    },
    [CanvasNodeType.Config]: {
        width: 340, height: 240, get title() { return NODE_DEFAULT_SIZE[CanvasNodeType.Config].title; },
        metadata: { content: "", status: "idle", generationMode: "image" },
    },
    [CanvasNodeType.Video]: {
        width: 420, height: 236, get title() { return NODE_DEFAULT_SIZE[CanvasNodeType.Video].title; },
        metadata: { content: "", status: "idle" },
    },
    [CanvasNodeType.Audio]: {
        width: 340, height: 120, get title() { return NODE_DEFAULT_SIZE[CanvasNodeType.Audio].title; },
        metadata: { content: "", status: "idle" },
    },
    [CanvasNodeType.Group]: {
        width: 760, height: 480, get title() { return NODE_DEFAULT_SIZE[CanvasNodeType.Group].title; },
        metadata: { status: "idle" },
    },
    [CanvasNodeType.Palette]: { ...NODE_DEFAULT_SIZE[CanvasNodeType.Palette], get title() { return NODE_DEFAULT_SIZE[CanvasNodeType.Palette].title; }, metadata: { palette: defaultPalette } },
    [CanvasNodeType.Material]: { ...NODE_DEFAULT_SIZE[CanvasNodeType.Material], get title() { return NODE_DEFAULT_SIZE[CanvasNodeType.Material].title; }, metadata: { material: defaultMaterial } },
} satisfies Record<CanvasNodeType, CanvasNodeSpec>;

// Return built-in specs directly and resolve plugin types from the registry.
export function getNodeSpec(type: string) {
    if ((Object.values(CanvasNodeType) as string[]).includes(type)) return NODE_SPECS[type as CanvasNodeType];
    const spec = getRegistryNodeSpec(type);
    return { width: spec.width, height: spec.height, title: spec.title, metadata: spec.metadata };
}
