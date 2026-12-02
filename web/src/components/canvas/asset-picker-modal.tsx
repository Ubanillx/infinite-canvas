import { useMemo, useState } from "react";
import { Button, Empty, Image, Input, Modal, Pagination, Tag } from "antd";
import { Search } from "lucide-react";
import { useTranslation } from "react-i18next";

import { assetSearchText, useAssetVisualPreview } from "@/lib/assets/asset-helpers";
import { assetKinds, useAssetStore, type Asset, type MaterialAsset, type PaletteAsset } from "@/stores/use-asset-store";
import { MaterialDetails, PaletteDetails, PaletteStrip } from "./nodes/palette-material-nodes";

export type InsertAssetPayload = { kind: "text"; content: string; title: string } | { kind: "image"; dataUrl: string; title: string; storageKey?: string } | { kind: "video"; url: string; title: string; storageKey?: string; width?: number; height?: number }
    | Pick<PaletteAsset, "kind" | "title" | "data"> | (Pick<MaterialAsset, "kind" | "title" | "data"> & { assetId: string });

export function buildInsertPayload(asset: Asset): InsertAssetPayload {
    if (asset.kind === "text") return { kind: "text", content: asset.data.content, title: asset.title };
    if (asset.kind === "video") return { kind: "video", url: asset.data.url, storageKey: asset.data.storageKey, title: asset.title, width: asset.data.width, height: asset.data.height };
    if (asset.kind === "palette") return { kind: "palette", title: asset.title, data: asset.data };
    if (asset.kind === "material") return { kind: "material", title: asset.title, data: asset.data, assetId: asset.id };
    return { kind: "image", dataUrl: asset.data.dataUrl, storageKey: asset.data.storageKey, title: asset.title };
}

type Props = {
    open: boolean;
    defaultTab?: string;
    flat?: boolean;
    onInsert: (payload: InsertAssetPayload) => void;
    onClose: () => void;
};

export function AssetPickerModal({ open, onInsert, onClose, flat = false }: Props) {
    const { t } = useTranslation();
    return (
        <Modal title={t("canvas.assetPicker.title")} open={open} onCancel={onClose} footer={null} width={flat ? "min(1360px, calc(100vw - 48px))" : 860} centered={flat} destroyOnHidden modalRender={(modal) => <div data-canvas-shortcuts-ignore data-canvas-no-zoom>{modal}</div>} classNames={flat ? { root: "image-workbench-overlay", body: "[&_button]:!shadow-none" } : undefined} styles={{ body: { padding: flat ? 0 : "0 24px 24px", height: flat ? "min(76dvh, 900px)" : "min(70dvh, 680px)" }, ...(flat ? { container: { boxShadow: "none", border: "1px solid var(--border)" } } : {}) }}>
            <MyAssetsTab onInsert={onInsert} flat={flat} />
        </Modal>
    );
}

const PAGE_SIZE = 8;

function PickerCard({ asset, onPreview, onInsert }: { asset: Asset; onPreview: () => void; onInsert: () => void }) {
    const { t } = useTranslation();
    const { coverSrc } = useAssetVisualPreview(asset);
    return (
        <div className="group overflow-hidden rounded-lg border border-border bg-card">
            <button type="button" className="block w-full text-left transition hover:bg-muted/40 focus-visible:bg-muted/40 focus-visible:outline-none" onClick={onPreview} aria-label={`${t("canvas.sidePanel.preview")}：${asset.title}`}>
                {asset.kind === "palette" ? <PaletteStrip swatches={asset.data.swatches} className="aspect-[4/3] w-full" /> : coverSrc ? (
                    <img src={coverSrc} alt="" className="aspect-[4/3] w-full object-cover" />
                ) : (
                    <div className="flex aspect-[4/3] items-center justify-center bg-muted p-3 text-center text-xs leading-5 text-muted-foreground">{asset.title}</div>
                )}
                <div className="flex items-center justify-between gap-2 p-2.5">
                    <span className="line-clamp-1 text-xs font-medium text-foreground">{asset.title}</span>
                    <Tag className="m-0 shrink-0 text-[10px]">{t(`assets.kinds.${asset.kind}`)}</Tag>
                </div>
                {asset.kind === "material" && <div className="px-2.5 pb-2.5 text-muted-foreground"><MaterialDetails material={asset.data.material} tint={asset.data.material.dyeable ? asset.data.material.tintColor : undefined} /></div>}
            </button>
            <div className="border-t border-border p-2">
                <button type="button" onClick={onInsert} className="h-8 w-full rounded-md border border-border bg-card text-xs font-medium text-foreground transition hover:bg-muted focus-visible:bg-muted focus-visible:outline-none">{t("canvas.assetPicker.insert")}</button>
            </div>
        </div>
    );
}

function MyAssetsTab({ onInsert, flat }: { onInsert: (payload: InsertAssetPayload) => void; flat: boolean }) {
    const { t } = useTranslation();
    const assets = useAssetStore((state) => state.assets);
    const [keyword, setKeyword] = useState("");
    const [kindFilter, setKindFilter] = useState("all");
    const [page, setPage] = useState(1);
    const [previewAsset, setPreviewAsset] = useState<Asset | null>(null);
    const kindOptions = ["all", ...(flat ? ["text", "image", "video"] : assetKinds)];

    const filtered = useMemo(() => {
        const query = keyword.trim().toLowerCase();
        return assets
            .filter((a) => !flat || (a.kind !== "palette" && a.kind !== "material"))
            .filter((a) => kindFilter === "all" || a.kind === kindFilter)
            .filter((a) => !query || assetSearchText(a).includes(query));
    }, [assets, keyword, kindFilter, flat]);

    const currentPage = Math.min(page, Math.max(1, Math.ceil(filtered.length / PAGE_SIZE)));
    const visible = filtered.slice((currentPage - 1) * PAGE_SIZE, currentPage * PAGE_SIZE);
    const hasFilters = Boolean(keyword.trim() || kindFilter !== "all");

    const imageAsset = previewAsset?.kind === "image" || previewAsset?.kind === "material" ? previewAsset : null;
    const { coverSrc, previewSrc } = useAssetVisualPreview(previewAsset);

    return (
        <div className="flex h-full min-h-0 flex-col gap-4">
            <div className="flex flex-col items-stretch gap-3">
                <Input
                    className="app-search-input !h-10 !w-full !rounded-lg"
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
                <div role="group" aria-label={t("assets.type")} className="flex flex-wrap gap-1.5">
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
                {visible.length ? (
                    <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
                        {visible.map((asset) => (
                            <PickerCard key={asset.id} asset={asset} onPreview={() => setPreviewAsset(asset)} onInsert={() => onInsert(buildInsertPayload(asset))} />
                        ))}
                    </div>
                ) : (
                    <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={t(hasFilters ? "assets.noMatch" : "canvas.assetPicker.empty")} className="py-8">
                        {hasFilters && <Button onClick={() => { setKeyword(""); setKindFilter("all"); setPage(1); }}>{t("assets.clearFilters")}</Button>}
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
                {previewAsset?.kind === "video" ? <video src={previewSrc} poster={coverSrc || undefined} controls className="max-h-[70dvh] w-full rounded-md" /> : null}
                {previewAsset?.kind === "text" ? <div className="thin-scrollbar max-h-[70dvh] overflow-y-auto whitespace-pre-wrap break-words text-sm leading-6">{previewAsset.data.content}</div> : null}
                {previewAsset?.kind === "palette" ? <div className="space-y-3"><PaletteStrip swatches={previewAsset.data.swatches} className="h-20 rounded" /><PaletteDetails palette={previewAsset.data} /></div> : null}
            </Modal>
        </div>
    );
}
