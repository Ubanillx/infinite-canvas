import { useEffect, useState } from "react";
import { SwatchBook } from "lucide-react";
import { useTranslation } from "react-i18next";

import type { CanvasTheme } from "@/lib/canvas-theme";
import { paletteRatios, tintMaterialImage } from "@/lib/color/swatch-render";
import { getActiveWorkspace } from "@/lib/workspace";
import { resolveImageUrl } from "@/services/image-storage";
import { mediaCacheKey } from "@/services/workspace-media";
import { MaterialTextureActions } from "../canvas-material-panel";
import type { CanvasMaterialData, CanvasNodeData, CanvasNodeMetadata, CanvasPaletteData, MaterialTintColor, PaletteSwatch } from "@/types/canvas";

export function PaletteStrip({ swatches, className }: { swatches: PaletteSwatch[]; className?: string }) {
    const { i18n } = useTranslation();
    const ratios = paletteRatios(swatches);
    return <div className={`flex overflow-hidden ${className || ""}`}>
        {swatches.map((swatch, i) => <span key={swatch.id} className="min-w-0.5" style={{ backgroundColor: swatch.hex, flexGrow: ratios[i], flexBasis: 0 }} title={swatchLabel(swatch, ratios[i], i, i18n.language)} />)}
    </div>;
}

function swatchSummary(swatch: PaletteSwatch, index: number, language: string) {
    const name = language.startsWith("zh") ? swatch.nameZh || swatch.name : swatch.name;
    return [`C${index + 1}`, swatch.code, name, swatch.role].filter(Boolean).join(" · ");
}

function swatchLabel(swatch: PaletteSwatch, ratio: number, index: number, language: string) {
    return [swatchSummary(swatch, index, language), swatch.hex, `${+(ratio * 100).toFixed(1)}%`].filter(Boolean).join(" · ");
}

export function PaletteDetails({ palette, expanded = false, maxItems }: { palette: CanvasPaletteData; expanded?: boolean; maxItems?: number }) {
    const { i18n } = useTranslation();
    const ratios = paletteRatios(palette.swatches);
    const items = maxItems ? palette.swatches.slice(0, maxItems) : palette.swatches;
    const hiddenCount = palette.swatches.length - items.length;
    const twoCol = expanded && items.length > 8;
    return <div className="space-y-1.5 text-xs">
        <div className={twoCol ? "grid grid-cols-1 gap-x-5 gap-y-1.5 sm:grid-cols-2" : "space-y-1.5"}>
            {items.map((swatch, i) => {
                const full = swatchLabel(swatch, ratios[i], i, i18n.language);
                const summary = expanded ? [`C${i + 1}`, swatch.code, ...new Set([swatch.nameZh, swatch.name]), swatch.role].filter(Boolean).join(" · ") : swatchSummary(swatch, i, i18n.language);
                return <div key={swatch.id} className={`flex min-w-0 gap-2 ${expanded ? "items-baseline" : "items-center"}`} title={full}>
                    <span className="size-2.5 shrink-0 self-center rounded-full border border-border" style={{ backgroundColor: swatch.hex }} />
                    <span className={`min-w-0 flex-1 ${expanded && !twoCol ? "wrap-anywhere" : "truncate"}`}>{summary}</span>
                    {expanded && <span className="shrink-0 font-mono text-muted-foreground">{swatch.hex}</span>}
                    <span className="shrink-0 tabular-nums opacity-70">{`${+(ratios[i] * 100).toFixed(1)}%`}</span>
                </div>;
            })}
        </div>
        {hiddenCount > 0 ? <div className="pt-0.5 text-muted-foreground">{i18n.language.startsWith("zh") ? `另有 ${hiddenCount} 个色块` : `+${hiddenCount} more swatches`}</div> : null}
        {palette.note ? <div className="whitespace-pre-wrap break-words pt-1 opacity-65">{palette.note}</div> : null}
    </div>;
}

export function CanvasPaletteNodeContent({ node, theme }: { node: CanvasNodeData; theme: CanvasTheme }) {
    const palette = node.metadata?.palette;
    if (!palette) return null;
    return <div className="flex size-full flex-col gap-3 p-3" style={{ background: theme.node.panel, color: theme.node.text }}>
        <PaletteStrip swatches={palette.swatches} className="min-h-12 flex-1 rounded-md" />
        <div className="min-h-0 max-h-[55%] overflow-auto overscroll-contain"><PaletteDetails palette={palette} /></div>
    </div>;
}

export async function loadMaterialPreview(source?: string, storageKey?: string, tintHex?: string) {
    const cacheKey = storageKey ? mediaCacheKey(storageKey) : undefined;
    const raw = await resolveImageUrl(storageKey, source);
    return tintHex ? tintMaterialImage(raw, tintHex, cacheKey) : raw;
}

export function useMaterialPreview(source?: string, storageKey?: string, tintHex?: string) {
    if (source === storageKey) source = undefined;
    const [preview, setPreview] = useState<{ source?: string; storageKey?: string; tintHex?: string; url: string }>();
    useEffect(() => {
        if ((!tintHex && source) || (!source && !storageKey)) return;
        let active = true;
        const workspaceId = getActiveWorkspace()?.id;
        const current = () => active && getActiveWorkspace()?.id === workspaceId;
        void loadMaterialPreview(source, storageKey, tintHex).then((url) => { if (current()) setPreview({ source, storageKey, tintHex, url }); }).catch(() => {
            if (current()) setPreview({ source, storageKey, tintHex, url: source || "" });
        });
        return () => { active = false; };
    }, [source, storageKey, tintHex]);
    return preview && preview.source === source && preview.storageKey === storageKey && (tintHex || !preview.tintHex) ? preview.url : source;
}

export function MaterialDetails({ material, tint, expanded = false }: { material: CanvasMaterialData; tint?: MaterialTintColor; expanded?: boolean }) {
    const { t, i18n } = useTranslation();
    const tintName = i18n.language.startsWith("zh") ? tint?.nameZh || tint?.name : tint?.name;
    const tintLabel = tint && (expanded ? [...new Set([tint.code, tintName, tint.hex])].filter(Boolean).join(" · ") : tint.code || tintName || tint.hex);
    return <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs">
        <span>{[t(`cmf.${material.category}`), t(`cmf.${material.finish}`), t(`cmf.${material.scale}`), material.code].filter(Boolean).join(" · ")}</span>
        {tint ? <span className="inline-flex min-w-0 items-center gap-1" title={tint.hex}><span className="size-2.5 shrink-0 rounded-full border border-border" style={{ backgroundColor: tint.hex }} /><span className="wrap-anywhere">{tintLabel}</span></span> : null}
    </div>;
}

export type MaterialNodeTextureChange = (id: string, patch: CanvasNodeMetadata, sourceAssetId?: string, material?: CanvasMaterialData) => void;

export function CanvasMaterialNodeContent({ node, theme, tint, onMaterialTextureChange }: { node: CanvasNodeData; theme: CanvasTheme; tint?: MaterialTintColor; onMaterialTextureChange?: MaterialNodeTextureChange }) {
    const { t } = useTranslation();
    const { content, storageKey, material } = node.metadata || {};
    const url = useMaterialPreview(content, storageKey, tint?.hex);
    return <div className="flex size-full flex-col" style={{ background: theme.node.panel, color: theme.node.text }}>
        {url ? <img src={url} alt={node.title} draggable={false} className="min-h-0 w-full flex-1 object-cover" /> : <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2" style={{ color: theme.node.muted }}>
            <SwatchBook className="size-6" />
            <span className="text-xs">{t("cmf.noTexture")}</span>
            {material && onMaterialTextureChange ? <div data-canvas-shortcuts-ignore onPointerDown={(event) => event.stopPropagation()} onMouseDown={(event) => event.stopPropagation()}>
                <MaterialTextureActions onChange={(patch, sourceId, settings) => onMaterialTextureChange(node.id, patch, sourceId, settings)} />
            </div> : null}
        </div>}
        {material ? <div className="px-3 py-2"><MaterialDetails material={material} tint={tint} /></div> : null}
    </div>;
}
