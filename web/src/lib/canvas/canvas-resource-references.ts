import { imageReferenceLabel } from "@/lib/image-reference-prompt";
import { formatBackgroundPromptBlock } from "@/lib/assets/backgrounds";
import i18n from "@/i18n";
import { seedanceReferenceLabel } from "@/lib/seedance-video";
import { getNodeDefinition, getNodePluginId } from "@/lib/canvas/node-registry";
import { getCanvasConnectionIndex, getCanvasNodeIndex } from "@/lib/canvas/canvas-graph-index";
import { canvasTaskMediaUrl } from "@/lib/canvas/canvas-generation-tasks";
import { getActiveWorkspace } from "@/lib/workspace";
import { getDataUrlByteSize, readImageMeta } from "@/lib/image-utils";
import { imageToDataUrl, previewUrlFor } from "@/services/image-storage";
import { mediaCacheKey, resolvedMediaUrl } from "@/services/workspace-media";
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
    nodeType?: CanvasNodeData["type"];
    attachImage?: boolean;
    summary?: string;
    label: string;
    title: string;
    previewUrl?: string;
    text?: string;
    companionText?: string;
    active: boolean;
};

export function getImageEditSource(node: CanvasNodeData | undefined, overwriteExisting: boolean) {
    if (node?.type !== CanvasNodeType.Image || !node.metadata?.content) return null;
    // Only generated results skip their own image when regenerating in place.
    return overwriteExisting && node.metadata.generationType ? null : node;
}

export function buildNodeMentionReferences(node: CanvasNodeData, nodes: CanvasNodeData[], connections: CanvasConnection[], overwriteExisting = false) {
    if (node.type !== CanvasNodeType.Image || !node.metadata?.content) {
        return labelResourceNodes(getMentionResourceNodes(node.id, nodes, connections), nodes, connections);
    }
    const references = getGenerationResourceNodes(node.id, nodes, connections);
    const source = getImageEditSource(node, overwriteExisting);
    if (source) references.unshift(source);
    return labelResourceNodes(references, nodes, connections);
}

export function buildCanvasResourceReferences(nodes: CanvasNodeData[], connections: CanvasConnection[] = []) {
    return labelResourceNodes(nodes, nodes, connections);
}

export function agentCanvasNodeTypeLabel(type: CanvasNodeData["type"]) {
    return BUILTIN_RESOURCE_TYPES.has(type) ? i18n.t(`canvas.nodeTypes.${type}`) : getNodeDefinition(type)?.title || type;
}

export function buildAgentCanvasReferences(nodes: CanvasNodeData[], connections?: CanvasConnection[], existingReferences?: CanvasResourceReference[]) {
    return buildAgentCanvasReferencesForNodes(nodes, nodes, connections, existingReferences);
}

export function buildAgentCanvasReferencesForNodes(targetNodes: CanvasNodeData[], allNodes: CanvasNodeData[], connections: CanvasConnection[] = [], existingReferences: CanvasResourceReference[] = []): CanvasResourceReference[] {
    const existingLabels = new Map(existingReferences.map(({ nodeId, label }) => [nodeId, label]));
    const usedLabels = new Set(existingLabels.values());
    const targets = [...new Map(targetNodes.map((node) => [node.id, node])).values()];
    for (const node of targetNodes === allNodes ? allNodes : [...allNodes, ...targets]) {
        if (existingLabels.has(node.id)) continue;
        const customTitle = node.title.replace(/@/g, "").replace(/\s+/g, " ").trim();
        const typeLabel = agentCanvasNodeTypeLabel(node.type);
        const base = shortReferenceText(customTitle || typeLabel, 18);
        const numbered = !customTitle || customTitle === typeLabel;
        let label = numbered ? `${base}1` : base;
        for (let number = 2; usedLabels.has(label); number += 1) label = numbered ? `${base}${number}` : `${base} #${number}`;
        usedLabels.add(label);
        existingLabels.set(node.id, label);
    }
    return targets.map((node) => describeAgentNode(node, existingLabels.get(node.id)!, allNodes, connections));
}

function shortReferenceText(value: string, limit: number) {
    const chars = Array.from(value.replace(/\s+/g, " ").trim());
    return chars.length > limit ? `${chars.slice(0, limit - 1).join("")}…` : chars.join("");
}

const mentionKey = "agent.composer.mentions";

function describeAgentNode(node: CanvasNodeData, label: string, allNodes: CanvasNodeData[], connections: CanvasConnection[]): CanvasResourceReference {
    const { id, type, metadata } = node;
    const definition = getNodeDefinition(type);
    const title = node.title.trim() || agentCanvasNodeTypeLabel(type);
    const content = metadata?.content;
    const storageKey = metadata?.storageKey;
    const prompt = metadata?.prompt || metadata?.composerContent;
    const rawUrl = resolvedMediaUrl(content, storageKey);
    const workspace = storageKey && !rawUrl ? getActiveWorkspace() : null;
    const source = rawUrl || (workspace && storageKey ? canvasTaskMediaUrl(workspace.id, storageKey) : undefined);
    const loading = metadata?.status === "loading";
    const missingMedia = () => i18n.t(`${mentionKey}.${loading ? "generating" : metadata?.status === "error" ? "generationFailed" : "emptyMedia"}`);
    const promptSummary = prompt ? i18n.t(`${mentionKey}.promptSummary`, { prompt: shortReferenceText(prompt, 180) }) : undefined;
    let kind: CanvasResourceKind = "text";
    let attachImage = false;
    let previewUrl: string | undefined;
    let text: string | undefined;
    let summary: string | undefined;

    switch (type) {
        case CanvasNodeType.Image:
            kind = "image";
            attachImage = !loading && Boolean(source || storageKey);
            previewUrl = attachImage ? previewUrlFor(storageKey) || source : undefined;
            summary = attachImage ? promptSummary : [missingMedia(), promptSummary].filter(Boolean).join(" · ");
            break;
        case CanvasNodeType.Video:
        case CanvasNodeType.Audio:
            kind = type;
            previewUrl = source;
            summary = source || storageKey ? promptSummary : [missingMedia(), promptSummary].filter(Boolean).join(" · ");
            break;
        case CanvasNodeType.Palette: {
            const swatches = metadata?.palette?.swatches;
            if (!swatches?.length) {
                summary = i18n.t(`${mentionKey}.emptyPalette`);
                break;
            }
            kind = "image";
            attachImage = true;
            previewUrl = typeof document === "undefined" ? undefined : renderPaletteReferenceImage(swatches);
            break;
        }
        case CanvasNodeType.Material:
            attachImage = Boolean(source || storageKey);
            kind = attachImage ? "image" : "text";
            previewUrl = previewUrlFor(storageKey) || source;
            break;
        case CanvasNodeType.Text:
            text = content || prompt;
            if (!text?.trim()) summary = i18n.t(`${mentionKey}.emptyText`);
            break;
        case CanvasNodeType.Config: {
            const upstream = getCanvasConnectionIndex(connections).incoming.get(id) || [];
            const size = [metadata?.size, metadata?.generationMode === "video" ? metadata.vquality : undefined].filter(Boolean).join(" / ");
            summary = [
                i18n.t(`${mentionKey}.modelSummary`, { model: metadata?.model || i18n.t(`${mentionKey}.defaultModel`) }),
                size && i18n.t(`${mentionKey}.sizeSummary`, { size }),
                promptSummary,
                i18n.t(`${mentionKey}.upstreamSummary`, { count: new Set(upstream.map(({ fromNodeId }) => fromNodeId)).size }),
            ].filter(Boolean).join(" · ");
            text = summary;
            break;
        }
        case CanvasNodeType.Group: {
            const members = getCanvasNodeIndex(allNodes).byGroup.get(id) || [];
            const count = i18n.t(`${mentionKey}.groupSummary`, { count: members.length });
            const list = members.map((member) => `${shortReferenceText(member.title || agentCanvasNodeTypeLabel(member.type), 40)} (${member.id})`);
            text = [count, ...list].join("\n");
            summary = shortReferenceText([count, ...list].join(" · "), 400);
            break;
        }
        default: {
            const resource = definition?.resource?.(node);
            kind = resource?.kind || "text";
            previewUrl = resolvedMediaUrl(resource?.url, storageKey);
            attachImage = kind === "image" && !loading && Boolean(previewUrl || storageKey);
            text = resource?.text;
            if (!resource) summary = [agentCanvasNodeTypeLabel(type), promptSummary].filter(Boolean).join(" · ");
        }
    }

    const companionText = formatNodeCompanionText(node, label, kind, allNodes, connections);
    if (type === CanvasNodeType.Material) text = companionText;
    return { id, nodeId: id, kind, nodeType: type, label, title, attachImage, previewUrl, text, summary, companionText, active: true };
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
    return Promise.all(references.filter((reference) => reference.kind === "image" && reference.attachImage !== false).map(async (reference) => {
        const node = nodesById.get(reference.nodeId);
        if (!node) throw new Error(i18n.t("agent.composer.mentions.resourceMissing", { title: reference.title }));
        const metadata = node.metadata;
        const tint = node.type === CanvasNodeType.Material ? resolveEffectiveMaterialTint(node, nodes, connections) : undefined;
        const cacheKey = metadata?.storageKey ? mediaCacheKey(metadata.storageKey) : undefined;
        const palette = node.type === CanvasNodeType.Palette ? metadata?.palette : undefined;
        const imageSource = node.type === CanvasNodeType.Material ? metadata?.content : reference.nodeType === CanvasNodeType.Image ? resolvedMediaUrl(metadata?.content, metadata?.storageKey) || reference.previewUrl : reference.previewUrl;
        const raw = palette ? renderPaletteReferenceImage(palette.swatches) : await imageToDataUrl({ storageKey: metadata?.storageKey, url: tint && metadata?.storageKey ? undefined : imageSource });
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

export type CanvasPanelReference = { node: CanvasNodeData; fromNodeId: string; toNodeId: string };

export function getPanelReferences(nodeId: string, nodes: CanvasNodeData[], connections: CanvasConnection[]) {
    const byId = getCanvasNodeIndex(nodes).byId;
    const incoming = getCanvasConnectionIndex(connections).incoming;
    const target = byId.get(nodeId);
    const imageEdit = target?.type === CanvasNodeType.Image && target.metadata?.content;
    const configId = imageEdit && getConnectedConfigId(nodeId, nodes, connections);
    const references: CanvasPanelReference[] = [];
    const seen = new Set([nodeId]);
    // Keep the original edge when a group expands into individual thumbnails.
    for (const toNodeId of configId ? [configId, nodeId] : [nodeId]) {
        for (const { fromNodeId } of incoming.get(toNodeId) || []) {
            const source = byId.get(fromNodeId);
            if (!source) continue;
            const members = source.type === CanvasNodeType.Group ? getGroupResourceNodes(source.id, nodes) : [source];
            for (const node of members) {
                if (imageEdit && (seen.has(node.id) || !isResourceNode(node))) continue;
                seen.add(node.id);
                references.push({ node, fromNodeId, toNodeId });
            }
        }
    }
    return references;
}

export function getReferenceSelectionIds(nodeId: string, nodes: CanvasNodeData[], connections: CanvasConnection[]) {
    const ids = new Set([nodeId]);
    // An edge can be hidden when all its group members are already represented.
    for (const edge of getCanvasConnectionIndex(connections).incoming.get(nodeId) || []) ids.add(edge.fromNodeId);
    for (const { node, fromNodeId } of getPanelReferences(nodeId, nodes, connections)) {
        ids.add(fromNodeId);
        ids.add(node.id);
    }
    const { byId, groups } = getCanvasNodeIndex(nodes);
    const target = byId.get(nodeId);
    if (target?.type === CanvasNodeType.Image && target.metadata?.content) {
        for (const group of groups) {
            if (getGroupResourceNodes(group.id, nodes).every((member) => ids.has(member.id))) ids.add(group.id);
        }
    }
    return ids;
}

export function getGenerationResourceNodes(nodeId: string, nodes: CanvasNodeData[], connections: CanvasConnection[]) {
    const node = getCanvasNodeIndex(nodes).byId.get(nodeId);
    if (node?.type === CanvasNodeType.Image && node.metadata?.content) {
        return getPanelReferences(nodeId, nodes, connections).map(({ node }) => node);
    }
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

function getConnectedConfigId(nodeId: string, nodes: CanvasNodeData[], connections: CanvasConnection[]) {
    const nodeById = getCanvasNodeIndex(nodes).byId;
    return getCanvasConnectionIndex(connections).outgoing.get(nodeId)?.find((connection) => nodeById.get(connection.toNodeId)?.type === CanvasNodeType.Config)?.toNodeId;
}

function getConnectedConfigInputNodes(nodeId: string, nodes: CanvasNodeData[], connections: CanvasConnection[]) {
    const configId = getConnectedConfigId(nodeId, nodes, connections);
    return configId ? getContextInputNodes(configId, nodes, connections).filter((node) => node.id !== nodeId) : [];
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
    if (node.type === CanvasNodeType.Image && node.metadata?.backgroundReference) {
        return formatBackgroundPromptBlock(label, node.title, node.metadata.backgroundReference.placement);
    }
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
