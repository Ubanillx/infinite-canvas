import { App, Button, Form, Input, Modal, Segmented, Select, Switch, Tag } from "antd";
import { Upload, ZoomIn } from "lucide-react";
import { useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";

import { MaterialFields } from "@/components/canvas/canvas-material-panel";
import { PaletteFields } from "@/components/canvas/canvas-palette-panel";
import { MaterialDetails, PaletteDetails, PaletteStrip } from "@/components/canvas/nodes/palette-material-nodes";
import { defaultMaterial, defaultPalette } from "@/constant/canvas";
import { assetSummary, useAssetMutationFeedback, useAssetVisualPreview } from "@/lib/assets/asset-helpers";
import { backgroundTagOptions } from "@/lib/assets/backgrounds";
import { formatBytes } from "@/lib/image-utils";
import { getActiveWorkspace } from "@/lib/workspace";
import { uploadImage } from "@/services/image-storage";
import { useAssetStore, type Asset, type AssetDraft, type ImageAsset } from "@/stores/use-asset-store";

const creatableKinds = ["material", "palette", "image", "background", "text"] as const;
type CreateKind = (typeof creatableKinds)[number];
type Values = Pick<Asset, "title" | "tags" | "source" | "note" | "shared"> & { content?: string; placement?: string };
type Props = { asset: Asset | null; initialKind: CreateKind; readOnly: boolean; onClose: () => void };

export function AssetEditorModal({ asset, initialKind, readOnly, onClose }: Props) {
    const { t } = useTranslation();
    const { message } = App.useApp();
    const showResult = useAssetMutationFeedback();
    const [form] = Form.useForm<Values>();
    const [createKind, setCreateKind] = useState(initialKind);
    const kind = asset?.kind ?? createKind;
    const [image, setImage] = useState<ImageAsset["data"] | null>(asset && asset.kind !== "text" && asset.kind !== "palette" ? asset.data : null);
    const [palette, setPalette] = useState(asset?.kind === "palette" ? asset.data : defaultPalette);
    const [material, setMaterial] = useState(asset?.kind === "material" ? asset.data.material : defaultMaterial);
    const [busy, setBusy] = useState<"upload" | "save" | null>(null);
    const [previewHovered, setPreviewHovered] = useState(false);
    const busyRef = useRef(false);
    const fileInput = useRef<HTMLInputElement>(null);
    const formScrollRef = useRef<HTMLDivElement>(null);
    const bodyScrollRef = useRef<HTMLDivElement>(null);
    const initialValues = {
        title: asset?.title || "",
        tags: asset?.tags || [],
        source: asset ? asset.source : t("assets.manual"),
        note: asset?.note,
        shared: asset?.shared ?? false,
        content: asset?.kind === "text" ? asset.data.content : "",
        placement: asset?.kind === "background" ? asset.placement : "",
    };
    const title = Form.useWatch("title", form) ?? initialValues.title;
    const tags = Form.useWatch("tags", form) ?? initialValues.tags;
    const content = Form.useWatch("content", form) ?? initialValues.content;
    const note = Form.useWatch("note", form) ?? initialValues.note;
    const placement = Form.useWatch("placement", form) ?? initialValues.placement;

    function makeDraft(values: Values): AssetDraft | null {
        const base = {
            title: values.title.trim(), tags: values.tags || [], source: values.source?.trim(), note: values.note?.trim(),
            coverUrl: asset?.coverUrl || "", metadata: asset?.metadata ?? { source: "manual" }, shared: values.shared ?? false,
        };
        if (kind === "text") return { ...base, kind, data: { content: values.content?.trim() || "" } };
        if (kind === "palette") return { ...base, kind, data: palette };
        if (!image) return null;
        if (kind === "material") return { ...base, kind, coverUrl: image.dataUrl, data: { ...image, material } };
        if (kind === "background") return { ...base, kind, coverUrl: image.dataUrl, data: image, placement: values.placement?.trim() };
        const customCover = asset?.kind === "image" && asset.coverUrl !== asset.data.dataUrl && !asset.coverUrl.startsWith("blob:") && asset.coverUrl;
        return { ...base, kind, coverUrl: customCover || image.dataUrl, data: image };
    }

    const draft = makeDraft({ title, tags, content, note, placement });
    const { previewSrc } = useAssetVisualPreview(draft);
    const canEnlarge = kind === "palette" ? palette.swatches.length > 0
        : kind === "text" ? Boolean(content.trim())
        : Boolean(previewSrc);
    const tint = material.dyeable ? material.tintColor : undefined;
    const displayTitle = title || t("assets.untitled");
    const assetNote = note?.trim();
    const showAssetNote = assetNote && (kind !== "palette" || assetNote !== palette.note?.trim());
    const close = () => {
        setPreviewHovered(false);
        onClose();
    };

    const selectImage = async (file?: File) => {
        if (!file?.type.startsWith("image/") || busyRef.current) return;
        if (getActiveWorkspace()?.role === "viewer") { message.warning(t("assets.readOnly")); return; }
        busyRef.current = true;
        setBusy("upload");
        try {
            const { url, storageKey, width, height, bytes, mimeType } = await uploadImage(file);
            setImage({ dataUrl: url, storageKey, width, height, bytes, mimeType });
            if (!form.getFieldValue("title")) form.setFieldValue("title", file.name);
        } catch (error) {
            message.error(error instanceof Error ? error.message : t("common.mediaSaveFailed"));
        } finally {
            busyRef.current = false;
            setBusy(null);
        }
    };

    const save = async () => {
        if (busyRef.current) return;
        busyRef.current = true;
        setBusy("save");
        try {
            const values = await form.validateFields().catch(() => undefined);
            if (!values) return;
            const next = makeDraft(values);
            if (!next) { message.error(t("assets.selectImage")); return; }
            if (next.kind === "palette" && !next.data.swatches.length) { message.error(t("cmf.noColors")); return; }
            const { addAssetsAndSave, updateAssetAndSave } = useAssetStore.getState();
            const result = await (asset ? updateAssetAndSave(asset.id, next) : addAssetsAndSave([next]));
            if (!showResult(result)) return;
            message.success(t(asset ? "assets.updated" : "assets.saved"));
            close();
        } finally {
            busyRef.current = false;
            setBusy(null);
        }
    };

    return (
        <Modal title={t(asset ? "assets.edit" : "assets.add")} open width={1200} style={{ maxWidth: "calc(100vw - 2rem)" }} centered onCancel={() => { if (!busyRef.current) close(); }} onOk={save}
            confirmLoading={busy === "save"} okButtonProps={{ disabled: readOnly || busy === "upload" }} cancelButtonProps={{ disabled: Boolean(busy) }}
            closable={!busy} mask={{ closable: !busy }} keyboard={!busy} okText={t("common.save")} cancelText={t("common.cancel")}
            styles={{ body: { height: "min(820px, calc(100dvh - 9rem))", display: "flex", flexDirection: "column", overflow: "hidden" } }}>
            <div className="thin-scrollbar shrink-0 overflow-x-auto pb-3 pt-0.5">
                {asset ? <Tag className="m-0">{t(`assets.kinds.${kind}`)}</Tag> : <Segmented<CreateKind> block styles={{ item: { minWidth: "max-content" }, label: { paddingInline: 6 } }} aria-label={t("assets.type")} disabled={readOnly || Boolean(busy)} options={creatableKinds.map((value) => ({ value, label: t(`assets.kinds.${value}`) }))} value={createKind} onChange={(next) => {
                    setPreviewHovered(false);
                    setCreateKind(next);
                    formScrollRef.current?.scrollTo({ top: 0 });
                    bodyScrollRef.current?.scrollTo({ top: 0 });
                }} />}
            </div>
            <div ref={bodyScrollRef} className="thin-scrollbar flex min-h-0 flex-1 flex-col gap-6 overflow-y-auto md:grid md:grid-cols-[minmax(0,1fr)_280px] md:grid-rows-[minmax(0,1fr)] md:overflow-hidden lg:grid-cols-[minmax(0,1fr)_300px]">
                <div ref={formScrollRef} className="thin-scrollbar min-w-0 shrink-0 md:h-full md:min-h-0 md:overflow-y-auto md:pr-2">
                    <Form form={form} layout="vertical" requiredMark={false} disabled={readOnly || busy === "save"} initialValues={initialValues} onFinish={save}>
                        <Form.Item name="title" label={t("assets.fields.title")} className="mb-3" rules={[{ required: true, whitespace: true, message: t("assets.fields.titleRequired") }]}>
                            <Input autoComplete="off" placeholder={t("assets.fields.titlePlaceholder")} />
                        </Form.Item>
                        {kind === "text" && <Form.Item name="content" label={t("assets.fields.textContent")} rules={[{ required: true, whitespace: true, message: t("assets.fields.textRequired") }]}>
                            <Input.TextArea rows={6} placeholder={t("assets.fields.textPlaceholder")} />
                        </Form.Item>}
                        {kind === "palette" && <PaletteFields palette={palette} onChange={setPalette} tall />}
                        {(kind === "image" || kind === "background" || kind === "material") && <>
                            <Form.Item label={t(kind === "material" ? "cmf.texture" : kind === "background" ? "assets.backgroundReference" : "assets.fields.imageContent")} extra={kind === "background" ? t("assets.backgroundHint") : undefined}>
                                <div className="flex flex-wrap items-center gap-3 rounded-lg border border-dashed border-border p-4">
                                    <Button loading={busy === "upload"} icon={<Upload className="size-4" />} onClick={() => fileInput.current?.click()}>
                                        {t(kind === "material" ? (image ? "cmf.replaceTexture" : "cmf.uploadTexture") : "assets.selectImageFile")}
                                    </Button>
                                    <span className="text-xs tabular-nums text-muted-foreground">{image ? `${image.width}×${image.height} · ${formatBytes(image.bytes)}` : t("assets.noImageSelected")}</span>
                                </div>
                            </Form.Item>
                            <input ref={fileInput} type="file" accept="image/*" hidden onChange={(event) => { void selectImage(event.target.files?.[0]); event.target.value = ""; }} />
                            {kind === "background" && <Form.Item name="placement" label={t("assets.fields.placement")}>
                                <Input placeholder={t("assets.fields.placementPlaceholder")} />
                            </Form.Item>}
                            {kind === "material" && <>
                                <MaterialFields material={material} onChange={setMaterial} />
                                <div className="mt-4 flex items-center gap-3 rounded-lg border border-border p-3 md:hidden">
                                    {previewSrc ? <img src={previewSrc} alt="" className="size-14 shrink-0 rounded-md object-cover" /> : <div className="flex size-14 shrink-0 items-center justify-center rounded-md bg-muted text-[11px] text-muted-foreground">{t("cmf.noTexture")}</div>}
                                    <div className="min-w-0 flex-1 space-y-1">
                                        <p className="truncate text-xs font-medium">{displayTitle}</p>
                                        <MaterialDetails material={material} tint={tint} />
                                    </div>
                                </div>
                            </>}
                        </>}
                        <div className="mt-6 border-t border-border pt-5">
                            <div className="grid gap-x-4 sm:grid-cols-2">
                                <Form.Item name="tags" label={t(kind === "background" ? "assets.fields.sceneTags" : "assets.fields.tags")}>
                                    <Select mode="tags" tokenSeparators={[",", "，"]} options={kind === "background" ? backgroundTagOptions : undefined} placeholder={t(kind === "background" ? "assets.fields.sceneTagsPlaceholder" : "assets.fields.tagsPlaceholder")} />
                                </Form.Item>
                                <Form.Item name="source" label={t("assets.fields.source")}>
                                    <Input placeholder={t("assets.fields.sourcePlaceholder")} />
                                </Form.Item>
                            </div>
                            <Form.Item name="shared" valuePropName="checked" label={t("assets.share")} extra={t("assets.shareHint")}>
                                <Switch aria-label={t("assets.share")} />
                            </Form.Item>
                            <Form.Item name="note" label={t("assets.fields.note")} className="mb-0">
                                <Input.TextArea rows={3} placeholder={t("assets.fields.optional")} />
                            </Form.Item>
                        </div>
                    </Form>
                </div>
                <aside aria-label={t("assets.preview")} className="thin-scrollbar min-w-0 shrink-0 space-y-3 md:h-full md:min-h-0 md:overflow-y-auto md:pr-1">
                    <h3 className="text-sm font-medium">{t("assets.preview")}</h3>
                    <div className="overflow-hidden rounded-lg border border-border">
                        <div className={`group relative ${canEnlarge ? "md:pointer-fine:cursor-zoom-in" : ""}`}
                            onPointerEnter={(event) => {
                                if (canEnlarge && event.pointerType === "mouse" && window.matchMedia("(width >= 48rem) and (hover: hover) and (pointer: fine)").matches) setPreviewHovered(true);
                            }}
                            onPointerLeave={() => setPreviewHovered(false)}>
                            {kind === "palette" ? <PaletteStrip swatches={palette.swatches} className="aspect-[4/3] w-full bg-muted" /> :
                                kind !== "text" && previewSrc ? <img src={previewSrc} alt="" className={kind === "background" ? "aspect-[3/2] w-full bg-muted object-contain" : "aspect-[4/3] w-full object-cover"} /> :
                                <div className="flex aspect-[4/3] items-center overflow-hidden bg-muted p-4 text-sm text-muted-foreground">
                                    <p className="line-clamp-6 whitespace-pre-wrap break-words">{kind === "text" ? content || t("assets.fields.textContent") : t(kind === "material" ? "cmf.noTexture" : "assets.noCover")}</p>
                                </div>}
                            {canEnlarge && <span aria-hidden="true" className="pointer-events-none absolute right-2 top-2 hidden size-7 place-items-center rounded-md border border-border bg-popover/90 text-foreground opacity-0 transition-opacity group-hover:opacity-100 md:pointer-fine:grid">
                                <ZoomIn className="size-4" />
                            </span>}
                        </div>
                        <div className="space-y-3 p-4">
                            <p className="truncate text-sm font-semibold" title={title}>{displayTitle}</p>
                            {kind === "material" && <MaterialDetails material={material} tint={tint} />}
                            {kind === "background" && placement && <p className="break-words text-xs leading-5 text-muted-foreground">{placement}</p>}
                            {kind === "palette" && <PaletteDetails palette={palette} />}
                            {tags.length > 0 && <div className="flex flex-wrap gap-1">{tags.map((tag) => <Tag key={tag} className="m-0 max-w-full truncate" title={tag}>{tag}</Tag>)}</div>}
                        </div>
                    </div>
                </aside>
            </div>
            {canEnlarge && createPortal(
                <div key={kind} aria-hidden="true" data-asset-editor-hover-preview={previewHovered ? kind : undefined}
                    className={`pointer-events-none fixed inset-0 z-[1300] hidden items-center justify-center bg-background/65 p-6 transition-opacity duration-200 ease-out motion-reduce:transition-none md:pointer-fine:flex ${previewHovered ? "opacity-100" : "opacity-0"}`}>
                    <div className={`flex max-h-full max-w-full flex-col overflow-hidden rounded-xl border border-border bg-popover text-foreground shadow-lg transition-transform duration-200 ease-out motion-reduce:transition-none ${previewHovered ? "scale-100" : "scale-95"}`}>
                        <header className="flex flex-wrap items-baseline gap-x-4 gap-y-1 border-b border-border px-5 py-3">
                            <h3 className="line-clamp-2 min-w-0 flex-1 wrap-anywhere text-sm font-semibold">{displayTitle}</h3>
                            <span className="text-xs tabular-nums text-muted-foreground">{draft?.kind === "image" ? assetSummary(draft) : t(`assets.kinds.${kind}`)}</span>
                        </header>
                        <div className="min-h-0 w-[min(720px,calc(82vw+2.5rem))] space-y-3 overflow-hidden p-5">
                            {kind === "palette" && <>
                                <PaletteStrip swatches={palette.swatches} className="h-40 w-full rounded-md border border-border" />
                                <PaletteDetails palette={palette} expanded maxItems={16} />
                            </>}
                            {(kind === "image" || kind === "background" || kind === "material") && <img src={previewSrc} alt="" className="mx-auto max-h-[64vh] w-full max-w-[min(680px,82vw)] rounded-md object-contain" />}
                            {kind === "material" && <>
                                <MaterialDetails material={material} tint={tint} expanded />
                                {material.promptHint?.trim() && <p className="whitespace-pre-wrap wrap-anywhere text-xs text-muted-foreground">{material.promptHint.trim()}</p>}
                            </>}
                            {kind === "text" && <p className="line-clamp-[16] whitespace-pre-wrap wrap-anywhere text-base leading-relaxed">{content}</p>}
                            {showAssetNote && <p className="whitespace-pre-wrap wrap-anywhere border-t border-border pt-3 text-xs text-muted-foreground">{assetNote}</p>}
                            {tags.length > 0 && <div className="flex flex-wrap gap-1.5">{tags.map((tag) => <span key={tag} className="rounded-md bg-muted px-2 py-1 text-xs text-muted-foreground">{tag}</span>)}</div>}
                        </div>
                    </div>
                </div>, document.body,
            )}
        </Modal>
    );
}
