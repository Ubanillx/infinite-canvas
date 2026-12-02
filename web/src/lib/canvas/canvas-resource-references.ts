import { imageReferenceLabel } from "@/lib/image-reference-prompt";
import i18n from "@/i18n";
import { seedanceReferenceLabel } from "@/lib/seedance-video";
import { getNodeDefinition, getNodePluginId } from "@/lib/canvas/node-registry";
import { getCanvasConnectionIndex, getCanvasNodeIndex } from "@/lib/canvas/canvas-graph-index";
import { getDataUrlByteSize, readImageMeta } from "@/lib/image-utils";
import { imageToDataUrl, previewUrlFor } from "@/services/image-storage";
import { mediaCacheKey } from "@/services/workspace-media";
import { CanvasNodeType, type CanvasConnection, type CanvasNodeData, type MaterialTintColor } from "@/types/canvas";
import { normalizeHex } from "@/lib/color/color-math";
import { formatMaterialPromptBlock, formatPalettePromptBlock } from "@/lib/color/prompt-format";
import { renderPaletteReferenceImage, tintMaterialImage } from "@/lib/color/swatch-render";

export type CanvasResourceKind = "image" | "video" | "audio" | "text";
const BUILTIN_RESOURCE_TYPES = new Set<string>(Object.values(CanvasNodeType));

// Only resource derivations may reuse these nodes; rendering and Agent snapshots need live geometry.
export function reuseCanvasResourceNodes(previous: CanvasNodeData[], nodes: CanvasNodeData[]) {
    if (previous === nodes) return previous;
    if (previous.length !== nodes.length) return nodes;
    for (let index = 0; index < nodes.length; index += 1) {
        const node = nodes[index];
        const before = previous[index];
        if (node === before) continue;
        if (node.id !== before.id || node.type !== before.type || node.title !== before.title || node.metadata !== before.metadata || !BUILTIN_RESOURCE_TYPES.has(node.type) || getNodePluginId(node.type) !== "builtin") return nodes;
    }
    return previous;
}

export type CanvasResourceReference = {
    id: string;
    nodeId: string;
    kind: CanvasResourceKind;
    label: string;
    title: string;
    previewUrl?: string;
    text?: string;
    companionText?: string;
    active: boolean;
};

export function buildNodeMentionReferences(node: CanvasNodeData, nodes: CanvasNodeData[], connections: CanvasConnection[]) {
    return labelResourceNodes(getMentionResourceNodes(node.id, nodes, connections), nodes, connections);
}

export function buildCanvasResourceReferences(nodes: CanvasNodeData[], connections: CanvasConnection[] = []) {
    return labelResourceNodes(nodes, nodes, connections);
}

export function resolveEffectiveMaterialTint(node: CanvasNodeData, nodes: CanvasNodeData[], connections: CanvasConnection[]): MaterialTintColor | undefined {
    const material = node.metadata?.material;
    if (!material?.dyeable) return;
    const byId = getCanvasNodeIndex(nodes).byId;
    const upstream = material.tintColor || material.followUpstreamPalette === false ? undefined : getCanvasConnectionIndex(connections).incoming.get(node.id)
        ?.map(({ fromNodeId }) => byId.get(fromNodeId)).find((source) => source?.type === CanvasNodeType.Palette && source.metadata?.palette?.swatches.length);
    const tint = material.tintColor || upstream?.metadata?.palette?.swatches[0];
    if (tint && normalizeHex(tint.hex)) return tint;
}

export async function resolveCanvasReferenceImages(references: CanvasResourceReference[], nodes: CanvasNodeData[], connections: CanvasConnection[] = []) {
    const nodesById = getCanvasNodeIndex(nodes).byId;
    return Promise.all(references.filter((reference) => reference.kind === "image").map(async (reference) => {
        const node = nodesById.get(reference.nodeId);
        if (!node) throw new Error(i18n.t("agent.composer.mentions.resourceMissing", { title: reference.title }));
        const metadata = node.metadata;
        const tint = node.type === CanvasNodeType.Material ? resolveEffectiveMaterialTint(node, nodes, connections) : undefined;
        const cacheKey = metadata?.storageKey ? mediaCacheKey(metadata.storageKey) : undefined;
        const palette = node.type === CanvasNodeType.Palette ? metadata?.palette : undefined;
        const materialSource = node.type === CanvasNodeType.Material ? metadata?.content : reference.previewUrl;
        const raw = palette ? renderPaletteReferenceImage(palette.swatches) : await imageToDataUrl({ storageKey: metadata?.storageKey, url: tint && metadata?.storageKey ? undefined : materialSource });
        const dataUrl = tint ? await tintMaterialImage(raw, tint.hex, cacheKey) : raw;
        if (!dataUrl.startsWith("data:image/")) throw new Error(i18n.t("agent.composer.mentions.imageReadFailed", { title: reference.title }));
        const meta = !tint && !palette && metadata?.naturalWidth && metadata.naturalHeight
            ? { width: metadata.naturalWidth, height: metadata.naturalHeight, mimeType: metadata.mimeType || dataUrl.match(/^data:([^;]+)/)?.[1] || "image/png" }
            : await readImageMeta(dataUrl);
        return {
            id: `canvas:${node.id}`,
            name: reference.title,
            type: meta.mimeType,
            size: (!tint && !palette && metadata?.bytes) || getDataUrlByteSize(dataUrl),
            width: meta.width,
            height: meta.height,
            url: tint || palette ? dataUrl : reference.previewUrl || dataUrl,
            dataUrl,
        };
    }));
}

export function getMentionResourceNodes(nodeId: string, nodes: CanvasNodeData[], connections: CanvasConnection[]) {
    const configInputs = expandGroupResourceNodes(getConnectedConfigInputNodes(nodeId, nodes, connections), nodes);
    if (configInputs.length) return configInputs;
    const ownInputs = expandGroupResourceNodes(getContextInputNodes(nodeId, nodes, connections), nodes);
    if (ownInputs.length) return ownInputs;
    const node = getCanvasNodeIndex(nodes).byId.get(nodeId);
    return node && isResourceNode(node) ? [node] : [];
}

export function getGenerationResourceNodes(nodeId: string, nodes: CanvasNodeData[], connections: CanvasConnection[]) {
    const configInputs = getConnectedConfigInputNodes(nodeId, nodes, connections);
    if (configInputs.length) return configInputs;
    const ownInputs = getContextInputNodes(nodeId, nodes, connections);
    if (ownInputs.length) return ownInputs;
    return [];
}

function getContextInputNodes(nodeId: string, nodes: CanvasNodeData[], connections: CanvasConnection[]) {
    const nodeById = getCanvasNodeIndex(nodes).byId;
    return (getCanvasConnectionIndex(connections).incoming.get(nodeId) || [])
        .map((connection) => nodeById.get(connection.fromNodeId))
        .filter((node): node is CanvasNodeData => Boolean(node && isCanvasReferenceNode(node, nodes)));
}

function getConnectedConfigInputNodes(nodeId: string, nodes: CanvasNodeData[], connections: CanvasConnection[]) {
    const nodeById = getCanvasNodeIndex(nodes).byId;
    const configConnection = getCanvasConnectionIndex(connections).outgoing.get(nodeId)?.find((connection) => nodeById.get(connection.toNodeId)?.type === CanvasNodeType.Config);
    if (!configConnection) return [];
    return getContextInputNodes(configConnection.toNodeId, nodes, connections).filter((node) => node.id !== nodeId);
}

function hasGroupResources(node: CanvasNodeData, nodes: CanvasNodeData[]) {
    return node.type === CanvasNodeType.Group && getGroupResourceNodes(node.id, nodes).length > 0;
}

export function isCanvasReferenceNode(node: CanvasNodeData, nodes: CanvasNodeData[]) {
    return isResourceNode(node) || hasGroupResources(node, nodes);
}

function expandGroupResourceNodes(inputNodes: CanvasNodeData[], nodes: CanvasNodeData[]) {
    const resources = inputNodes.flatMap((node) => (node.type === CanvasNodeType.Group ? getGroupResourceNodes(node.id, nodes) : [node]));
    return [...new Map(resources.map((node) => [node.id, node])).values()];
}

export function getGroupResourceNodes(groupId: string, nodes: CanvasNodeData[]) {
    return (getCanvasNodeIndex(nodes).byGroup.get(groupId) || []).filter(isResourceNode);
}

export function formatNodeCompanionText(node: CanvasNodeData, label: string, kind: CanvasResourceKind, allNodes: CanvasNodeData[], connections: CanvasConnection[]) {
    const palette = node.type === CanvasNodeType.Palette ? node.metadata?.palette : undefined;
    const material = node.type === CanvasNodeType.Material ? node.metadata?.material : undefined;
    if (palette) return formatPalettePromptBlock(label, node.title, palette);
    if (material) return formatMaterialPromptBlock(kind === "image" ? label : "", node.title, material, resolveEffectiveMaterialTint(node, allNodes, connections));
    return undefined;
}

function labelResourceNodes(nodes: CanvasNodeData[], allNodes: CanvasNodeData[], connections: CanvasConnection[]) {
    const counts: Record<CanvasResourceKind, number> = { image: 0, video: 0, audio: 0, text: 0 };
    return nodes.flatMap((node): CanvasResourceReference[] => {
        const kind = resourceKind(node);
        if (!kind) return [];
        const resource = getNodeDefinition(node.type)?.resource?.(node);
        const index = counts[kind]++;
        const label = labelForKind(kind, index);
        const palette = node.type === CanvasNodeType.Palette ? node.metadata?.palette : undefined;
        const material = node.type === CanvasNodeType.Material ? node.metadata?.material : undefined;
        const content = node.metadata?.content;
        const previewUrl = material ? previewUrlFor(node.metadata?.storageKey) || (content === node.metadata?.storageKey ? undefined : content) : content || resource?.url;
        const companionText = formatNodeCompanionText(node, label, kind, allNodes, connections);
        return [
            {
                id: node.id,
                nodeId: node.id,
                kind,
                label,
                title: node.title || label,
                previewUrl: palette ? renderPaletteReferenceImage(palette.swatches) : previewUrl,
                text: kind === "text" && companionText ? companionText : resourceText(node),
                companionText,
                active: true,
            },
        ];
    });
}

function labelForKind(kind: CanvasResourceKind, index: number) {
    if (kind === "image") return imageReferenceLabel(index);
    if (kind === "video") return seedanceReferenceLabel("video", index);
    if (kind === "audio") return seedanceReferenceLabel("audio", index);
    return i18n.t("canvas.composer.resources.text", { index: index + 1 });
}

function isResourceNode(node: CanvasNodeData) {
    return Boolean(resourceKind(node));
}

function resourceText(node: CanvasNodeData): string | undefined {
    if (node.type === CanvasNodeType.Text) return node.metadata?.content || node.metadata?.prompt;
    const resource = getNodeDefinition(node.type)?.resource?.(node);
    return resource?.kind === "text" ? resource.text : undefined;
}

function resourceKind(node: CanvasNodeData): CanvasResourceKind | null {
    if (node.type === CanvasNodeType.Palette && node.metadata?.palette?.swatches.length) return "image";
    if (node.type === CanvasNodeType.Material && node.metadata?.material) return node.metadata.content || node.metadata.storageKey ? "image" : "text";
    if (node.type === CanvasNodeType.Image && node.metadata?.content) return "image";
    if (node.type === CanvasNodeType.Video && node.metadata?.content) return "video";
    if (node.type === CanvasNodeType.Audio && node.metadata?.content) return "audio";
    if (node.type === CanvasNodeType.Text && (node.metadata?.content || node.metadata?.prompt)) return "text";
    // Plugin nodes declare their input eligibility through definition.resource.
    return getNodeDefinition(node.type)?.resource?.(node)?.kind || null;
}
