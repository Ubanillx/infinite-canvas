import type { AiTextMessage } from "@/services/api/image";
import i18n from "@/i18n";
import { imageReferenceLabel } from "@/lib/image-reference-prompt";
import { formatBackgroundPromptBlock } from "@/lib/assets/backgrounds";
import { seedanceReferenceLabel } from "@/lib/seedance-video";
import type { ReferenceImage } from "@/types/image";
import type { ReferenceAudio, ReferenceVideo } from "@/types/media";
import { CanvasNodeType, type CanvasConnection, type CanvasGenerationMode, type CanvasNodeData, type PaletteSwatch } from "@/types/canvas";
import { getGenerationResourceNodes, getGroupResourceNodes, resolveEffectiveMaterialTint } from "@/lib/canvas/canvas-resource-references";
import { getNodeDefinition } from "@/lib/canvas/node-registry";
import { formatCmfCompositionDirective, formatMaterialPromptBlock, formatPalettePromptBlock } from "@/lib/color/prompt-format";
import { renderPaletteReferenceImage, tintMaterialImage } from "@/lib/color/swatch-render";
import { mediaCacheKey, resolvedMediaUrl } from "@/services/workspace-media";

export type NodeGenerationContext = {
    prompt: string;
    referenceImages: ReferenceImage[];
    referenceVideos: ReferenceVideo[];
    referenceAudios: ReferenceAudio[];
    textCount: number;
    imageCount: number;
    videoCount: number;
    audioCount: number;
    materialTints?: Map<string, string>;
    paletteImageIds?: Set<string>;
};

type NodeGenerationResourceInput = {
    nodeId: string;
    type: "text" | "image" | "video" | "audio";
    title: string;
    text?: string;
    image?: ReferenceImage;
    video?: ReferenceVideo;
    audio?: ReferenceAudio;
    companionText?: (label: string) => string;
    isBackground?: boolean;
    materialTintHex?: string;
    swatches?: PaletteSwatch[];
};

type NodeGenerationGroupInput = {
    nodeId: string;
    type: "group";
    title: string;
    children: NodeGenerationResourceInput[];
};

export type NodeGenerationInput = NodeGenerationResourceInput | NodeGenerationGroupInput;

export function buildNodeGenerationContext(nodeId: string, nodes: CanvasNodeData[], connections: CanvasConnection[], prompt: string, imageLabelOffset = 0, mode: CanvasGenerationMode = "image"): NodeGenerationContext {
    const inputs = buildNodeGenerationInputs(nodeId, nodes, connections);
    const sourceNode = nodes.find((node) => node.id === nodeId);
    if (sourceNode?.type === CanvasNodeType.Config && Boolean(sourceNode.metadata?.composerContent?.trim())) {
        return buildComposerGenerationContext(inputs, prompt, mode);
    }

    return buildDirectGenerationContext(flattenGenerationInputs(inputs), prompt, imageLabelOffset, mode);
}

function normalizeCompanionLabels(value: string) {
    return value.replace(/(?:图片|图|文本)\d+|(?:Image|Text)\s+\d+/g, "#REF#");
}

function hasCompanionBlock(prompt: string, block: string) {
    return prompt.includes(block) || normalizeCompanionLabels(prompt).includes(normalizeCompanionLabels(block));
}

function buildDirectGenerationContext(resourceInputs: NodeGenerationResourceInput[], prompt: string, imageLabelOffset: number, mode: CanvasGenerationMode): NodeGenerationContext {
    let textIndex = 0;
    const upstreamText = resourceInputs.flatMap((input) => {
        if (!input.text) return [];
        const block = textBlock(generationLabel("text", textIndex++), input.text);
        return input.companionText && hasCompanionBlock(prompt, block) ? [] : [block];
    }).join("\n\n");
    const referenceImages = resourceInputs.map((input) => input.image).filter((image): image is ReferenceImage => Boolean(image));
    const companionTextBlocks = resourceInputs.filter((input) => input.image).flatMap((input, index) =>
        input.companionText ? [input.companionText(generationLabel("image", index + imageLabelOffset))] : []);
    if (mode === "image" && resourceInputs.some((input) => input.companionText && !input.isBackground)) companionTextBlocks.push(formatCmfCompositionDirective());
    const referenceVideos = resourceInputs.map((input) => input.video).filter((video): video is ReferenceVideo => Boolean(video));
    const referenceAudios = resourceInputs.map((input) => input.audio).filter((audio): audio is ReferenceAudio => Boolean(audio));

    return {
        prompt: [prompt, upstreamText, ...companionTextBlocks.filter((block) => !hasCompanionBlock(prompt, block))].filter(Boolean).join("\n\n"),
        referenceImages,
        materialTints: collectMaterialTints(resourceInputs),
        paletteImageIds: collectPaletteImages(resourceInputs),
        referenceVideos,
        referenceAudios,
        textCount: resourceInputs.filter((input) => input.type === "text").length,
        imageCount: referenceImages.length,
        videoCount: referenceVideos.length,
        audioCount: referenceAudios.length,
    };
}

function buildComposerGenerationContext(inputs: NodeGenerationInput[], prompt: string, mode: CanvasGenerationMode): NodeGenerationContext {
    const inputByNodeId = new Map(inputs.map((input) => [input.nodeId, input]));
    const selectedInputs: NodeGenerationResourceInput[] = [];
    const labelByNodeId = new Map<string, string>();
    const textBlocks: string[] = [];
    const counts = { image: 0, video: 0, audio: 0, text: 0 };
    let hasCmfCompanion = false;
    let lastIndex = 0;
    let nextPrompt = "";

    for (const match of prompt.matchAll(/@\[node:([^\]]+)\]/g)) {
        if (match.index === undefined) continue;
        nextPrompt += prompt.slice(lastIndex, match.index);
        const input = inputByNodeId.get(match[1]);
        if (input) {
            const labels = flattenGenerationInputs([input]).map((resource) => {
                let label = labelByNodeId.get(resource.nodeId);
                if (!label) {
                    label = generationLabel(resource.type, counts[resource.type]++);
                    labelByNodeId.set(resource.nodeId, label);
                    if (resource.companionText && !resource.isBackground) hasCmfCompanion = true;
                    if (resource.type !== "text") selectedInputs.push(resource);
                    const block = resource.type === "text" ? textBlock(label, resource.text || "") : resource.companionText?.(label);
                    if (block && (!resource.companionText || !hasCompanionBlock(prompt, block))) textBlocks.push(block);
                }
                return resource.type === "text" ? `【${label}】` : label;
            });
            nextPrompt += labels.join("、");
        }
        lastIndex = match.index + match[0].length;
    }

    // A background needs its connected product images. Explicit mentions still select and order resources.
    if (!lastIndex) {
        const connected = flattenGenerationInputs(inputs);
        const hasBackground = connected.some((input) => input.isBackground);
        return buildDirectGenerationContext(connected.filter((input) => input.companionText || (hasBackground && input.image)), prompt, 0, mode);
    }
    nextPrompt += prompt.slice(lastIndex);
    if (mode === "image" && hasCmfCompanion) {
        const directive = formatCmfCompositionDirective();
        if (!prompt.includes(directive)) textBlocks.push(directive);
    }
    if (textBlocks.length) nextPrompt = `${nextPrompt.trim()}\n\n${textBlocks.join("\n\n")}`;
    const referenceImages = selectedInputs.map((input) => input.image).filter((image): image is ReferenceImage => Boolean(image));
    const referenceVideos = selectedInputs.map((input) => input.video).filter((video): video is ReferenceVideo => Boolean(video));
    const referenceAudios = selectedInputs.map((input) => input.audio).filter((audio): audio is ReferenceAudio => Boolean(audio));

    return {
        prompt: nextPrompt,
        referenceImages,
        materialTints: collectMaterialTints(selectedInputs),
        paletteImageIds: collectPaletteImages(selectedInputs),
        referenceVideos,
        referenceAudios,
        textCount: counts.text,
        imageCount: referenceImages.length,
        videoCount: referenceVideos.length,
        audioCount: referenceAudios.length,
    };
}

function collectMaterialTints(inputs: NodeGenerationResourceInput[]) {
    const tints = inputs.flatMap((input) => input.materialTintHex ? [[input.nodeId, input.materialTintHex] as const] : []);
    return tints.length ? new Map(tints) : undefined;
}

function collectPaletteImages(inputs: NodeGenerationResourceInput[]) {
    const ids = inputs.flatMap((input) => input.swatches ? [input.nodeId] : []);
    return ids.length ? new Set(ids) : undefined;
}

export function buildNodeGenerationInputs(nodeId: string, nodes: CanvasNodeData[], connections: CanvasConnection[], previewOnly = false): NodeGenerationInput[] {
    const read = (node: CanvasNodeData) => readNodeGenerationResource(node, nodes, connections, previewOnly);
    return getGenerationResourceNodes(nodeId, nodes, connections).flatMap((node): NodeGenerationInput[] => {
        if (node.type === CanvasNodeType.Group) {
            const children = getGroupResourceNodes(node.id, nodes).flatMap(read);
            return children.length ? [{ nodeId: node.id, type: "group", title: node.title, children }] : [];
        }
        return read(node);
    });
}

function flattenGenerationInputs(inputs: NodeGenerationInput[]) {
    const resources = inputs.flatMap((input) => (input.type === "group" ? input.children : [input]));
    return [...new Map(resources.map((input) => [input.nodeId, input])).values()];
}

function readNodeGenerationResource(node: CanvasNodeData, nodes: CanvasNodeData[], connections: CanvasConnection[], previewOnly: boolean): NodeGenerationResourceInput[] {
    const base = { nodeId: node.id, title: node.title };
    const palette = node.type === CanvasNodeType.Palette ? node.metadata?.palette : undefined;
    if (palette?.swatches.length) return [{ ...base, type: "image", swatches: palette.swatches,
        image: { id: node.id, name: `${node.title || node.id}.png`, type: "image/png", dataUrl: previewOnly ? "" : renderPaletteReferenceImage(palette.swatches), storageKey: undefined },
        companionText: (label) => formatPalettePromptBlock(label, node.title, palette),
    }];
    const metadata = node.metadata;
    if (node.type === CanvasNodeType.Material && metadata?.material) {
        const material = metadata.material;
        const tint = resolveEffectiveMaterialTint(node, nodes, connections);
        if (!metadata.content && !metadata.storageKey) {
            const text = formatMaterialPromptBlock("", node.title, material, tint);
            return [{ ...base, type: "text", text, companionText: () => text }];
        }
        return [{ ...base, type: "image", materialTintHex: tint?.hex,
            image: { id: node.id, name: `${node.title || node.id}.png`, type: metadata.mimeType || "image/png", dataUrl: resolvedMediaUrl(metadata.content, metadata.storageKey) || "", storageKey: metadata.storageKey },
            companionText: (label) => formatMaterialPromptBlock(label, node.title, material, tint),
        }];
    }
    const image = readReferenceImage(node);
    const scene = metadata?.backgroundReference;
    if (image && scene) return [{ ...base, type: "image", image, isBackground: true,
        companionText: (label) => formatBackgroundPromptBlock(label, node.title, scene.placement),
    }];
    if (image) return [{ nodeId: node.id, type: "image", title: node.title, image }];
    const video = readReferenceVideo(node);
    if (video) return [{ nodeId: node.id, type: "video", title: node.title, video }];
    const audio = readReferenceAudio(node);
    if (audio) return [{ nodeId: node.id, type: "audio", title: node.title, audio }];
    const resource = getNodeDefinition(node.type)?.resource?.(node);
    if (resource?.kind === "image" && resource.url) return [{ nodeId: node.id, type: "image", title: node.title, image: { id: node.id, name: `${node.title || node.id}.png`, type: node.metadata?.mimeType || "image/png", dataUrl: resolvedMediaUrl(resource.url, node.metadata?.storageKey) || "", storageKey: node.metadata?.storageKey } }];
    if (resource?.kind === "video" && resource.url) return [{ nodeId: node.id, type: "video", title: node.title, video: { id: node.id, name: `${node.title || node.id}.mp4`, type: node.metadata?.mimeType || "video/mp4", url: resource.url, storageKey: node.metadata?.storageKey } }];
    if (resource?.kind === "audio" && resource.url) return [{ nodeId: node.id, type: "audio", title: node.title, audio: { id: node.id, name: `${node.title || node.id}.mp3`, type: node.metadata?.mimeType || "audio/mpeg", url: resource.url, storageKey: node.metadata?.storageKey } }];
    if (resource?.kind === "text" && resource.text) return [{ nodeId: node.id, type: "text", title: node.title, text: resource.text }];
    const text = readNodeTextInput(node);
    return text ? [{ nodeId: node.id, type: "text", title: node.title, text }] : [];
}

export function buildNodeResponseMessages(context: NodeGenerationContext): AiTextMessage[] {
    if (!context.referenceImages.length) {
        return [{ role: "user", content: context.prompt }];
    }

    return [
        {
            role: "user",
            content: [{ type: "text" as const, text: context.prompt }, ...context.referenceImages.map((image) => ({ type: "image_url" as const, image_url: { url: image.dataUrl } }))],
        },
    ];
}

export async function hydrateNodeGenerationContext(context: NodeGenerationContext) {
    const { imageToDataUrl } = await import("@/services/image-storage");
    const { materialTints, paletteImageIds: _paletteImageIds, ...result } = context;
    return { ...result, referenceImages: await Promise.all(context.referenceImages.map(async (image) => {
        const tint = materialTints?.get(image.id);
        const cacheKey = image.storageKey ? mediaCacheKey(image.storageKey) : undefined;
        const dataUrl = await imageToDataUrl(tint && image.storageKey ? { storageKey: image.storageKey } : image);
        if (!tint) return { ...image, dataUrl };
        return { ...image, type: "image/png", dataUrl: await tintMaterialImage(dataUrl, tint, cacheKey), storageKey: undefined, url: undefined };
    })) };
}

function readNodeTextInput(node: CanvasNodeData) {
    if (node.type === CanvasNodeType.Text) return node.metadata?.content || node.metadata?.prompt || "";
    return node.metadata?.prompt || "";
}

function textBlock(label: string, text: string) {
    return `【${label}】\n${text}`;
}

function generationLabel(type: NodeGenerationResourceInput["type"], index: number) {
    if (type === "image") return imageReferenceLabel(index);
    if (type === "video") return seedanceReferenceLabel("video", index);
    if (type === "audio") return seedanceReferenceLabel("audio", index);
    return i18n.t("canvas.composer.resources.text", { index: index + 1 });
}

function readReferenceImage(node: CanvasNodeData): ReferenceImage | null {
    if (node.type !== CanvasNodeType.Image || !node.metadata?.content) return null;
    return {
        id: node.id,
        name: `${node.title || node.id}.png`,
        type: node.metadata.mimeType || "image/png",
        dataUrl: resolvedMediaUrl(node.metadata.content, node.metadata.storageKey) || "",
        storageKey: node.metadata.storageKey,
    };
}

function readReferenceVideo(node: CanvasNodeData): ReferenceVideo | null {
    if (node.type !== CanvasNodeType.Video || !node.metadata?.content) return null;
    return {
        id: node.id,
        name: `${node.title || node.id}.mp4`,
        type: node.metadata.mimeType || "video/mp4",
        url: node.metadata.content,
        storageKey: node.metadata.storageKey,
        bytes: node.metadata.bytes,
        width: node.metadata.naturalWidth,
        height: node.metadata.naturalHeight,
        durationMs: node.metadata.durationMs,
    };
}

function readReferenceAudio(node: CanvasNodeData): ReferenceAudio | null {
    if (node.type !== CanvasNodeType.Audio || !node.metadata?.content) return null;
    return {
        id: node.id,
        name: `${node.title || node.id}.mp3`,
        type: node.metadata.mimeType || "audio/mpeg",
        url: node.metadata.content,
        storageKey: node.metadata.storageKey,
        durationMs: node.metadata.durationMs,
    };
}
