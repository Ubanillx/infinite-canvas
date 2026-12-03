import { useRef, useState } from "react";
import { App, Button, ColorPicker, Input, Modal, Select, Switch } from "antd";
import { Library, Palette, Pipette, Upload, X } from "lucide-react";
import { useTranslation } from "react-i18next";

import { canvasThemes } from "@/lib/canvas-theme";
import { imageMetadata } from "@/lib/canvas/canvas-node-factory";
import { normalizeHex } from "@/lib/color/color-math";
import { getActiveWorkspace } from "@/lib/workspace";
import { uploadImage } from "@/services/image-storage";
import { useVisibleAssets, type Asset } from "@/stores/use-asset-store";
import { prepareAssetInsertPayload } from "@/lib/assets/asset-helpers";
import { useThemeStore } from "@/stores/use-theme-store";
import type { CanvasMaterialData, CanvasNodeMetadata, MaterialTintColor } from "@/types/canvas";
import { ColorBookPicker } from "./canvas-palette-panel";

const options = {
    category: ["fabric", "leather", "wood", "stone", "metal"],
    finish: ["matte", "soft", "satin", "brushed", "glossy"],
    scale: ["fine", "medium", "coarse"],
} as const;

type TextureChange = (patch: CanvasNodeMetadata, sourceAssetId?: string, material?: CanvasMaterialData) => void;

export function MaterialTextureActions({ hasTexture, onChange }: { hasTexture?: boolean; onChange: TextureChange }) {
    const { t } = useTranslation();
    const { message } = App.useApp();
    const assets = useVisibleAssets();
    const readOnly = getActiveWorkspace()?.role === "viewer";
    const input = useRef<HTMLInputElement>(null);
    const [choosing, setChoosing] = useState(false);
    const [busy, setBusy] = useState(false);
    const upload = async (file?: File) => {
        if (!file || readOnly) return;
        setBusy(true);
        try { onChange(imageMetadata(await uploadImage(file))); }
        catch { message.error(t("common.mediaSaveFailed")); }
        finally { setBusy(false); }
    };
    const chooseMaterial = async (asset: Asset) => {
        if (busy) return;
        setBusy(true);
        try {
            const payload = await prepareAssetInsertPayload(asset);
            if (payload.kind !== "material") return;
            const { dataUrl, width, height, storageKey, bytes, mimeType, material } = payload.data;
            onChange({ content: dataUrl, naturalWidth: width, naturalHeight: height, storageKey, bytes, mimeType, status: "success" }, payload.assetId, material);
            setChoosing(false);
        } catch (error) { message.error(error instanceof Error ? error.message : t("common.mediaSaveFailed")); }
        finally { setBusy(false); }
    };
    return <div className="flex flex-wrap items-center gap-2">
        <Button size="small" disabled={readOnly} loading={busy} icon={<Upload className="size-3.5" />} onClick={() => input.current?.click()}>{t(hasTexture ? "cmf.replaceTexture" : "cmf.uploadTexture")}</Button>
        <Button size="small" disabled={busy || readOnly} icon={<Library className="size-3.5" />} onClick={() => setChoosing(true)}>{t("cmf.chooseMaterial")}</Button>
        <input ref={input} type="file" accept="image/*" hidden onChange={(event) => { void upload(event.target.files?.[0]); event.target.value = ""; }} />
        <Modal title={t("cmf.chooseMaterial")} open={choosing} onCancel={() => setChoosing(false)} footer={null} destroyOnHidden modalRender={(modal) => <div data-canvas-shortcuts-ignore data-canvas-no-zoom>{modal}</div>}>
            <Select aria-label={t("cmf.chooseMaterial")} placeholder={t("cmf.chooseMaterial")} className="w-full" disabled={busy || readOnly} loading={busy} options={assets.flatMap((asset) => asset.kind === "material" ? [{ value: `${asset.ownerWorkspaceId || "own"}:${asset.id}`, label: asset.ownerWorkspaceName ? `${asset.title} · ${t("assets.sharedFrom", { name: asset.ownerWorkspaceName })}` : asset.title }] : [])} onChange={(id) => {
                const asset = assets.find((entry) => `${entry.ownerWorkspaceId || "own"}:${entry.id}` === id);
                if (asset) void chooseMaterial(asset);
            }} />
        </Modal>
    </div>;
}

export function MaterialFields({ material, onChange, effectiveTint, showFollow = false }: { material: CanvasMaterialData; onChange: (value: CanvasMaterialData) => void; effectiveTint?: MaterialTintColor; showFollow?: boolean }) {
    const { t } = useTranslation();
    const [choosingTint, setChoosingTint] = useState(false);
    const tint = material.tintColor || effectiveTint;
    return <div className="space-y-4">
        <div className="grid grid-cols-2 gap-3.5 sm:grid-cols-4">
            {(["category", "finish", "scale"] as const).map((key) => <label key={key} className="min-w-0 text-xs">
                <span className="mb-1.5 block text-muted-foreground">{t(`cmf.${key}`)}</span>
                <Select aria-label={t(`cmf.${key}`)} className="w-full" value={material[key]} options={options[key].map((value) => ({ value, label: t(`cmf.${value}`) }))} onChange={(value) => onChange({ ...material, [key]: value })} />
            </label>)}
            <label className="min-w-0 text-xs"><span className="mb-1.5 block text-muted-foreground">{t("cmf.materialCode")}</span><Input value={material.code || ""} onChange={(event) => onChange({ ...material, code: event.target.value })} /></label>
        </div>
        <div className="flex flex-wrap items-center gap-x-5 gap-y-2.5 text-sm">
            <label className="flex items-center gap-2"><Switch size="small" checked={material.dyeable} onChange={(dyeable) => onChange({ ...material, dyeable })} />{t("cmf.dyeable")}</label>
            {showFollow ? <label className="flex items-center gap-2"><Switch size="small" disabled={!material.dyeable} checked={material.followUpstreamPalette !== false} onChange={(followUpstreamPalette) => onChange({ ...material, followUpstreamPalette })} />{t("cmf.followPalette")}</label> : null}
            {material.dyeable ? <div className="flex flex-wrap items-center gap-2">
                <ColorPicker aria-label={t("cmf.tintColor")} value={normalizeHex(tint?.hex || "") || "#000000"} disabledAlpha onChangeComplete={(value) => { const hex = normalizeHex(value.toHexString()); if (hex) onChange({ ...material, tintColor: { hex } }); }}>
                    {!tint && <Button aria-label={t("cmf.tintColor")} icon={<Pipette className="size-4" />} />}
                </ColorPicker>
                {tint ? <span className="max-w-full break-words text-xs text-muted-foreground">{tint.code || tint.hex}</span> : null}
                <Button icon={<Palette className="size-4" />} onClick={() => setChoosingTint(true)}>{t("cmf.tintColor")}</Button>
                {material.tintColor ? <Button aria-label={t("cmf.clearTint")} title={t("cmf.clearTint")} icon={<X className="size-4" />} onClick={() => onChange({ ...material, tintColor: undefined })} /> : null}
            </div> : null}
        </div>
        <Input.TextArea rows={3} aria-label={t("cmf.promptHint")} placeholder={t("cmf.promptHint")} value={material.promptHint || ""} onChange={(event) => onChange({ ...material, promptHint: event.target.value })} />
        <Modal title={t("cmf.tintColor")} open={choosingTint} footer={null} onCancel={() => setChoosingTint(false)} destroyOnHidden modalRender={(modal) => <div data-canvas-shortcuts-ignore data-canvas-no-zoom>{modal}</div>}>
            <ColorBookPicker onPick={(tintColor) => { onChange({ ...material, tintColor }); setChoosingTint(false); }} />
        </Modal>
    </div>;
}

export function CanvasMaterialPanel({ material, effectiveTint, hasTexture, onChange, onTextureChange, onClose }: { material: CanvasMaterialData; effectiveTint?: MaterialTintColor; hasTexture?: boolean; onChange: (value: CanvasMaterialData) => void; onTextureChange: TextureChange; onClose: () => void }) {
    const theme = canvasThemes[useThemeStore((state) => state.theme)];
    const { t } = useTranslation();
    return <section data-canvas-no-zoom className="thin-scrollbar max-h-[54dvh] w-full space-y-4 overflow-auto overscroll-contain rounded-xl border p-4" style={{ background: theme.toolbar.panel, borderColor: theme.toolbar.border, color: theme.node.text }} onMouseDown={(event) => event.stopPropagation()} onPointerDown={(event) => event.stopPropagation()} onWheel={(event) => event.stopPropagation()}>
        <div className="flex items-center justify-between"><h3 className="text-sm font-medium">{t("canvas.nodeTypes.material")}</h3><Button type="text" size="small" aria-label={t("canvas.createMenu.close")} icon={<X className="size-4" />} onClick={onClose} /></div>
        <MaterialTextureActions hasTexture={hasTexture} onChange={onTextureChange} />
        <MaterialFields material={material} effectiveTint={effectiveTint} showFollow onChange={onChange} />
    </section>;
}
