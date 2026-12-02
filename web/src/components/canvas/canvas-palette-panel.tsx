import { useEffect, useMemo, useRef, useState } from "react";
import { App, Button, ColorPicker, Input, InputNumber, Modal, Select, Spin } from "antd";
import { saveAs } from "file-saver";
import { FileUp, Plus, Search, Trash2, X } from "lucide-react";
import { nanoid } from "nanoid";
import { useTranslation } from "react-i18next";

import { canvasThemes } from "@/lib/canvas-theme";
import {
    STANDARD_COLOR_BOOK_CATALOG,
    furnitureColorBook,
    getLoadedStandardColorBook,
    loadStandardColorBook,
    searchColorBook,
    type ColorBook,
    type ColorBookMeta,
} from "@/lib/color/color-books";
import { normalizeHex } from "@/lib/color/color-math";
import { useColorBookStore } from "@/stores/use-color-book-store";
import { useThemeStore } from "@/stores/use-theme-store";
import type { CanvasPaletteData, MaterialTintColor, PaletteSwatch } from "@/types/canvas";

const SWATCH_PAGE_SIZE = 120;

function formatBookLabel(meta: Pick<ColorBookMeta, "id" | "name" | "nameZh">, isZh: boolean, builtinLabel: string) {
    if (meta.id === furnitureColorBook.id) return builtinLabel;
    return isZh ? meta.nameZh || meta.name : meta.name;
}

export function ColorBookPicker({ onPick, tall = false }: { onPick: (color: MaterialTintColor & { name: string }) => void; tall?: boolean }) {
    const { t, i18n } = useTranslation();
    const isZh = i18n.language.startsWith("zh");
    const imported = useColorBookStore((state) => state.books);
    const [bookId, setBookId] = useState(furnitureColorBook.id);
    const [loadResult, setLoadResult] = useState<{ id: string; book: ColorBook | null }>();
    const [keyword, setKeyword] = useState("");
    const [family, setFamily] = useState("");
    const [visibleCount, setVisibleCount] = useState(SWATCH_PAGE_SIZE);
    const [managing, setManaging] = useState(false);

    const activeStandardMeta = STANDARD_COLOR_BOOK_CATALOG.find((entry) => entry.id === bookId);
    const activeCustom = activeStandardMeta ? undefined : imported.find((entry) => entry.id === bookId);
    const activeMeta = activeStandardMeta || activeCustom || STANDARD_COLOR_BOOK_CATALOG[0];
    const activeId = activeMeta.id;
    const cachedBook = activeCustom || getLoadedStandardColorBook(activeId);
    const book = cachedBook || (loadResult?.id === activeId ? loadResult.book : undefined);

    useEffect(() => {
        if (cachedBook) return;
        let cancelled = false;
        void loadStandardColorBook(activeId).catch(() => null).then((book) => {
            if (!cancelled) setLoadResult({ id: activeId, book });
        });
        return () => { cancelled = true; };
    }, [activeId, cachedBook]);

    const families = useMemo(() => [...new Set(book?.colors.flatMap((color) => color.family ? [color.family] : []))], [book]);
    const activeFamily = bookId === activeId && families.includes(family) ? family : "";
    const colors = useMemo(() => book ? searchColorBook(book, keyword, activeFamily) : [], [book, keyword, activeFamily]);

    const selectOptions = useMemo(() => {
        const toOpt = (meta: ColorBookMeta) => ({
            value: meta.id,
            label: `${formatBookLabel(meta, isZh, t("cmf.builtinBook"))} (${meta.count})`,
        });
        const groups = [
            { label: t("cmf.systemGroups.builtin"), options: STANDARD_COLOR_BOOK_CATALOG.filter((m) => m.system === "builtin").map(toOpt) },
            { label: t("cmf.systemGroups.fhi"), options: STANDARD_COLOR_BOOK_CATALOG.filter((m) => m.system === "pantone-tcx" || m.system === "pantone-tpg").map(toOpt) },
            { label: t("cmf.systemGroups.ral"), options: STANDARD_COLOR_BOOK_CATALOG.filter((m) => m.system === "ral").map(toOpt) },
            { label: t("cmf.systemGroups.pms"), options: STANDARD_COLOR_BOOK_CATALOG.filter((m) => m.system === "pantone-c" || m.system === "pantone-u").map(toOpt) },
        ].filter((group) => group.options.length > 0);
        if (imported.length) {
            groups.push({
                label: t("cmf.systemGroups.custom"),
                options: imported.map((entry) => ({ value: entry.id, label: `${entry.name} (${entry.colors.length})` })),
            });
        }
        return groups;
    }, [imported, isZh, t]);

    const substrate = isZh ? activeMeta.substrateZh || activeMeta.substrate : activeMeta.substrate;
    const applications = isZh ? activeMeta.applicationsZh || activeMeta.applications : activeMeta.applications;
    const isStandardReference = activeMeta.id !== furnitureColorBook.id && Boolean(activeStandardMeta);
    const selectBook = (id: string) => {
        if (id !== bookId) setLoadResult(undefined);
        setBookId(id);
        setFamily("");
        setVisibleCount(SWATCH_PAGE_SIZE);
    };

    return <div className="min-w-0 space-y-3">
        <div className="flex flex-wrap items-center gap-3">
            <Select aria-label={t("cmf.colorBook")} value={activeId} options={selectOptions} onChange={selectBook} className={`w-full ${tall ? "sm:w-60" : "sm:w-64"}`} popupMatchSelectWidth={false} />
            <Input aria-label={t("cmf.search")} className={`app-search-input flex-1 ${tall ? "min-w-48 basis-48" : "min-w-0 basis-40"}`} prefix={<Search className="size-3.5 text-muted-foreground" />} placeholder={t("cmf.search")} allowClear value={keyword} onChange={(event) => { setKeyword(event.target.value); setVisibleCount(SWATCH_PAGE_SIZE); }} />
            <Button icon={<FileUp className="size-4" />} onClick={() => setManaging(true)}>{t("cmf.manageBooks")}</Button>
        </div>
        {(substrate || applications) ? <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1 text-xs text-muted-foreground">
            <span className="min-w-0">{[substrate, applications].filter(Boolean).join(" · ")}</span>
            {isStandardReference ? <span className="opacity-80">{t("cmf.screenReferenceHint")}</span> : null}
        </div> : null}
        {families.length ? <div className="flex flex-wrap gap-2">
            {["", ...families].map((value) => <button type="button" key={value} aria-pressed={activeFamily === value} className={`max-w-full break-words rounded-md border px-3 py-1.5 text-xs transition-colors ${activeFamily === value ? "border-foreground/20 bg-accent font-medium text-foreground" : "border-border bg-card text-muted-foreground hover:bg-muted/70 hover:text-foreground"}`} onClick={() => { setFamily(value); setVisibleCount(SWATCH_PAGE_SIZE); }}>{value ? t(`cmf.families.${value}`, { defaultValue: value }) : t("common.all")}</button>)}
        </div> : null}
        {book ? (
            <div
                key={JSON.stringify([activeId, keyword, activeFamily])}
                className={`thin-scrollbar grid grid-cols-[repeat(auto-fill,minmax(118px,1fr))] gap-2.5 overflow-auto pr-1 ${tall ? "max-h-72" : "max-h-52"}`}
                aria-label={t("cmf.colorBook")}
                onScroll={(event) => {
                    const el = event.currentTarget;
                    if (visibleCount < colors.length && el.scrollTop + el.clientHeight >= el.scrollHeight - 80) {
                        setVisibleCount((cur) => Math.min(colors.length, cur + SWATCH_PAGE_SIZE));
                    }
                }}
            >
                {colors.slice(0, visibleCount).map((entry, index) => {
                    const name = isZh ? entry.nameZh || entry.name : entry.name;
                    const detail = name.toUpperCase() === `PANTONE ${entry.code.toUpperCase()}` || name === entry.code ? entry.hex : name;
                    const labInfo = entry.lab ? ` · Lab(${entry.lab.join(", ")})` : "";
                    const label = `${entry.code} · ${name} · ${entry.hex}${labInfo}`;
                    return <button type="button" key={`${entry.code}:${index}`} title={label} aria-label={label} className="min-w-0 rounded-md p-1.5 text-left transition-colors hover:bg-accent/60" onClick={() => onPick({ code: entry.code, name: entry.name, nameZh: entry.nameZh, hex: entry.hex, book: book.name })}>
                        <span className="block h-8 rounded border border-border" style={{ backgroundColor: entry.hex }} />
                        <span className="mt-1 block break-words text-[11px] leading-snug">{entry.code}</span>
                        <span className="block truncate text-[11px] leading-snug text-muted-foreground">{detail}</span>
                    </button>;
                })}
                {visibleCount < colors.length ? (
                    <div className="col-span-full flex justify-center py-1">
                        <Button size="small" onClick={() => setVisibleCount((cur) => Math.min(colors.length, cur + SWATCH_PAGE_SIZE))}>
                            {t("cmf.loadMoreColors", { count: colors.length - visibleCount })}
                        </Button>
                    </div>
                ) : null}
            </div>
        ) : book === null ? (
            <p role="alert" className="text-xs text-muted-foreground">{t("cmf.loadBookFailed")}</p>
        ) : <div role="status" aria-label={t("common.loading")} className="flex h-40 items-center justify-center"><Spin size="small" /></div>}
        {book && !colors.length ? <p className="text-xs text-muted-foreground">{t("cmf.noColors")}</p> : null}
        <ColorBookManagerModal open={managing} onClose={() => setManaging(false)} onImport={(id) => { selectBook(id); setKeyword(""); }} />
    </div>;
}

export function ColorBookManagerModal({ open, onClose, onImport }: { open: boolean; onClose: () => void; onImport: (id: string) => void }) {
    const { t, i18n } = useTranslation();
    const isZh = i18n.language.startsWith("zh");
    const { message } = App.useApp();
    const { books, importBook, exportBookAsync, removeBook } = useColorBookStore();
    const fileInput = useRef<HTMLInputElement>(null);
    const [format, setFormat] = useState<"json" | "csv" | "ase">("json");
    const [busy, setBusy] = useState(false);
    const [exportingId, setExportingId] = useState<string | null>(null);
    const importFile = async (file?: File) => {
        if (!file) return;
        setBusy(true);
        try {
            const book = await importBook(file);
            onImport(book.id);
            message.success(t("cmf.bookImported", { count: book.colors.length }));
        } catch { message.error(t("cmf.importFailed")); }
        finally { setBusy(false); }
    };
    const handleExport = async (id: string, fileName: string) => {
        setExportingId(id);
        try {
            const blob = await exportBookAsync(id, format);
            if (blob) saveAs(blob, `${fileName}.${format}`);
            else message.error(t("cmf.exportBookFailed"));
        } catch {
            message.error(t("cmf.exportBookFailed"));
        } finally {
            setExportingId(null);
        }
    };
    const rows: ColorBookMeta[] = [
        ...STANDARD_COLOR_BOOK_CATALOG,
        ...books.map((book) => ({ ...book, count: book.colors.length })),
    ];
    return <Modal title={t("cmf.manageBooks")} open={open} onCancel={onClose} footer={null} destroyOnHidden modalRender={(modal) => <div data-canvas-shortcuts-ignore data-canvas-no-zoom>{modal}</div>}>
        <div className="mb-4 flex flex-wrap items-center justify-between gap-2.5">
            <Button loading={busy} icon={<FileUp className="size-4" />} onClick={() => fileInput.current?.click()}>{t("cmf.importBook")}</Button>
            <Select aria-label={t("cmf.exportFormat")} value={format} onChange={setFormat} options={["json", "csv", "ase"].map((extension) => ({ value: extension, label: extension.toUpperCase() }))} className="w-28" />
            <input ref={fileInput} type="file" accept=".json,.csv,.ase" hidden onChange={(event) => { void importFile(event.target.files?.[0]); event.target.value = ""; }} />
        </div>
        <ul className="thin-scrollbar max-h-80 divide-y divide-border overflow-auto">
            {rows.map((book) => {
                const name = formatBookLabel(book, isZh, t("cmf.builtinBook"));
                const sub = [book.systemLabel, isZh ? book.substrateZh || book.substrate : book.substrate].filter(Boolean).join(" · ");
                return <li key={book.id} className="flex items-center gap-2 py-2.5">
                    <div className="min-w-0 flex-1">
                        <div className="truncate text-sm" title={name}>{name} <small className="text-muted-foreground">{book.count}</small></div>
                        {sub ? <div className="truncate text-xs text-muted-foreground">{sub}</div> : null}
                    </div>
                    <Button size="small" loading={exportingId === book.id} disabled={exportingId !== null && exportingId !== book.id} onClick={() => { void handleExport(book.id, name); }}>{t("assets.export")}</Button>
                    {!book.builtin ? <Button size="small" danger aria-label={`${t("common.delete")} ${name}`} icon={<Trash2 className="size-3.5" />} onClick={() => { void removeBook(book.id).catch(() => message.error(t("cmf.deleteBookFailed"))); }} /> : null}
                </li>;
            })}
        </ul>
    </Modal>;
}

export function PaletteFields({ palette, onChange, tall = false }: { palette: CanvasPaletteData; onChange: (value: CanvasPaletteData) => void; tall?: boolean }) {
    const { t, i18n } = useTranslation();
    const [selected, setSelected] = useState<string>();
    const update = (id: string, patch: Partial<PaletteSwatch>) => onChange({ ...palette, swatches: palette.swatches.map((swatch) => swatch.id === id ? { ...swatch, ...patch } : swatch) });
    const add = (color: MaterialTintColor & { name: string }) => {
        const id = nanoid();
        onChange({ ...palette, swatches: [...palette.swatches, { ...color, id, ratio: 1 }] });
        setSelected(id);
    };
    return <div className="space-y-3">
        <div className="space-y-2.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-sm font-medium">{t("cmf.swatches")}</span>
                <div className="flex flex-wrap items-center gap-2">
                    <Button className={!selected ? "!border-foreground/20 !bg-accent font-medium" : ""} aria-pressed={!selected} onClick={() => setSelected(undefined)}>{t("cmf.addFromBook")}</Button>
                    <Button icon={<Plus className="size-4" />} onClick={() => add({ hex: furnitureColorBook.colors[0].hex, name: t("cmf.customColor") })}>{t("cmf.addSwatch")}</Button>
                </div>
            </div>
            <div className="thin-scrollbar max-h-56 space-y-2 overflow-auto pr-1">
                {palette.swatches.map((swatch, index) => {
                    const name = i18n.language.startsWith("zh") ? swatch.nameZh || swatch.name : swatch.name;
                    return <div key={swatch.id} className={`flex flex-wrap items-center gap-2.5 rounded-lg border px-2.5 py-1.5 transition-colors ${selected === swatch.id ? "border-foreground/20 bg-accent/80" : "border-border/70 bg-muted/25"}`}>
                        <Button className={`w-11 shrink-0 !px-1.5 ${selected === swatch.id ? "!border-foreground/25 !bg-card font-medium" : ""}`} aria-pressed={selected === swatch.id} title={[swatch.code, name, swatch.hex].filter(Boolean).join(" · ")} onClick={() => setSelected((cur) => (cur === swatch.id ? undefined : swatch.id))}>{`C${index + 1}`}</Button>
                        <ColorPicker aria-label={`${t("cmf.swatchColor")} C${index + 1}`} value={normalizeHex(swatch.hex) || "#000000"} disabledAlpha onChangeComplete={(value) => { const hex = normalizeHex(value.toHexString()); if (hex && hex !== swatch.hex) update(swatch.id, { hex, code: undefined, book: undefined, name: t("cmf.customColor"), nameZh: undefined }); }} />
                        <span className="w-24 shrink-0 break-words text-xs text-muted-foreground" title={name}>{swatch.code || name}</span>
                        <Input aria-label={`${t("cmf.role")} C${index + 1}`} placeholder={t("cmf.role")} value={swatch.role || ""} onChange={(event) => update(swatch.id, { role: event.target.value })} className="min-w-36 flex-1" />
                        <InputNumber aria-label={`${t("cmf.weight")} C${index + 1}`} value={swatch.ratio} className="!w-22 shrink-0" onChange={(ratio) => { if (ratio && ratio > 0) update(swatch.id, { ratio }); }} />
                        <Button danger className="shrink-0" aria-label={`${t("common.delete")} C${index + 1}`} icon={<Trash2 className="size-4" />} onClick={() => { if (selected === swatch.id) setSelected(undefined); onChange({ ...palette, swatches: palette.swatches.filter(({ id }) => id !== swatch.id) }); }} />
                    </div>;
                })}
            </div>
            <Input aria-label={t("cmf.paletteNote")} placeholder={t("cmf.paletteNote")} value={palette.note || ""} onChange={(event) => onChange({ ...palette, note: event.target.value })} />
        </div>
        <div className="border-t border-border pt-3">
            <ColorBookPicker tall={tall} onPick={(color) => selected && palette.swatches.some(({ id }) => id === selected) ? update(selected, color) : add(color)} />
        </div>
    </div>;
}

export function CanvasPalettePanel({ palette, onChange, onClose }: { palette: CanvasPaletteData; onChange: (value: CanvasPaletteData) => void; onClose: () => void }) {
    const theme = canvasThemes[useThemeStore((state) => state.theme)];
    const { t } = useTranslation();
    return <section data-canvas-no-zoom className="thin-scrollbar max-h-[54dvh] w-full overflow-auto overscroll-contain rounded-xl border p-4" style={{ background: theme.toolbar.panel, borderColor: theme.toolbar.border, color: theme.node.text }} onMouseDown={(event) => event.stopPropagation()} onPointerDown={(event) => event.stopPropagation()} onWheel={(event) => event.stopPropagation()}>
        <div className="mb-3 flex items-center justify-between"><h3 className="text-sm font-medium">{t("canvas.nodeTypes.palette")}</h3><Button type="text" size="small" aria-label={t("canvas.createMenu.close")} icon={<X className="size-4" />} onClick={onClose} /></div>
        <PaletteFields palette={palette} onChange={onChange} />
    </section>;
}
