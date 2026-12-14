import { App, Button, Drawer, Empty, Image, Input, Modal, Pagination, Select, Spin, Switch, Tag } from "antd";
import { Copy, Download, FileUp, ImagePlus, PencilLine, Plus, Search, Trash2 } from "lucide-react";
import { useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useNavigate } from "react-router-dom";

import { MaterialDetails, PaletteDetails, PaletteStrip } from "@/components/canvas/nodes/palette-material-nodes";
import { useCopyText } from "@/hooks/use-copy-text";
import { useMediaDownload } from "@/hooks/use-media-download";
import { assetMatchesTags, assetSearchText, assetSummary, copyAssetToWorkspace, formatPaletteCopyText, prepareAssetInsertPayload, prepareWorkbenchAssetInsertion, useAssetMutationFeedback, useAssetVisualPreview } from "@/lib/assets/asset-helpers";
import { imageReferenceLabel } from "@/lib/image-reference-prompt";
import { getActiveWorkspace } from "@/lib/workspace";
import { assetKinds, isOwnAsset, useAssetStore, useVisibleAssets, type Asset, type AssetKind } from "@/stores/use-asset-store";
import { useWorkbenchAgentStore } from "@/stores/use-workbench-agent-store";
import { exportAssets, readAssetPackage } from "./asset-transfer";
import { AssetEditorModal } from "./components/asset-editor-modal";

const kindOptions = ["all", ...assetKinds] as const;

type AssetActionsProps = { asset: Asset; readOnly: boolean; onEdit: () => void; onDelete: () => void };

export default function AssetsPage() {
    const { message } = App.useApp();
    const { t } = useTranslation();
    const showResult = useAssetMutationFeedback();
    const assetInput = useRef<HTMLInputElement>(null);
    const workspaceAssets = useAssetStore((state) => state.assets);
    const assets = useVisibleAssets();
    const hydrated = useAssetStore((state) => state.hydrated);
    const readOnly = getActiveWorkspace()?.role === "viewer";
    const [keyword, setKeyword] = useState("");
    const [kindFilter, setKindFilter] = useState<AssetKind | "all">("all");
    const [scope, setScope] = useState<"all" | "workspace" | "shared">("all");
    const [tagFilter, setTagFilter] = useState<string[]>([]);
    const [page, setPage] = useState(1);
    const [pageSize, setPageSize] = useState(10);
    const [editor, setEditor] = useState<{ asset: Asset | null } | null>(null);
    const [previewId, setPreviewId] = useState<string>();
    const [deletingAsset, setDeletingAsset] = useState<Asset | null>(null);
    const [deleting, setDeleting] = useState(false);
    const [importing, setImporting] = useState(false);

    const { counts, tags, searchable } = useMemo(() => {
        const scoped = assets.filter((asset) => scope === "all" || (scope === "workspace" ? isOwnAsset(asset) : Boolean(asset.shared)));
        const counts = { all: scoped.length, text: 0, image: 0, background: 0, material: 0, palette: 0 };
        const tags = new Set<string>();
        const searchable = scoped.map((asset) => {
            counts[asset.kind] += 1;
            if (kindFilter !== "background" || asset.kind === "background") asset.tags?.forEach((tag) => tags.add(tag));
            return { asset, text: assetSearchText(asset) };
        });
        return { counts, tags: [...tags].sort(), searchable };
    }, [assets, scope, kindFilter]);
    const query = keyword.trim().toLowerCase();
    const hasFilters = Boolean(query || tagFilter.length || scope !== "all");
    const filtered = searchable.filter(({ asset, text }) => (kindFilter === "all" || asset.kind === kindFilter) && assetMatchesTags(asset, tagFilter) && (!query || text.includes(query)));
    const currentPage = Math.min(page, Math.max(1, Math.ceil(filtered.length / pageSize)));
    const visible = filtered.slice((currentPage - 1) * pageSize, currentPage * pageSize);
    const previewAsset = assets.find((asset) => `${asset.ownerWorkspaceId || "own"}:${asset.id}` === previewId) ?? (deletingAsset && `${deletingAsset.ownerWorkspaceId || "own"}:${deletingAsset.id}` === previewId ? deletingAsset : null);
    const initialKind = kindFilter === "all" ? "text" : kindFilter;
    const readOnlyTitle = readOnly ? t("assets.readOnly") : undefined;

    const clearFilters = () => {
        setScope("all");
        setKeyword("");
        setKindFilter("all");
        setTagFilter([]);
        setPage(1);
    };

    const importZip = async (file?: File) => {
        if (!file || importing) return;
        if (getActiveWorkspace()?.role === "viewer") { message.warning(t("assets.readOnly")); return; }
        setImporting(true);
        try {
            const imported = await readAssetPackage(file);
            const result = await useAssetStore.getState().addAssetsAndSave(imported);
            if (showResult(result) && result.ok) message.success(t("assets.imported", { count: result.count ?? 0 }));
        } catch {
            message.error(t("assets.importFailed"));
        } finally {
            setImporting(false);
        }
    };

    const exportLibrary = async () => {
        try { await exportAssets(workspaceAssets, t("assets.packageName")); }
        catch { message.error(t("cmf.exportFailed")); }
    };

    const confirmDelete = async () => {
        if (!deletingAsset || deleting) return;
        setDeleting(true);
        try {
            if (!showResult(await useAssetStore.getState().removeAssetAndSave(deletingAsset.id))) return;
            setPreviewId((id) => id === `own:${deletingAsset.id}` ? undefined : id);
            setDeletingAsset(null);
            message.success(t("assets.deleted"));
        } finally {
            setDeleting(false);
        }
    };

    return (
        <div className="flex h-full flex-col overflow-hidden bg-background text-foreground">
            <main className="min-h-0 flex-1 overflow-y-auto px-5 py-4 sm:px-8 sm:py-6 lg:px-10">
                <div className="flex w-full flex-col gap-4 sm:gap-5">
                    <header className="flex flex-wrap items-center justify-between gap-3 sm:items-end sm:gap-4">
                        <div>
                            <h1 className="text-xl font-semibold sm:text-2xl">{t("assets.title")}</h1>
                            <p className="mt-1 hidden text-sm text-muted-foreground sm:block">{t("assets.description")}</p>
                        </div>
                        <div className="flex flex-wrap gap-2">
                            <Button className="max-sm:w-8" icon={<FileUp className="size-4" />} aria-label={t("assets.import")} loading={importing} disabled={readOnly || !hydrated} title={readOnlyTitle || t("assets.import")} onClick={() => assetInput.current?.click()}><span className="hidden sm:inline">{t("assets.import")}</span></Button>
                            <Button className="max-sm:w-8" icon={<Download className="size-4" />} aria-label={t("assets.export")} title={t("assets.export")} disabled={!workspaceAssets.length} onClick={() => void exportLibrary()}><span className="hidden sm:inline">{t("assets.export")}</span></Button>
                            <Button type="primary" icon={<Plus className="size-4" />} disabled={readOnly || !hydrated} title={readOnlyTitle} onClick={() => setEditor({ asset: null })}>{t("assets.add")}</Button>
                        </div>
                    </header>
                    <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border pb-4">
                        <div role="group" aria-label={t("assets.type")} className="grid w-full grid-cols-3 items-center gap-2 sm:flex sm:w-auto sm:flex-wrap">
                            {kindOptions.map((kind) => <button type="button" key={kind} aria-pressed={kindFilter === kind}
                                className={`rounded-md border px-3 py-1.5 text-sm transition-colors focus-visible:outline-2 focus-visible:outline-foreground ${kindFilter === kind ? "border-foreground/20 bg-accent font-medium text-foreground" : "border-border bg-card text-muted-foreground hover:bg-muted/70 hover:text-foreground"}`}
                                onClick={() => { setPage(1); setKindFilter(kind); }}>
                                {kind === "all" ? t("common.all") : t(`assets.kinds.${kind}`)} <span className="ml-1 tabular-nums opacity-70">{counts[kind]}</span>
                            </button>)}
                        </div>
                        <div className="grid w-full min-w-0 max-w-full grid-cols-2 items-center gap-2 md:flex md:w-auto md:flex-wrap md:gap-3">
                            <Select className="w-full shrink-0 md:w-36" aria-label={t("assets.scope")} value={scope} options={(["all", "workspace", "shared"] as const).map((value) => ({ value, label: t(`assets.scopes.${value}`) }))} onChange={(value) => { setScope(value); setPage(1); }} />
                            <Input className="app-search-input col-span-2 min-w-0 !w-full max-md:-order-1 md:!w-72" aria-label={t("assets.search")} prefix={<Search className="size-4 text-muted-foreground" />} allowClear value={keyword} placeholder={t("assets.search")} onChange={(event) => { setPage(1); setKeyword(event.target.value); }} />
                            {(tags.length > 0 || tagFilter.length > 0) && <Select<string[]> mode="multiple" maxTagCount="responsive" showSearch={{ optionFilterProp: "label" }} className="w-full min-w-0 md:w-52" aria-label={t("assets.filterTags")} placeholder={t("assets.filterTags")} allowClear value={tagFilter} options={[...new Set([...tags, ...tagFilter])].map((tag) => ({ label: tag, value: tag }))} onChange={(next) => { setPage(1); setTagFilter(next); }} />}
                            {hasFilters && <Button className="col-span-2 shrink-0" onClick={clearFilters}>{t("assets.clearFilters")}</Button>}
                        </div>
                    </div>
                    {!hydrated ? <div className="py-16 text-center"><Spin /></div> : visible.length ? (
                        <div className={`grid gap-5 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 ${kindFilter === "background" ? "" : "2xl:grid-cols-5"}`}>
                            {visible.map(({ asset }) => <AssetCard key={`${asset.ownerWorkspaceId || "own"}:${asset.id}`} asset={asset} readOnly={readOnly} onOpen={() => setPreviewId(`${asset.ownerWorkspaceId || "own"}:${asset.id}`)} onEdit={() => setEditor({ asset })} onDelete={() => setDeletingAsset(asset)} />)}
                        </div>
                    ) : (
                        <Empty className="py-12" image={Empty.PRESENTED_IMAGE_SIMPLE} description={t(assets.length ? "assets.noMatch" : "assets.empty")}>
                            {assets.length ? <Button onClick={clearFilters}>{t("assets.clearFilters")}</Button> : <div className="flex flex-wrap justify-center gap-2">
                                <Button type="primary" icon={<Plus className="size-4" />} disabled={readOnly} title={readOnlyTitle} onClick={() => setEditor({ asset: null })}>{t("assets.add")}</Button>
                                <Button icon={<FileUp className="size-4" />} disabled={readOnly} title={readOnlyTitle} loading={importing} onClick={() => assetInput.current?.click()}>{t("assets.import")}</Button>
                            </div>}
                        </Empty>
                    )}
                    {filtered.length > 10 && <div className="flex justify-center pt-2">
                        <Pagination current={currentPage} pageSize={pageSize} total={filtered.length} showSizeChanger pageSizeOptions={[10, 20, 50, 100]} onChange={(nextPage, nextPageSize) => { setPage(nextPage); setPageSize(nextPageSize); }} />
                    </div>}
                </div>
            </main>

            <input ref={assetInput} type="file" accept="application/zip,.zip" hidden onChange={(event) => { void importZip(event.target.files?.[0]); event.target.value = ""; }} />
            <AssetDrawer asset={previewAsset} readOnly={readOnly} onClose={() => setPreviewId(undefined)} onEdit={(asset) => setEditor({ asset })} onDelete={setDeletingAsset} />
            {editor && <AssetEditorModal asset={editor.asset} initialKind={initialKind} readOnly={readOnly} onClose={() => setEditor(null)} />}
            <Modal title={t("assets.deleteTitle")} open={Boolean(deletingAsset)} onCancel={() => { if (!deleting) setDeletingAsset(null); }} onOk={confirmDelete}
                confirmLoading={deleting} okText={t("common.delete")} okButtonProps={{ danger: true, disabled: readOnly }} cancelText={t("common.cancel")}>
                {t("assets.deleteConfirm", { name: deletingAsset?.title })}
            </Modal>
        </div>
    );
}

function AssetCard({ asset, onOpen, ...actions }: AssetActionsProps & { onOpen: () => void }) {
    const { t } = useTranslation();
    const { coverSrc } = useAssetVisualPreview(asset);
    const summary = asset.kind === "background" ? asset.placement : asset.kind === "text" && !asset.note?.trim() ? "" : assetSummary(asset);
    const source = asset.builtIn ? t("assets.builtInSeries") : asset.source;
    return (
        <article className="flex min-w-0 flex-col overflow-hidden rounded-lg border border-border bg-card">
            <button type="button" className="flex w-full flex-1 flex-col text-left hover:bg-muted/40 focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-foreground" onClick={onOpen}>
                {asset.kind === "palette" ? <PaletteStrip swatches={asset.data.swatches} className="aspect-[4/3] w-full bg-muted" /> : asset.kind === "text" ? (
                    <span className="flex aspect-[4/3] w-full items-center bg-muted/50 p-4 text-sm leading-6 text-muted-foreground">
                        <span className="line-clamp-5 whitespace-pre-wrap break-words">{asset.data.content}</span>
                    </span>
                ) : coverSrc ? <img src={coverSrc} alt={asset.kind === "background" ? asset.title : ""} loading="lazy" className={asset.kind === "background" ? "aspect-[3/2] w-full bg-muted object-contain" : "aspect-[4/3] w-full bg-muted object-cover"} /> : <span className="grid aspect-[4/3] w-full place-items-center bg-muted text-sm text-muted-foreground">{t("assets.noCover")}</span>}
                <div className="w-full space-y-2 p-3">
                    <div className="flex min-w-0 items-start justify-between gap-2">
                        <h2 className="line-clamp-2 break-words text-sm font-semibold" title={asset.title}>{asset.title}</h2>
                        <Tag className="m-0 shrink-0 text-[11px]">{t(asset.kind === "background" ? "assets.backgroundReference" : `assets.kinds.${asset.kind}`)}</Tag>
                    </div>
                    {asset.shared && <p className="truncate text-xs text-muted-foreground">{asset.ownerWorkspaceName ? t("assets.sharedFrom", { name: asset.ownerWorkspaceName }) : t("assets.shared")}</p>}
                    {(source || summary) && <p className="line-clamp-2 break-words text-xs leading-5 text-muted-foreground">{[source, summary].filter(Boolean).join(" · ")}</p>}
                    {asset.kind === "material" && <div className="text-muted-foreground"><MaterialDetails material={asset.data.material} tint={asset.data.material.dyeable ? asset.data.material.tintColor : undefined} /></div>}
                    {Boolean(asset.tags?.length) && <div className="flex flex-wrap gap-1">{asset.tags.slice(0, 3).map((tag) => <Tag key={tag} className="m-0 max-w-full truncate text-[11px]" title={tag}>{tag}</Tag>)}</div>}
                </div>
            </button>
            <div className="flex flex-wrap items-center gap-1 border-t border-border px-2 py-1.5">
                <AssetActions asset={asset} {...actions} compact />
            </div>
        </article>
    );
}

function AssetDrawer({ asset, readOnly, onClose, onEdit, onDelete }: { asset: Asset | null; readOnly: boolean; onClose: () => void; onEdit: (asset: Asset) => void; onDelete: (asset: Asset) => void }) {
    const { t } = useTranslation();
    const { previewSrc } = useAssetVisualPreview(asset);
    return (
        <Drawer title={t("assets.details")} open={Boolean(asset)} size="large" onClose={onClose}
            footer={asset && <div className="flex flex-wrap gap-2"><AssetActions asset={asset} readOnly={readOnly} onEdit={() => onEdit(asset)} onDelete={() => onDelete(asset)} /></div>}>
            {asset && <div className="space-y-4">
                <div className="space-y-2">
                    <h2 className="break-words text-lg font-semibold">{asset.title}</h2>
                    <div className="flex flex-wrap gap-1">
                        <Tag className="m-0">{t(asset.kind === "background" ? "assets.backgroundReference" : `assets.kinds.${asset.kind}`)}</Tag>
                        {asset.shared && <Tag className="m-0">{asset.ownerWorkspaceName ? t("assets.sharedFrom", { name: asset.ownerWorkspaceName }) : t("assets.shared")}</Tag>}
                        {(asset.tags || []).map((tag) => <Tag key={tag} className="m-0 max-w-full truncate" title={tag}>{tag}</Tag>)}
                    </div>
                    {asset.source && <p className="break-words text-sm text-muted-foreground">{t("assets.fields.source")} · {asset.source}</p>}
                </div>
                {asset.kind === "palette" ? <>
                    <PaletteStrip swatches={asset.data.swatches} className="h-20 w-full rounded-lg bg-muted" />
                    <PaletteDetails palette={asset.data} />
                </> : asset.kind === "text" ? (
                    <p className="whitespace-pre-wrap break-words rounded-lg border border-border bg-muted/40 p-4 text-sm leading-6">{asset.data.content}</p>
                ) : <>
                    {previewSrc ? <Image src={previewSrc} preview={{ src: previewSrc }} alt={asset.title} className="max-h-[60dvh] rounded-lg object-contain" /> :
                        <p className="rounded-lg bg-muted p-4 text-sm text-muted-foreground">{t("assets.noCover")}</p>}
                    <p className="text-xs tabular-nums text-muted-foreground">{assetSummary(asset)}</p>
                    {asset.kind === "background" && asset.placement && <div>
                        <h3 className="text-sm text-muted-foreground">{t("assets.fields.placement")}</h3>
                        <p className="mt-1 break-words text-sm">{asset.placement}</p>
                    </div>}
                    {asset.kind === "material" && <div className="space-y-2 rounded-lg border border-border p-3">
                        <MaterialDetails material={asset.data.material} tint={asset.data.material.dyeable ? asset.data.material.tintColor : undefined} />
                        {asset.data.material.promptHint && <p className="whitespace-pre-wrap break-words text-sm text-muted-foreground">{asset.data.material.promptHint}</p>}
                    </div>}
                </>}
                {asset.note && <div>
                    <h3 className="text-sm text-muted-foreground">{t("assets.fields.note")}</h3>
                    <p className="mt-1 whitespace-pre-wrap break-words text-sm">{asset.note}</p>
                </div>}
            </div>}
        </Drawer>
    );
}

function AssetActions({ asset, readOnly, onEdit, onDelete, compact = false }: AssetActionsProps & { compact?: boolean }) {
    const { t, i18n } = useTranslation();
    const navigate = useNavigate();
    const copyText = useCopyText();
    const download = useMediaDownload();
    const canCopy = asset.kind === "text" || asset.kind === "palette";
    const copyLabel = asset.kind === "palette" ? "assets.copyPalette" : "assets.copyText";
    const mediaLabel = "assets.downloadImage";
    const own = isOwnAsset(asset);
    const showResult = useAssetMutationFeedback();
    const { message } = App.useApp();
    const [saving, setSaving] = useState(false);
    const [inserting, setInserting] = useState(false);
    const compactBackground = compact && asset.kind === "background";
    const readOnlyTitle = readOnly ? t("assets.readOnly") : undefined;
    const buttonProps = compactBackground ? { type: "text" as const } : compact ? { size: "small" as const } : {};
    const copyOrDownload = () => {
        if (asset.kind === "text") return copyText(asset.data.content, t("assets.textCopied"));
        if (asset.kind === "palette") return copyText(formatPaletteCopyText(asset, i18n.language), t("assets.paletteCopied"));
        const ext = asset.data.mimeType?.split("/")[1]?.split(/[;+]/)[0] || "png";
        void download({ url: asset.data.dataUrl || asset.coverUrl, storageKey: own ? asset.data.storageKey : undefined, kind: "image" }, `${asset.title || "asset"}.${ext}`);
    };
    const saveCopy = async () => {
        if (saving || readOnly) return;
        setSaving(true);
        try {
            const draft = await copyAssetToWorkspace(asset);
            if (showResult(await useAssetStore.getState().addAssetsAndSave([draft]))) message.success(t("assets.saved"));
        } catch (error) { message.error(error instanceof Error ? error.message : t("assets.saveFailed")); }
        finally { setSaving(false); }
    };
    const openBackground = async () => {
        const workspaceId = getActiveWorkspace()?.id;
        if (!workspaceId || inserting || readOnly) return;
        setInserting(true);
        try {
            const payload = await prepareAssetInsertPayload(asset);
            const result = await prepareWorkbenchAssetInsertion(payload, workspaceId);
            if ("text" in result || !result.promptBlock || workspaceId !== getActiveWorkspace()?.id) return;
            useWorkbenchAgentStore.getState().dispatchImage({
                workspaceId, run: false, references: [result.reference], prompt: result.promptBlock(imageReferenceLabel(0)),
            });
            navigate("/image");
        } catch (error) { message.error(error instanceof Error ? error.message : t("assets.addFailed")); }
        finally { setInserting(false); }
    };
    const toggleShared = async (shared: boolean) => {
        if (saving || readOnly || !own) return;
        setSaving(true);
        try { showResult(await useAssetStore.getState().updateAssetAndSave(asset.id, { shared })); }
        finally { setSaving(false); }
    };
    return <>
        {asset.kind === "background" && <div className={compact ? "mr-auto" : undefined}>
            <Button type={compact ? "text" : "primary"} disabled={readOnly || saving} loading={inserting} title={readOnlyTitle} icon={<ImagePlus className="size-4" />} onClick={() => void openBackground()}>{t("assets.useBackground")}</Button>
        </div>}
        {own ? <Button {...buttonProps} disabled={readOnly} title={readOnlyTitle || t("common.edit")} aria-label={t("common.edit")} icon={<PencilLine className="size-3.5" />} onClick={onEdit}>{!compactBackground && t("common.edit")}</Button> :
            (!compact || asset.builtIn) && <Button {...buttonProps} disabled={readOnly || inserting} loading={saving} title={t("assets.saveCopy")} aria-label={t("assets.saveCopy")} icon={<Copy className="size-3.5" />} onClick={() => void saveCopy()}>{!compactBackground && t("assets.saveCopy")}</Button>}
        <Button {...buttonProps} title={t(canCopy ? copyLabel : mediaLabel)} aria-label={compactBackground ? t(mediaLabel) : undefined} icon={canCopy ? <Copy className="size-3.5" /> : <Download className="size-3.5" />} onClick={copyOrDownload}>
            {!compactBackground && t(canCopy ? (compact ? "common.copy" : copyLabel) : (compact ? "common.download" : mediaLabel))}
        </Button>
        {own && <Button {...buttonProps} disabled={readOnly} title={readOnlyTitle || t("common.delete")} aria-label={t("common.delete")} danger icon={<Trash2 className="size-3.5" />} onClick={onDelete}>{!compactBackground && t("common.delete")}</Button>}
        {!compact && own && <label className="flex items-center gap-2 text-sm"><Switch size="small" aria-label={t("assets.share")} checked={asset.shared === true} disabled={readOnly} loading={saving} onChange={(shared) => void toggleShared(shared)} />{t("assets.share")}</label>}
    </>;
}
