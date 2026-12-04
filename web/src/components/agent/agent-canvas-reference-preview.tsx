import { FileText, Folder, Image as ImageIcon, Layers, Music2, Palette, SlidersHorizontal, Video } from "lucide-react";
import { useTranslation } from "react-i18next";

import i18n from "@/i18n";
import { canvasThemes } from "@/lib/canvas-theme";
import { agentCanvasNodeTypeLabel } from "@/lib/canvas/canvas-resource-references";
import type { AgentCanvasReference } from "@/stores/use-agent-store";

export const canvasReferenceIcons = { image: ImageIcon, text: FileText, audio: Music2, video: Video, palette: Palette, material: Layers, config: SlidersHorizontal, group: Folder };

export function AgentCanvasReferencePreview({ reference, previewUrl, previewText, theme }: { reference: AgentCanvasReference; previewUrl?: string; previewText?: string; theme: (typeof canvasThemes)[keyof typeof canvasThemes] }) {
    const { t } = useTranslation();
    const Icon = canvasReferenceIcons[canvasReferenceIconKey(reference)];
    const detail = previewText || reference.summary;
    return (
        <div className="w-64 max-w-[75vw] space-y-2" style={{ color: theme.node.text }}>
            <div className="flex items-center justify-between gap-2 text-[11px]" style={{ color: theme.node.muted }}>
                <span className="inline-flex min-w-0 items-center gap-1 rounded border px-1.5" style={{ borderColor: theme.toolbar.border }}>
                    <Icon className="size-3 shrink-0" /><span className="truncate">{canvasReferenceKindLabel(reference)}</span>
                </span>
                <span className="shrink-0 font-mono" title={reference.nodeId}>{reference.nodeId.length > 10 ? `${reference.nodeId.slice(0, 8)}…` : reference.nodeId}</span>
            </div>
            <div className="whitespace-pre-wrap break-words text-sm font-medium">{reference.title}</div>
            {reference.kind === "image" && previewUrl ? <img src={previewUrl} alt={reference.title} className="max-h-64 w-full rounded-md object-contain" /> : null}
            {reference.kind === "video" && previewUrl ? <video src={previewUrl} controls preload="metadata" className="max-h-64 w-full rounded-md" /> : null}
            {reference.kind === "audio" && previewUrl ? <audio src={previewUrl} controls preload="metadata" className="w-full" /> : null}
            {detail ? (
                <div className="thin-scrollbar max-h-56 overflow-auto whitespace-pre-wrap break-words rounded-md border px-3 py-2 text-xs leading-5" style={{ borderColor: theme.node.stroke }}>
                    {detail}
                </div>
            ) : null}
            {!previewUrl && !detail ? <div className="py-3 text-center text-xs" style={{ color: theme.node.muted }}>{t("agent.composer.mentions.previewUnavailable")}</div> : null}
        </div>
    );
}

export function canvasReferenceIconKey({ nodeType, kind }: AgentCanvasReference) {
    return nodeType && Object.hasOwn(canvasReferenceIcons, nodeType) ? nodeType as keyof typeof canvasReferenceIcons : kind;
}

export function canvasReferenceKindLabel({ nodeType, kind }: AgentCanvasReference) {
    return nodeType ? agentCanvasNodeTypeLabel(nodeType) : i18n.t(`agent.composer.mentions.kind.${kind}`);
}
