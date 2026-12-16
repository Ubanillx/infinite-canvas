import { FileText, Image as ImageIcon, Music2, Palette, Plus, Puzzle, SwatchBook, Video, X } from "lucide-react";
import { Popover } from "antd";
import { useSyncExternalStore } from "react";
import { useTranslation } from "react-i18next";

import { canvasThemes } from "@/lib/canvas-theme";
import { getNodeDefinition } from "@/lib/canvas/node-registry";
import type { CanvasPanelReference } from "@/lib/canvas/canvas-resource-references";
import { getImagePreviewRevision, previewUrlFor, subscribeImagePreviews } from "@/services/image-storage";
import { resolvedMediaUrl } from "@/services/workspace-media";
import { useThemeStore } from "@/stores/use-theme-store";
import { CanvasNodeType, type CanvasNodeData, type MaterialTintColor } from "@/types/canvas";
import { MaterialDetails, PaletteDetails, PaletteStrip, useMaterialPreview } from "./nodes/palette-material-nodes";

type CanvasNodeReferenceBarProps = {
    nodeId: string;
    sourceImage?: CanvasNodeData | null;
    references: CanvasPanelReference[];
    materialTints?: ReadonlyMap<string, MaterialTintColor>;
    onDisconnect?: (fromNodeId: string, toNodeId: string) => void;
    onStartSelection?: (nodeId: string) => void;
};

export function CanvasNodeReferenceBar({ nodeId, sourceImage, references, materialTints, onDisconnect, onStartSelection }: CanvasNodeReferenceBarProps) {
    const { t } = useTranslation();
    const theme = canvasThemes[useThemeStore((state) => state.theme)];
    return (
        <div className="mb-2">
            <div className="mb-1.5 text-[11px] font-medium" style={{ color: theme.node.muted }}>{t("canvas.references.title")}</div>
            <div className="thin-scrollbar flex min-h-12 gap-2 overflow-x-auto pb-1">
                {sourceImage && <ReferenceItem node={sourceImage} />}
                {references.map(({ node, fromNodeId, toNodeId }) => (
                    <ReferenceItem key={[toNodeId, fromNodeId, node.id].join(":")} node={node} tint={materialTints?.get(node.id)} onRemove={() => onDisconnect?.(fromNodeId, toNodeId)} />
                ))}
                <button type="button" className="grid size-12 shrink-0 place-items-center rounded-xl border bg-transparent transition hover:opacity-70" style={{ borderColor: theme.toolbar.border, color: theme.node.muted }} title={t("canvas.references.select")} onClick={() => onStartSelection?.(nodeId)}>
                    <Plus className="size-4" />
                </button>
            </div>
        </div>
    );
}

function ReferenceItem({ node, tint, onRemove }: { node: CanvasNodeData; tint?: MaterialTintColor; onRemove?: () => void }) {
    const { t } = useTranslation();
    const theme = canvasThemes[useThemeStore((state) => state.theme)];
    useSyncExternalStore(subscribeImagePreviews, getImagePreviewRevision);
    const resource = getNodeDefinition(node.type)?.resource?.(node);
    const isMaterial = node.type === CanvasNodeType.Material;
    const palette = node.type === CanvasNodeType.Palette ? node.metadata?.palette : undefined;
    const { content: source, storageKey } = node.metadata || {};
    const rawContent = resolvedMediaUrl(source, storageKey) || resolvedMediaUrl(resource?.url, storageKey);
    const materialUrl = useMaterialPreview(isMaterial ? rawContent : undefined, isMaterial ? storageKey : undefined, tint?.hex);
    const content = isMaterial ? materialUrl : rawContent;
    const thumbnail = (tint ? undefined : previewUrlFor(storageKey)) || content;
    const Icon = isMaterial ? SwatchBook : palette ? Palette : resource?.kind === "image" || node.type === CanvasNodeType.Image ? ImageIcon : resource?.kind === "video" || node.type === CanvasNodeType.Video ? Video : resource?.kind === "audio" || node.type === CanvasNodeType.Audio ? Music2 : resource?.kind === "text" || node.type === CanvasNodeType.Text ? FileText : Puzzle;
    return (
        <Popover placement="topLeft" mouseEnterDelay={0.15} trigger={["hover", "focus", "click"]} content={<ReferencePreview node={node} content={content} tint={tint} />}>
            <div tabIndex={0} aria-label={node.title} className="group relative grid size-12 shrink-0 place-items-center rounded-xl border" style={{ background: isMaterial || palette ? "transparent" : theme.toolbar.activeBg, borderColor: theme.toolbar.border }}>
                <span className="grid size-full place-items-center overflow-hidden rounded-[inherit]">
                    {palette?.swatches.length ? <PaletteStrip swatches={palette.swatches} className="size-full" /> : (isMaterial || resource?.kind === "image" || node.type === CanvasNodeType.Image) && thumbnail ? <img src={thumbnail} alt="" className="size-full object-cover" /> : (resource?.kind === "video" || node.type === CanvasNodeType.Video) && content ? <video src={content} className="size-full object-cover" muted /> : <Icon className="size-4 opacity-65" />}
                </span>
                {onRemove && (
                    <button type="button" className="absolute right-0 top-0 grid size-5 place-items-center rounded-full border shadow-sm transition-opacity group-hover:opacity-100 focus-visible:opacity-100 [@media(hover:hover)]:opacity-0" style={{ background: theme.toolbar.panel, borderColor: theme.toolbar.border }} aria-label={t("canvas.references.disconnect")} title={t("canvas.references.disconnect")} onMouseDown={(event) => event.stopPropagation()} onClick={(event) => { event.stopPropagation(); onRemove(); }}><X className="size-3" /></button>
                )}
            </div>
        </Popover>
    );
}

function ReferencePreview({ node, content, tint }: { node: CanvasNodeData; content?: string; tint?: MaterialTintColor }) {
    const { t } = useTranslation();
    const resource = getNodeDefinition(node.type)?.resource?.(node);
    if (node.type === CanvasNodeType.Palette && node.metadata?.palette) return <div className="max-h-60 w-64 space-y-2 overflow-auto"><PaletteStrip swatches={node.metadata.palette.swatches} className="h-12 rounded" /><PaletteDetails palette={node.metadata.palette} /></div>;
    if (node.type === CanvasNodeType.Material && node.metadata?.material) return <div className="w-64 space-y-2">
        {content ? <img src={content} alt={node.title} className="max-h-48 w-full rounded-lg object-contain" /> : null}
        <MaterialDetails material={node.metadata.material} tint={tint} />
        {node.metadata.material.promptHint ? <p className="max-h-24 overflow-auto whitespace-pre-wrap text-xs">{node.metadata.material.promptHint}</p> : null}
    </div>;
    if ((resource?.kind === "image" || node.type === CanvasNodeType.Image) && content) return <img src={content} alt={node.title} className="max-h-52 w-72 rounded-lg object-contain" />;
    if ((resource?.kind === "video" || node.type === CanvasNodeType.Video) && content) return <video src={content} className="max-h-52 w-72 rounded-lg" muted controls />;
    if ((resource?.kind === "audio" || node.type === CanvasNodeType.Audio) && content) return <audio src={content} className="w-72" controls />;
    return <div className="max-h-52 w-72 overflow-auto whitespace-pre-wrap text-sm">{resource?.text || node.metadata?.content || node.metadata?.prompt || node.title || t("canvas.references.empty")}</div>;
}
