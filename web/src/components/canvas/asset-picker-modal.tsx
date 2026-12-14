import { useMemo, useRef, useState } from "react";
import { App, Button, Empty, Image, Input, Modal, Pagination, Select, Tag } from "antd";
import { Search } from "lucide-react";
import { useTranslation } from "react-i18next";

import { assetMatchesTags, assetSearchText, prepareAssetInsertPayload, useAssetVisualPreview, type InsertAssetPayload } from "@/lib/assets/asset-helpers";
import { assetKinds, useVisibleAssets, type Asset } from "@/stores/use-asset-store";
import { getActiveWorkspace } from "@/lib/workspace";
import { MaterialDetails, PaletteDetails, PaletteStrip } from "./nodes/palette-material-nodes";

export { buildInsertPayload, type InsertAssetPayload } from "@/lib/assets/asset-helpers";

type Props = {
    open: boolean;
    flat?: boolean;
    onInsert: (payload: InsertAssetPayload) => void | Promise<void>;
    onClose: () => void;
};

export function AssetPickerModal({ open, onInsert, onClose, flat = false }: Props) {
    const { t } = useTranslation();
    const { message } = App.useApp();
    const [inserting, setInserting] = useState(false);
    const insertPending = useRef(false);
    const insert = async (asset: Asset) => {
        if (insertPending.current) return;
        insertPending.current = true;
        setInserting(true);
        try { await onInsert(await prepareAssetInsertPayload(asset)); }
        catch (error) { message.error(error instanceof Error ? error.message : t("assets.addFailed")); }
        finally { insertPending.current = false; setInserting(false); }
    };
    return (
        <Modal title={t("canvas.assetPicker.title")} open={open} onCancel={() => { if (!insertPending.current) onClose(); }} footer={null} width={flat ? "min(1360px, calc(100vw - 48px))" : 860} centered={flat} destroyOnHidden modalRender={(modal) => <div data-canvas-shortcuts-ignore data-canvas-no-zoom>{modal}</div>} classNames={flat ? { root: "image-workbench-overlay", body: "[&_button]:!shadow-none" } : undefined} styles={{ body: { padding: flat ? 0 : "0 24px 24px", height: flat ? "min(76dvh, 900px)" : "min(70dvh, 680px)" }, ...(flat ? { container: { boxShadow: "none", border: "1px solid var(--border)" } } : {}) }}>
            <MyAssetsTab onInsert={insert} inserting={inserting} flat={flat} />
        </Modal>
    );
}

const PAGE_SIZE = 8;
const kindOptions = ["all", ...assetKinds] as const;

function PickerCard({ asset, onPreview, onInsert, disabled }: { asset: Asset; onPreview: () => void; onInsert: () => void; disabled: boolean }) {
    const { t } = useTranslation();
    const { coverSrc } = useAssetVisualPreview(asset);
    return (
        <div className="group flex min-w-0 flex-col overflow-hidden rounded-lg border border-border bg-card">
            <button type="button" className="flex w-full flex-1 flex-col text-left transition hover:bg-muted/40 focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-ring" onClick={onPreview} aria-label={`${t("canvas.sidePanel.preview")}：${asset.title}`}>
                {asset.kind === "palette" ? <PaletteStrip swatches={asset.data.swatches} className="aspect-[4/3] w-full" /> : coverSrc ? (
                    <img src={coverSrc} alt="" loading="lazy" decoding="async" className={asset.kind === "background" ? "aspect-[3/2] w-full bg-muted object-contain" : "aspect-[4/3] w-full object-cover"} />
                ) : (
                    <div className="flex aspect-[4/3] w-full items-center justify-center bg-muted p-3 text-center text-xs leading-5 text-muted-foreground">{asset.title}</div>
                )}
                <div className="flex w-full items-center justify-between gap-2 p-2.5">
                    <span className="line-clamp-2 min-w-0 wrap-anywhere text-xs font-medium text-foreground" title={asset.title}>{asset.title}</span>
                    <Tag className="m-0 shrink-0 text-[10px]">{t(`assets.kinds.${asset.kind}`)}</Tag>
                </div>
                {asset.kind === "background" && Boolean(asset.tags?.length) && <p className="w-full truncate px-2.5 pb-2 text-xs text-muted-foreground">{asset.tags.slice(0, 3).join(" · ")}</p>}
                {asset.kind === "background" && asset.placement && <p className="mx-2.5 mb-2.5 line-clamp-2 break-words text-xs leading-5 text-muted-foreground">{asset.placement}</p>}
                {asset.ownerWorkspaceName && <p className="w-full truncate px-2.5 pb-2 text-[11px] text-muted-foreground">{t("assets.sharedFrom", { name: asset.ownerWorkspaceName })}</p>}
                {asset.kind === "material" && <div className="px-2.5 pb-2.5 text-muted-foreground"><MaterialDetails material={asset.data.material} tint={asset.data.material.dyeable ? asset.data.material.tintColor : undefined} /></div>}
            </button>
            <div className="border-t border-border p-2">
                <button type="button" disabled={disabled} onClick={onInsert} className="min-h-8 w-full rounded-md text-xs font-medium text-foreground transition hover:bg-muted focus-visible:outline-2 focus-visible:outline-ring disabled:opacity-50">{t(asset.kind === "background" ? "assets.useBackground" : "canvas.assetPicker.insert")}</button>
            </div>
        </div>
    );
}

function MyAssetsTab({ onInsert, inserting, flat }: { onInsert: (asset: Asset) => Promise<void>; inserting: boolean; flat: boolean }) {
    const { t } = useTranslation();
    const assets = useVisibleAssets();
    const readOnly = getActiveWorkspace()?.role === "viewer";
    const [keyword, setKeyword] = useState("");
    const [kindFilter, setKindFilter] = useState<(typeof kindOptions)[number]>("all");
    const [tagFilter, setTagFilter] = useState<string[]>([]);
    const [page, setPage] = useState(1);
    const [previewAsset, setPreviewAsset] = useState<Asset | null>(null);
    const tags = useMemo(() => {
        const source = kindFilter === "background" ? assets.filter((asset) => asset.kind === "background") : assets;
        return [...new Set([...source.flatMap((asset) => asset.tags || []), ...tagFilter])].sort();
    }, [assets, kindFilter, tagFilter]);

    const filtered = useMemo(() => {
        const query = keyword.trim().toLowerCase();
        return assets
            .filter((a) => (kindFilter === "all" || a.kind === kindFilter) && assetMatchesTags(a, tagFilter))
            .filter((a) => !query || assetSearchText(a).includes(query));
    }, [assets, keyword, kindFilter, tagFilter]);

    const currentPage = Math.min(page, Math.max(1, Math.ceil(filtered.length / PAGE_SIZE)));
    const visible = filtered.slice((currentPage - 1) * PAGE_SIZE, currentPage * PAGE_SIZE);
    const hasFilters = Boolean(keyword.trim() || kindFilter !== "all" || tagFilter.length);

    const imageAsset = previewAsset && previewAsset.kind !== "text" && previewAsset.kind !== "palette" ? previewAsset : null;
    const { previewSrc } = useAssetVisualPreview(previewAsset);

    return (
        <div className="flex h-full min-h-0 flex-col gap-4">
            <div className="flex shrink-0 flex-col items-stretch gap-3">
                <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
                    <Input
                        className="app-search-input !h-10 min-w-0 flex-1 !rounded-lg"
                        size="large"
                        prefix={<Search className="size-4 text-muted-foreground" />}
                        placeholder={t("canvas.assetPicker.search")}
                        aria-label={t("canvas.assetPicker.search")}
                        value={keyword}
                        allowClear
                        onChange={(e) => {
                            setPage(1);
                            setKeyword(e.target.value);
                        }}
                    />
                    <Select<string[]> mode="multiple" maxTagCount="responsive" showSearch={{ optionFilterProp: "label" }} allowClear
                        className="w-full min-w-0 sm:w-60" aria-label={t("assets.filterTags")} placeholder={t("assets.filterTags")}
                        value={tagFilter} options={tags.map((tag) => ({ label: tag, value: tag }))}
                        onChange={(next) => { setPage(1); setTagFilter(next); }} />
                </div>
                <div role="group" aria-label={t("assets.type")} className="grid grid-cols-3 gap-1.5 sm:flex sm:flex-wrap">
                    {kindOptions.map((option) => (
                        <button
                            type="button"
                            key={option}
                            aria-pressed={kindFilter === option}
                            className={`rounded-md border px-3 py-1 text-xs transition-colors focus-visible:outline-2 focus-visible:outline-foreground ${kindFilter === option ? "border-foreground/20 bg-accent font-medium text-foreground" : "border-border bg-card text-muted-foreground hover:bg-muted/70 hover:text-foreground"}`}
                            onClick={() => {
                                setPage(1);
                                setKindFilter(option);
                            }}
                        >
                            {option === "all" ? t("common.all") : t(`assets.kinds.${option}`)}
                        </button>
                    ))}
                </div>
            </div>

            <div className="thin-scrollbar min-h-0 flex-1 overflow-y-auto pr-1">
                {kindFilter === "background" && flat && visible.length > 0 && <p className="mb-3 text-xs leading-5 text-muted-foreground">{t("assets.backgroundUsage")}</p>}
                {visible.length ? (
                    <div className={`grid gap-3 ${kindFilter === "background" ? "grid-cols-1 sm:grid-cols-2 lg:grid-cols-4" : "grid-cols-2 sm:grid-cols-4"}`}>
                        {visible.map((asset) => (
                            <PickerCard key={`${asset.ownerWorkspaceId || "own"}:${asset.id}`} asset={asset} disabled={inserting || readOnly} onPreview={() => setPreviewAsset(asset)} onInsert={() => void onInsert(asset)} />
                        ))}
                    </div>
                ) : (
                    <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={t(hasFilters ? "assets.noMatch" : "canvas.assetPicker.empty")} className="py-8">
                        {hasFilters && <Button onClick={() => { setKeyword(""); setKindFilter("all"); setTagFilter([]); setPage(1); }}>{t("assets.clearFilters")}</Button>}
                    </Empty>
                )}
            </div>

            {filtered.length > PAGE_SIZE && (
                <div className="flex justify-center">
                    <Pagination size="small" current={currentPage} pageSize={PAGE_SIZE} total={filtered.length} onChange={setPage} showSizeChanger={false} />
                </div>
            )}
            {imageAsset ? <Image src={previewSrc} alt={imageAsset.title} style={{ display: "none" }} preview={{ open: true, src: previewSrc, onOpenChange: (open) => !open && setPreviewAsset(null) }} /> : null}
            <Modal title={previewAsset?.title} open={!!previewAsset && !imageAsset} onCancel={() => setPreviewAsset(null)} footer={null} width={720} centered destroyOnHidden classNames={flat ? { root: "image-workbench-overlay" } : undefined} styles={flat ? { container: { boxShadow: "none", border: "1px solid var(--border)" } } : undefined}>
                {previewAsset?.kind === "text" ? <div className="thin-scrollbar max-h-[70dvh] overflow-y-auto whitespace-pre-wrap break-words text-sm leading-6">{previewAsset.data.content}</div> : null}
                {previewAsset?.kind === "palette" ? <div className="space-y-3"><PaletteStrip swatches={previewAsset.data.swatches} className="h-20 rounded" /><PaletteDetails palette={previewAsset.data} /></div> : null}
            </Modal>
        </div>
    );
}
