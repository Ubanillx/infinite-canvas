import { memo, useEffect, useRef } from "react";
import { SwatchBook } from "lucide-react";
import { useTranslation } from "react-i18next";

import { useImagePreview } from "@/hooks/use-image-preview";
import { assetSummary, useAssetVisualPreview } from "@/lib/assets/asset-helpers";
import type { CanvasTheme } from "@/lib/canvas-theme";
import { fitNodeSize } from "@/lib/canvas/canvas-node-size";
import { resolveEffectiveMaterialTint } from "@/lib/canvas/canvas-resource-references";
import { paletteRatios } from "@/lib/color/swatch-render";
import type { Prompt } from "@/services/api/prompts";
import type { Asset } from "@/stores/use-asset-store";
import { CanvasNodeType, type CanvasConnection, type CanvasMaterialData, type CanvasNodeData, type CanvasPaletteData, type MaterialTintColor } from "@/types/canvas";

import { MaterialDetails, PaletteStrip, useMaterialPreview } from "./nodes/palette-material-nodes";

export type CanvasHoverPreviewTarget =
    | { kind: "node"; nodeId: string }
    | { kind: "asset"; asset: Asset }
    | { kind: "prompt"; prompt: Prompt };

export function canNodeHoverPreview(node: CanvasNodeData): boolean {
    if (node.type === CanvasNodeType.Image && Boolean(node.metadata?.content || node.metadata?.storageKey)) return true;
    if (node.type === CanvasNodeType.Video && Boolean(node.metadata?.content)) return true;
    if (node.type === CanvasNodeType.Palette && Boolean(node.metadata?.palette?.swatches.length)) return true;
    if (node.type === CanvasNodeType.Material && Boolean(node.metadata?.material || node.metadata?.content || node.metadata?.storageKey)) return true;
    if (node.type === CanvasNodeType.Text && Boolean((node.metadata?.content || node.metadata?.prompt)?.trim())) return true;
    return false;
}

type Props = {
    target: CanvasHoverPreviewTarget | null;
    nodes: CanvasNodeData[];
    connections: CanvasConnection[];
    containerSize: { width: number; height: number };
    theme: CanvasTheme;
};

export const CanvasHoverPreviewOverlay = memo(function CanvasHoverPreviewOverlay({ target, nodes, connections, containerSize, theme }: Props) {
    const activeNode = target?.kind === "node" ? nodes.find((item) => item.id === target.nodeId) || null : null;
    const resolvedTarget: CanvasHoverPreviewTarget | null =
        !target ? null : target.kind === "node" ? (activeNode && canNodeHoverPreview(activeNode) ? target : null) : target;

    const visible = Boolean(resolvedTarget);
    const retainedRef = useRef<{ target: CanvasHoverPreviewTarget; node: CanvasNodeData | null } | null>(null);
    if (resolvedTarget) {
        retainedRef.current = { target: resolvedTarget, node: activeNode };
    }
    const retained = retainedRef.current;

    return (
        <div
            data-canvas-hover-preview
            aria-hidden={!visible}
            className="pointer-events-none absolute inset-0 z-[80] flex items-center justify-center p-6 transition-opacity duration-200 ease-out"
            style={{ background: `color-mix(in srgb, ${theme.canvas.background} 76%, transparent)`, opacity: visible ? 1 : 0 }}
        >
            <div
                className="flex max-h-full max-w-full flex-col overflow-hidden rounded-2xl border transition-transform duration-200 ease-out"
                style={{ background: theme.toolbar.panel, borderColor: theme.toolbar.border, color: theme.node.text, boxShadow: "0 24px 60px rgba(0,0,0,.32)", transform: visible ? "scale(1)" : "scale(0.95)" }}
            >
                {retained ? (
                    retained.target.kind === "node" && retained.node ? (
                        <NodePreviewBody node={retained.node} nodes={nodes} connections={connections} containerSize={containerSize} theme={theme} visible={visible} />
                    ) : retained.target.kind === "asset" ? (
                        <AssetPreviewBody asset={retained.target.asset} containerSize={containerSize} theme={theme} visible={visible} />
                    ) : retained.target.kind === "prompt" ? (
                        <PromptPreviewBody prompt={retained.target.prompt} theme={theme} />
                    ) : null
                ) : null}
            </div>
        </div>
    );
});

function PreviewHeader({ title, subtitle, tags, theme }: { title: string; subtitle?: string; tags?: string[]; theme: CanvasTheme }) {
    return (
        <div className="flex flex-col gap-1 border-b px-4 py-2.5" style={{ borderColor: theme.toolbar.border }}>
            <div className="flex items-baseline gap-2">
                <span className="min-w-0 flex-1 truncate text-sm font-medium">{title}</span>
                {subtitle ? <span className="shrink-0 text-xs" style={{ color: theme.node.muted }}>{subtitle}</span> : null}
            </div>
            {tags?.length ? (
                <div className="flex flex-wrap gap-1">
                    {tags.slice(0, 6).map((tag) => (
                        <span key={tag} className="rounded px-1.5 py-0.5 text-[11px] leading-none" style={{ background: theme.toolbar.activeBg, color: theme.node.muted }}>
                            {tag}
                        </span>
                    ))}
                </div>
            ) : null}
        </div>
    );
}

function PalettePreviewContent({ title, palette, note, tags, theme }: { title: string; palette: CanvasPaletteData; note?: string; tags?: string[]; theme: CanvasTheme }) {
    const { t, i18n } = useTranslation();
    const ratios = paletteRatios(palette.swatches);
    const notes = Array.from(new Set([palette.note?.trim(), note?.trim()].filter(Boolean)));
    return (
        <div className="w-[min(520px,calc(100vw-4rem))] max-w-full">
            <PreviewHeader title={title || t("assets.kinds.palette")} subtitle={t("assets.kinds.palette")} tags={tags} theme={theme} />
            <div className="space-y-3 p-4">
                <PaletteStrip swatches={palette.swatches} className="h-36 w-full rounded-lg border" />
                <div className="space-y-1.5 text-xs">
                    {palette.swatches.map((swatch, index) => {
                        const name = i18n.language.startsWith("zh") ? swatch.nameZh || swatch.name : swatch.name || swatch.nameZh;
                        const label = [`C${index + 1}`, swatch.code, name, swatch.role].filter(Boolean).join(" · ");
                        return (
                            <div key={swatch.id} className="flex items-center gap-2.5">
                                <span className="size-3 shrink-0 rounded-full border" style={{ backgroundColor: swatch.hex, borderColor: theme.node.stroke }} />
                                <span className="min-w-0 flex-1 truncate font-medium">{label}</span>
                                <span className="shrink-0 font-mono text-[11px]" style={{ color: theme.node.muted }}>{swatch.hex}</span>
                                <span className="w-11 shrink-0 text-right tabular-nums" style={{ color: theme.node.muted }}>{`${+(ratios[index] * 100).toFixed(1)}%`}</span>
                            </div>
                        );
                    })}
                </div>
                {notes.length ? <div className="whitespace-pre-wrap break-words border-t pt-2.5 text-xs leading-relaxed" style={{ borderColor: theme.toolbar.border, color: theme.node.muted }}>{notes.join("\n")}</div> : null}
            </div>
        </div>
    );
}

function MaterialPreviewContent({
    title,
    src,
    material,
    tint,
    note,
    tags,
    theme,
}: {
    title: string;
    src?: string;
    material?: CanvasMaterialData;
    tint?: MaterialTintColor;
    note?: string;
    tags?: string[];
    theme: CanvasTheme;
}) {
    const { t } = useTranslation();
    return (
        <div className="w-[min(460px,calc(100vw-4rem))] max-w-full">
            <PreviewHeader title={title || t("assets.kinds.material")} subtitle={t("assets.kinds.material")} tags={tags} theme={theme} />
            <div className="space-y-3 p-4">
                <div className="flex aspect-[4/3] w-full items-center justify-center overflow-hidden rounded-lg border" style={{ borderColor: theme.toolbar.border, background: theme.node.panel }}>
                    {src ? <img src={src} alt={title} className="size-full object-cover" /> : <SwatchBook className="size-8 opacity-45" />}
                </div>
                {material ? <MaterialDetails material={material} tint={tint} /> : null}
                {material?.promptHint ? <div className="whitespace-pre-wrap break-words text-xs leading-relaxed" style={{ color: theme.node.muted }}>{material.promptHint}</div> : null}
                {note?.trim() ? <div className="whitespace-pre-wrap break-words border-t pt-2 text-xs leading-relaxed" style={{ borderColor: theme.toolbar.border, color: theme.node.muted }}>{note.trim()}</div> : null}
            </div>
        </div>
    );
}

function TextPreviewContent({ title, content, subtitle, tags, note, theme }: { title: string; content: string; subtitle?: string; tags?: string[]; note?: string; theme: CanvasTheme }) {
    return (
        <div className="w-[min(520px,calc(100vw-4rem))] max-w-full">
            <PreviewHeader title={title} subtitle={subtitle} tags={tags} theme={theme} />
            <div className="max-h-[58vh] overflow-hidden p-4">
                <div className="line-clamp-[16] whitespace-pre-wrap break-words text-sm leading-relaxed">{content}</div>
                {note?.trim() ? <div className="mt-3 border-t pt-2.5 text-xs leading-relaxed" style={{ borderColor: theme.toolbar.border, color: theme.node.muted }}>{note.trim()}</div> : null}
            </div>
        </div>
    );
}

function MediaPreviewContent({
    title,
    subtitle,
    tags,
    src,
    video,
    width,
    height,
    containerSize,
    theme,
    visible,
}: {
    title: string;
    subtitle?: string;
    tags?: string[];
    src: string;
    video: boolean;
    width: number;
    height: number;
    containerSize: { width: number; height: number };
    theme: CanvasTheme;
    visible: boolean;
}) {
    const maxW = Math.max(240, containerSize.width * 0.84);
    const maxH = Math.max(200, containerSize.height * 0.78 - 48);
    const fitted = fitNodeSize(width || 800, height || 600, maxW, maxH);
    const videoRef = useRef<HTMLVideoElement>(null);
    useEffect(() => {
        const el = videoRef.current;
        if (!video || !el) return;
        if (visible) void el.play().catch(() => {});
        else el.pause();
    }, [video, visible, src]);
    return (
        <>
            <PreviewHeader title={title} subtitle={subtitle} tags={tags} theme={theme} />
            <div className="overflow-hidden" style={{ width: fitted.width, height: fitted.height }}>
                {video ? (
                    <video ref={videoRef} src={src} muted autoPlay={visible} loop playsInline preload="metadata" className="size-full object-contain" />
                ) : (
                    <img src={src} alt={title} className="size-full object-contain" />
                )}
            </div>
        </>
    );
}

function NodePreviewBody({
    node,
    nodes,
    connections,
    containerSize,
    theme,
    visible,
}: {
    node: CanvasNodeData;
    nodes: CanvasNodeData[];
    connections: CanvasConnection[];
    containerSize: { width: number; height: number };
    theme: CanvasTheme;
    visible: boolean;
}) {
    const { t } = useTranslation();
    const isMaterial = node.type === CanvasNodeType.Material;
    const tint = isMaterial ? resolveEffectiveMaterialTint(node, nodes, connections) : undefined;
    const materialSrc = useMaterialPreview(isMaterial ? node.metadata?.content : undefined, isMaterial ? node.metadata?.storageKey : undefined, tint?.hex);
    const imagePreview = useImagePreview(node.type === CanvasNodeType.Image ? node.metadata?.storageKey : undefined);

    if (node.type === CanvasNodeType.Palette && node.metadata?.palette?.swatches.length) {
        return <PalettePreviewContent title={node.title || t("assets.kinds.palette")} palette={node.metadata.palette} theme={theme} />;
    }
    if (isMaterial) {
        return <MaterialPreviewContent title={node.title || t("assets.kinds.material")} src={materialSrc} material={node.metadata?.material} tint={tint} theme={theme} />;
    }
    if (node.type === CanvasNodeType.Text) {
        return <TextPreviewContent title={node.title || t("assets.kinds.text")} subtitle={t("assets.kinds.text")} content={node.metadata?.content || node.metadata?.prompt || ""} theme={theme} />;
    }
    const isVideo = node.type === CanvasNodeType.Video;
    return (
        <MediaPreviewContent
            title={node.title || t(isVideo ? "assets.kinds.video" : "assets.kinds.image")}
            src={node.metadata?.content || imagePreview || ""}
            video={isVideo}
            width={node.metadata?.naturalWidth || node.width}
            height={node.metadata?.naturalHeight || node.height}
            containerSize={containerSize}
            theme={theme}
            visible={visible}
        />
    );
}

function AssetPreviewBody({ asset, containerSize, theme, visible }: { asset: Asset; containerSize: { width: number; height: number }; theme: CanvasTheme; visible: boolean }) {
    const { t } = useTranslation();
    const { previewSrc, coverSrc } = useAssetVisualPreview(asset);

    if (asset.kind === "palette") {
        return <PalettePreviewContent title={asset.title || t("assets.kinds.palette")} palette={asset.data} note={asset.note} tags={asset.tags} theme={theme} />;
    }
    if (asset.kind === "material") {
        const tint = asset.data.material.dyeable ? asset.data.material.tintColor : undefined;
        return <MaterialPreviewContent title={asset.title || t("assets.kinds.material")} src={previewSrc || coverSrc} material={asset.data.material} tint={tint} note={asset.note} tags={asset.tags} theme={theme} />;
    }
    if (asset.kind === "text") {
        return <TextPreviewContent title={asset.title || t("assets.kinds.text")} subtitle={t("assets.kinds.text")} content={asset.data.content} note={asset.note} tags={asset.tags} theme={theme} />;
    }
    const isVideo = asset.kind === "video";
    return (
        <MediaPreviewContent
            title={asset.title || t(isVideo ? "assets.kinds.video" : "assets.kinds.image")}
            subtitle={assetSummary(asset)}
            tags={asset.tags}
            src={previewSrc || coverSrc}
            video={isVideo}
            width={asset.data.width || 800}
            height={asset.data.height || 600}
            containerSize={containerSize}
            theme={theme}
            visible={visible}
        />
    );
}

function PromptPreviewBody({ prompt, theme }: { prompt: Prompt; theme: CanvasTheme }) {
    const { t } = useTranslation();
    return (
        <div className="w-[min(540px,calc(100vw-4rem))] max-w-full">
            <PreviewHeader title={prompt.title || t("canvas.sidePanel.prompts")} tags={prompt.tags} theme={theme} />
            <div className="space-y-3 p-4">
                {prompt.coverUrl ? (
                    <div className="flex justify-center">
                        <img src={prompt.coverUrl} alt={prompt.title} className="max-h-[34vh] max-w-full rounded-lg border object-contain" style={{ borderColor: theme.toolbar.border }} />
                    </div>
                ) : null}
                <div className="line-clamp-[14] whitespace-pre-wrap break-words text-sm leading-relaxed">{prompt.prompt}</div>
            </div>
        </div>
    );
}
