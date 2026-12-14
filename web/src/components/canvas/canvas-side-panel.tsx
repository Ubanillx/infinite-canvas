import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent, type ReactNode } from "react";
import { App, Image, Input, Popconfirm, Select, Spin, Tooltip } from "antd";
import { useQueries, type UseQueryResult } from "@tanstack/react-query";
import { BookOpen, Check, ChevronRight, Download, Eye, FileText, Image as ImageIcon, LayoutGrid, ListChecks, MessageSquarePlus, Mountain, Music2, Palette, Plus, Rows3, Search, Settings2, Square, SwatchBook, Trash2, Type, Video } from "lucide-react";
import { useAgentStore } from "@/stores/use-agent-store";
import { motion } from "motion/react";
import { useTranslation } from "react-i18next";

import { assetMatchesTags, assetSearchText, assetSummary, prepareAssetInsertPayload, useAssetMutationFeedback, useAssetVisualPreview } from "@/lib/assets/asset-helpers";
import { canvasThemes, type CanvasTheme } from "@/lib/canvas-theme";
import { exportCanvasNodes } from "@/lib/canvas/canvas-export";
import { createFrameTask } from "@/lib/canvas/frame-task";
import { getNodeDefinition, useNodeRegistryVersion } from "@/lib/canvas/node-registry";
import { resolveEffectiveMaterialTint } from "@/lib/canvas/canvas-resource-references";
import { cn } from "@/lib/utils";
import { getActiveWorkspace } from "@/lib/workspace";
import { PromptDetailDialog } from "@/pages/prompts/components/prompt-detail-dialog";
import { ALL_PROMPTS_OPTION, collectPromptTags, fetchSourcePrompts, fetchWorkspacePrompts, filterPrompts, type Prompt } from "@/services/api/prompts";
import { ensureImagePreview, uploadImage } from "@/services/image-storage";
import { useImagePreview } from "@/hooks/use-image-preview";
import { isOwnAsset, useAssetStore, useVisibleAssets, type Asset, type AssetDraft, type AssetKind } from "@/stores/use-asset-store";
import { usePromptSourceStore } from "@/stores/use-prompt-source-store";
import { CANVAS_SIDE_PANEL_MAX_WIDTH, CANVAS_SIDE_PANEL_MIN_WIDTH, CANVAS_SIDE_PANEL_MOTION_MS, useCanvasSidePanelStore, type CanvasNodeViewMode } from "@/stores/use-canvas-side-panel-store";
import { useThemeStore } from "@/stores/use-theme-store";
import { CanvasNodeType, type CanvasConnection, type CanvasNodeData } from "@/types/canvas";

import { type InsertAssetPayload } from "./asset-picker-modal";
import { canNodeHoverPreview, type CanvasHoverPreviewTarget } from "./canvas-hover-preview";
import { PaletteStrip, useMaterialPreview } from "./nodes/palette-material-nodes";

const PANEL_MOTION_SECONDS = CANVAS_SIDE_PANEL_MOTION_MS / 1000;
const PANEL_EASE = [0.22, 1, 0.36, 1] as const;
const ROW_ACTION_CLASS = "grid size-7 place-items-center rounded-md opacity-55 transition hover:bg-black/5 hover:opacity-100 disabled:cursor-not-allowed disabled:opacity-35 dark:hover:bg-white/10";
const GRID_LAYOUT_CLASS = "grid gap-2 px-1 [grid-template-columns:repeat(auto-fill,minmax(88px,1fr))]";

type PanelTab = "canvas" | "assets" | "prompts";

type Props = {
    nodes: CanvasNodeData[];
    connections?: CanvasConnection[];
    selectedNodeIds: Set<string>;
    onFocusNode: (nodeId: string) => void;
    onPreviewNode: (nodeId: string) => void;
    onHoverPreview: (target: CanvasHoverPreviewTarget | null) => void;
    onInsertAsset: (payload: InsertAssetPayload) => void;
};

const NODE_TYPE_ICON: Record<string, typeof Square> = {
    [CanvasNodeType.Image]: ImageIcon,
    [CanvasNodeType.Video]: Video,
    [CanvasNodeType.Audio]: Music2,
    [CanvasNodeType.Text]: Type,
    [CanvasNodeType.Config]: Settings2,
    [CanvasNodeType.Group]: Square,
    [CanvasNodeType.Palette]: Palette,
    [CanvasNodeType.Material]: SwatchBook,
};

const STATUS_COLOR: Record<string, string> = {
    success: "#22c55e",
    loading: "#f59e0b",
    error: "#ef4444",
    idle: "transparent",
};

function clearPreviewOnLeave(event: ReactMouseEvent, onHoverPreview: (target: CanvasHoverPreviewTarget | null) => void) {
    const to = event.relatedTarget as Element | null;
    if (!to || !to.closest("[data-side-panel-preview-item]")) onHoverPreview(null);
}

export const CanvasSidePanel = memo(function CanvasSidePanel({ nodes, connections = [], selectedNodeIds, onFocusNode, onPreviewNode, onHoverPreview, onInsertAsset }: Props) {
    const { t } = useTranslation();
    const theme = canvasThemes[useThemeStore((state) => state.theme)];
    const [tab, setTab] = useState<PanelTab>("canvas");
    const width = useCanvasSidePanelStore((state) => state.width);
    const panelOpen = useCanvasSidePanelStore((state) => state.panelOpen);
    const panelMounted = useCanvasSidePanelStore((state) => state.panelMounted);
    const panelClosing = useCanvasSidePanelStore((state) => state.panelClosing);
    const setWidth = useCanvasSidePanelStore((state) => state.setWidth);
    const [resizing, setResizing] = useState(false);
    const resizeCleanupRef = useRef<(() => void) | null>(null);
    useEffect(() => () => resizeCleanupRef.current?.(), []);
    useEffect(() => { onHoverPreview(null); }, [tab, panelOpen, panelClosing, onHoverPreview]);

    const startResize = (event: ReactPointerEvent<HTMLButtonElement>) => {
        event.preventDefault();
        resizeCleanupRef.current?.();
        const startX = event.clientX;
        const startWidth = event.currentTarget.parentElement?.getBoundingClientRect().width ?? width;
        let nextWidth = startWidth;
        const widthTask = createFrameTask(setWidth);
        const onMove = (moveEvent: PointerEvent) => {
            nextWidth = Math.min(CANVAS_SIDE_PANEL_MAX_WIDTH, Math.max(CANVAS_SIDE_PANEL_MIN_WIDTH, startWidth + moveEvent.clientX - startX));
            widthTask.schedule(nextWidth);
        };
        const onUp = (upEvent: Event) => {
            if (upEvent instanceof PointerEvent && upEvent.type === "pointerup") onMove(upEvent);
            widthTask.flush();
            localStorage.setItem("canvas-side-panel-width", String(nextWidth));
            resizeCleanupRef.current?.();
            setResizing(false);
        };
        resizeCleanupRef.current = () => {
            widthTask.cancel();
            window.removeEventListener("pointermove", onMove);
            window.removeEventListener("pointerup", onUp);
            window.removeEventListener("pointercancel", onUp);
            window.removeEventListener("blur", onUp);
            resizeCleanupRef.current = null;
        };
        setResizing(true);
        window.addEventListener("pointermove", onMove);
        window.addEventListener("pointerup", onUp);
        window.addEventListener("pointercancel", onUp);
        window.addEventListener("blur", onUp);
    };

    if (!panelMounted) return null;

    return (
        <motion.div
            className="relative z-[60] flex h-full max-w-[calc(100vw-2.5rem+1px)] shrink-0 will-change-[opacity]"
            initial={{ width: 0, opacity: 0 }}
            animate={{ width: panelOpen ? width + 1 : 0, opacity: panelOpen ? 1 : 0 }}
            transition={{ duration: resizing ? 0 : PANEL_MOTION_SECONDS, ease: PANEL_EASE }}
            style={{ overflow: "clip", pointerEvents: panelClosing ? "none" : undefined }}
        >
            <motion.aside
                className="relative flex h-full max-w-[calc(100vw-2.5rem)] shrink-0 flex-col overflow-hidden border-r pt-[var(--canvas-top-bar-height,6rem)] max-md:pb-[calc(var(--canvas-mobile-dock-bottom)+var(--canvas-dock-height)+0.5rem)] sm:pt-0"
                initial={{ x: -48 }}
                animate={{ x: panelClosing ? -28 : 0 }}
                transition={{ duration: resizing ? 0 : PANEL_MOTION_SECONDS, ease: PANEL_EASE }}
                style={{ width, background: theme.toolbar.panel, borderColor: theme.toolbar.border, color: theme.node.text }}
                data-canvas-no-zoom
            >
                <div className="grid grid-cols-3 border-b px-2 pt-1" style={{ borderColor: theme.toolbar.border }}>
                    <TabButton label={t("canvas.sidePanel.canvas")} active={tab === "canvas"} theme={theme} onClick={() => setTab("canvas")} />
                    <TabButton label={t("canvas.sidePanel.assets")} active={tab === "assets"} theme={theme} onClick={() => setTab("assets")} />
                    <TabButton label={t("canvas.sidePanel.prompts")} active={tab === "prompts"} theme={theme} onClick={() => setTab("prompts")} />
                </div>
                <div className="min-h-0 flex-1 overflow-hidden">
                    {tab === "canvas" ? (
                        <CanvasNodesTab nodes={nodes} connections={connections} selectedNodeIds={selectedNodeIds} onFocusNode={onFocusNode} onPreviewNode={onPreviewNode} onHoverPreview={onHoverPreview} theme={theme} />
                    ) : tab === "assets" ? (
                        <CanvasAssetsTab onInsert={onInsertAsset} onHoverPreview={onHoverPreview} theme={theme} />
                    ) : (
                        <CanvasPromptsTab onInsert={onInsertAsset} onHoverPreview={onHoverPreview} theme={theme} />
                    )}
                </div>
                <button type="button" className="absolute inset-y-0 right-0 z-40 w-4 translate-x-1/2 cursor-col-resize" onPointerDown={startResize} aria-label={t("canvas.sidePanel.resize")} />
            </motion.aside>
        </motion.div>
    );
});

function TabButton({ label, active, theme, onClick }: { label: string; active: boolean; theme: CanvasTheme; onClick: () => void }) {
    return (
        <button type="button" onClick={onClick} aria-pressed={active} title={label} className="relative flex h-10 min-w-0 items-center justify-center rounded-t-md px-1 text-xs font-medium transition hover:bg-black/5 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-[-2px] dark:hover:bg-white/10" style={{ color: active ? theme.node.text : theme.node.muted }}>
            <span className="truncate">{label}</span>
            {active ? <motion.span layoutId="sidePanelTabIndicator" className="absolute inset-x-0 -bottom-px h-0.5 rounded-full" style={{ background: theme.toolbar.activeText }} transition={{ type: "spring", stiffness: 500, damping: 34 }} /> : null}
        </button>
    );
}

function SidePanelHeader({ title, count, action }: { title: string; count?: number; action?: ReactNode }) {
    return (
        <div className="flex min-h-12 shrink-0 items-center gap-2 px-3 pt-1">
            <span className="min-w-0 truncate text-xs font-semibold">{title}</span>
            <span className="min-w-0 flex-1 text-xs tabular-nums opacity-45">{count ?? ""}</span>
            {action}
        </div>
    );
}

function ViewModeToggle({ mode, onToggle, theme }: { mode: CanvasNodeViewMode; onToggle: () => void; theme: CanvasTheme }) {
    const { t } = useTranslation();
    const label = mode === "grid" ? t("canvas.sidePanel.viewList") : t("canvas.sidePanel.viewGrid");
    return (
        <button
            type="button"
            onClick={onToggle}
            className="grid size-8 shrink-0 place-items-center rounded-md transition hover:bg-black/5 dark:hover:bg-white/10"
            style={{ color: theme.node.muted }}
            title={label}
            aria-label={label}
        >
            {mode === "grid" ? <Rows3 className="size-4" /> : <LayoutGrid className="size-4" />}
        </button>
    );
}

function SidePanelGroupHeader({ icon: Icon, title, count, open, onToggle }: { icon: typeof Square; title: string; count?: number; open: boolean; onToggle?: () => void }) {
    return (
        <button type="button" onClick={onToggle} disabled={!onToggle} aria-expanded={open} className="flex min-h-9 w-full items-center gap-1.5 rounded-md px-2 text-left text-xs font-semibold opacity-75 transition enabled:hover:bg-black/5 enabled:hover:opacity-100 dark:enabled:hover:bg-white/10">
            <ChevronRight className={cn("size-3.5 shrink-0 transition-transform", open && "rotate-90")} />
            <Icon className="size-3.5 shrink-0" />
            <span className="min-w-0 flex-1 truncate">{title}</span>
            {count !== undefined ? <span className="shrink-0 tabular-nums opacity-50">{count}</span> : null}
        </button>
    );
}

// ---------------------------------------------------------------------------
// Canvas tab: list or grid of nodes with hover quick preview and click-to-focus.
// ---------------------------------------------------------------------------

const NODE_FILTER_VALUES = ["all", ...Object.values(CanvasNodeType)];

const CanvasNodesTab = memo(function CanvasNodesTab({
    nodes,
    connections,
    selectedNodeIds,
    onFocusNode,
    onPreviewNode,
    onHoverPreview,
    theme,
}: {
    nodes: CanvasNodeData[];
    connections: CanvasConnection[];
    selectedNodeIds: Set<string>;
    onFocusNode: (nodeId: string) => void;
    onPreviewNode: (nodeId: string) => void;
    onHoverPreview: (target: CanvasHoverPreviewTarget | null) => void;
    theme: CanvasTheme;
}) {
    const registryVersion = useNodeRegistryVersion((state) => state.version);
    const { message } = App.useApp();
    const { t } = useTranslation();
    const [keyword, setKeyword] = useState("");
    const [typeFilter, setTypeFilter] = useState<string>("all");
    const [selectMode, setSelectMode] = useState(false);
    const [checked, setChecked] = useState<Set<string>>(new Set());
    const [collapsedGroups, setCollapsedGroups] = useState<Set<string>>(new Set());
    const [exporting, setExporting] = useState(false);
    const nodeViewMode = useCanvasSidePanelStore((state) => state.nodeViewMode);
    const setNodeViewMode = useCanvasSidePanelStore((state) => state.setNodeViewMode);

    const nodesRef = useRef(nodes);
    const listNodesRef = useRef(nodes);
    const listNodes = useMemo(() => {
        const previous = listNodesRef.current;
        return nodes.length === previous.length && nodes.every((node, index) => node.id === previous[index].id && node.type === previous[index].type && node.title === previous[index].title && node.metadata === previous[index].metadata) ? previous : nodes;
    }, [nodes]);
    useLayoutEffect(() => { nodesRef.current = nodes; listNodesRef.current = listNodes; }, [nodes, listNodes]);

    const nodeSubtitle = useCallback((node: CanvasNodeData) => {
        if (node.type === CanvasNodeType.Text) return node.metadata?.content || node.metadata?.prompt || "";
        if (node.type === CanvasNodeType.Palette && node.metadata?.palette?.swatches.length) {
            return node.metadata.palette.swatches.map((swatch) => swatch.code || swatch.hex).slice(0, 3).join(" · ");
        }
        if (node.type === CanvasNodeType.Material && node.metadata?.material) {
            const { category, finish, code } = node.metadata.material;
            return [t(`cmf.${category}`), t(`cmf.${finish}`), code].filter(Boolean).join(" · ");
        }
        return getNodeDefinition(node.type)?.title || node.type;
    }, [t]);

    const filtered = useMemo(() => {
        const query = keyword.trim().toLowerCase();
        return listNodes.filter((node) => (typeFilter === "all" || node.type === typeFilter) && (!query || [node.title, node.metadata?.content, node.metadata?.prompt, nodeSubtitle(node)].filter(Boolean).join(" ").toLowerCase().includes(query)));
    }, [listNodes, keyword, typeFilter, nodeSubtitle]);

    const treeRows = useMemo(() => {
        const filteredIds = new Set(filtered.map((node) => node.id));
        const groups = new Set(listNodes.filter((node) => node.type === CanvasNodeType.Group).map((node) => node.id));
        const children = new Map<string, CanvasNodeData[]>();
        filtered.forEach((node) => {
            const groupId = node.metadata?.groupId;
            if (groupId && groups.has(groupId)) {
                const groupChildren = children.get(groupId);
                if (groupChildren) groupChildren.push(node);
                else children.set(groupId, [node]);
            }
        });
        return listNodes.flatMap((node) => {
            if (node.metadata?.groupId && groups.has(node.metadata.groupId)) return [];
            if (node.type !== CanvasNodeType.Group) return filteredIds.has(node.id) ? [{ node, depth: 0, hasChildren: false }] : [];
            const groupChildren = children.get(node.id) || [];
            if (!filteredIds.has(node.id) && !groupChildren.length) return [];
            return [{ node, depth: 0, hasChildren: groupChildren.length > 0 }, ...(collapsedGroups.has(node.id) ? [] : groupChildren.map((child) => ({ node: child, depth: 1, hasChildren: false })))];
        });
    }, [collapsedGroups, filtered, listNodes]);

    const exitSelect = useCallback(() => {
        setSelectMode(false);
        setChecked(new Set());
    }, []);
    const toggleChecked = useCallback((id: string) =>
        setChecked((prev) => {
            const next = new Set(prev);
            next.has(id) ? next.delete(id) : next.add(id);
            return next;
        }), []);
    const allChecked = filtered.length > 0 && filtered.every((node) => checked.has(node.id));
    const toggleAll = useCallback(() => setChecked(allChecked ? new Set() : new Set(filtered.map((node) => node.id))), [allChecked, filtered]);

    // Let the hover preview fade out before the canvas starts moving to the node.
    const PRESS_FOCUS_DELAY = 180;
    const focusTimerRef = useRef<number | null>(null);
    useEffect(() => () => { if (focusTimerRef.current !== null) window.clearTimeout(focusTimerRef.current); }, []);
    const activateNode = useCallback((node: CanvasNodeData) => {
        if (focusTimerRef.current !== null) window.clearTimeout(focusTimerRef.current);
        focusTimerRef.current = null;
        if (!canNodeHoverPreview(node)) {
            onFocusNode(node.id);
            return;
        }
        onHoverPreview(null);
        focusTimerRef.current = window.setTimeout(() => {
            focusTimerRef.current = null;
            onFocusNode(node.id);
        }, PRESS_FOCUS_DELAY);
    }, [onFocusNode, onHoverPreview]);

    const nodeItems = useMemo(() => nodeViewMode === "grid" ? (
        <div className={GRID_LAYOUT_CLASS}>
            {filtered.map((node) => {
                const Icon = NODE_TYPE_ICON[node.type] || FileText;
                const isImage = node.type === CanvasNodeType.Image && Boolean(node.metadata?.content || node.metadata?.storageKey);
                const isChecked = checked.has(node.id);
                const active = selectMode ? isChecked : selectedNodeIds.has(node.id);
                const displayTitle = node.title || getNodeDefinition(node.type)?.title || t("canvas.node.untitled");
                return (
                    <div
                        key={node.id}
                        data-side-panel-preview-item
                        onMouseEnter={() => onHoverPreview({ kind: "node", nodeId: node.id })}
                        onMouseLeave={(event) => clearPreviewOnLeave(event, onHoverPreview)}
                        className="group relative flex min-w-0 flex-col overflow-hidden rounded-lg p-1 text-left transition hover:bg-black/5 dark:hover:bg-white/5"
                        style={active ? { background: theme.toolbar.activeBg } : undefined}
                    >
                        <button type="button" className="w-full min-w-0 text-left" onClick={() => (selectMode ? toggleChecked(node.id) : activateNode(node))} aria-label={selectMode ? displayTitle : `${displayTitle} · ${t("canvas.sidePanel.focusNode")}`}>
                            <span className="relative grid aspect-square w-full place-items-center overflow-hidden rounded-md">
                                {node.metadata?.palette?.swatches.length ? <PaletteStrip swatches={node.metadata.palette.swatches} className="size-full rounded-md" /> : node.type === CanvasNodeType.Material && (node.metadata?.content || node.metadata?.storageKey) ? <MaterialNodeThumbnail node={node} nodes={listNodes} connections={connections} /> : isImage ? <NodeThumbnail storageKey={node.metadata?.storageKey} content={node.metadata?.content} title={node.title} /> : <Icon className="size-6 opacity-60" />}
                                {selectMode ? (
                                    <span className="absolute left-1 top-1">
                                        <CheckMark checked={isChecked} theme={theme} />
                                    </span>
                                ) : null}
                                {node.metadata?.status && node.metadata.status !== "idle" ? <span className="absolute right-1 top-1 size-1.5 rounded-full" style={{ background: STATUS_COLOR[node.metadata.status] || "transparent" }} /> : null}
                            </span>
                            <Tooltip title={displayTitle} mouseEnterDelay={0.2}>
                                <span className="mt-1 block w-full min-w-0 truncate text-xs font-medium leading-snug">{displayTitle}</span>
                            </Tooltip>
                        </button>
                        {!selectMode ? <div className="absolute left-1.5 top-1.5 transition-opacity [@media(hover:hover)]:opacity-0 group-focus-within:opacity-100 group-hover:opacity-100">
                            <AddNodeToChatButton nodeId={node.id} onBeforeAdd={() => onHoverPreview(null)} />
                        </div> : null}
                    </div>
                );
            })}
        </div>
    ) : treeRows.length ? (
        <div className="space-y-1">
            {treeRows.map(({ node, depth, hasChildren }) => {
                const Icon = NODE_TYPE_ICON[node.type] || FileText;
                const isImage = node.type === CanvasNodeType.Image && Boolean(node.metadata?.content);
                const isChecked = checked.has(node.id);
                const active = selectMode ? isChecked : selectedNodeIds.has(node.id);
                return (
                    <div
                        key={node.id}
                        data-side-panel-preview-item
                        className={cn("group relative flex items-center rounded-lg transition", depth && "ml-5", active ? "" : "hover:bg-black/5 dark:hover:bg-white/5")}
                        style={active ? { background: theme.toolbar.activeBg } : undefined}
                        onMouseEnter={() => onHoverPreview({ kind: "node", nodeId: node.id })}
                        onMouseLeave={(event) => clearPreviewOnLeave(event, onHoverPreview)}
                    >
                        {depth ? <span className="pointer-events-none absolute -left-3 top-[calc(-50%-0.4rem)] h-[calc(100%+0.4rem)] w-3 rounded-bl-md border-b border-l opacity-45" style={{ borderColor: theme.node.stroke }} /> : null}
                        {node.type === CanvasNodeType.Group && hasChildren ? (
                            <button type="button" onClick={() => setCollapsedGroups((prev) => (prev.has(node.id) ? new Set([...prev].filter((id) => id !== node.id)) : new Set(prev).add(node.id)))} className="ml-1 grid size-8 shrink-0 place-items-center rounded-md opacity-65 transition hover:bg-black/5 hover:opacity-100 dark:hover:bg-white/10" aria-label={node.title}>
                                <ChevronRight className={cn("size-3.5 transition-transform", !collapsedGroups.has(node.id) && "rotate-90")} />
                            </button>
                        ) : null}
                        <button type="button" onClick={() => (selectMode ? toggleChecked(node.id) : activateNode(node))} className={cn("flex min-w-0 flex-1 items-center gap-3 py-2 pr-1 text-left", node.type === CanvasNodeType.Group && hasChildren ? "pl-0" : "pl-2")} title={selectMode ? undefined : t("canvas.sidePanel.focusNode")}>
                            {selectMode ? <CheckMark checked={isChecked} theme={theme} /> : null}
                            <span className="grid size-10 shrink-0 place-items-center overflow-hidden rounded-md">
                                {node.metadata?.palette?.swatches.length ? <PaletteStrip swatches={node.metadata.palette.swatches} className="size-full rounded-md" /> : node.type === CanvasNodeType.Material && (node.metadata?.content || node.metadata?.storageKey) ? <MaterialNodeThumbnail node={node} nodes={listNodes} connections={connections} /> : isImage ? <NodeThumbnail storageKey={node.metadata?.storageKey} content={node.metadata?.content} title={node.title} /> : <Icon className="size-5 opacity-60" />}
                            </span>
                            <span className="min-w-0 flex-1 space-y-0.5">
                                <span className="block truncate text-sm font-medium leading-snug">{node.title || getNodeDefinition(node.type)?.title || t("canvas.node.untitled")}</span>
                                <span className="block truncate text-xs leading-snug opacity-50">{nodeSubtitle(node)}</span>
                            </span>
                            {node.metadata?.status && node.metadata.status !== "idle" ? <span className="size-1.5 shrink-0 rounded-full" style={{ background: STATUS_COLOR[node.metadata.status] || "transparent" }} /> : null}
                        </button>
                        {selectMode ? null : (
                            <div className="flex shrink-0 items-center gap-0.5 pr-1.5">
                                <AddNodeToChatButton nodeId={node.id} onBeforeAdd={() => onHoverPreview(null)} />
                                {isImage ? <button
                                    type="button"
                                    onClick={() => { onHoverPreview(null); onPreviewNode(node.id); }}
                                    className={ROW_ACTION_CLASS}
                                    aria-label={t("canvas.sidePanel.preview")}
                                    title={t("canvas.sidePanel.preview")}
                                >
                                    <Eye className="size-4" />
                                </button> : null}
                            </div>
                        )}
                    </div>
                );
            })}
        </div>
    ) : null, [nodeViewMode, filtered, treeRows, listNodes, connections, checked, selectMode, selectedNodeIds, theme, t, registryVersion, toggleChecked, activateNode, onHoverPreview, onPreviewNode, collapsedGroups, nodeSubtitle]);

    const handleExport = useCallback(async () => {
        const targets = nodesRef.current.filter((node) => checked.has(node.id));
        if (!targets.length) return;
        setExporting(true);
        const hide = message.loading(t("canvas.sidePanel.exporting"), 0);
        try {
            await exportCanvasNodes(targets, t("canvas.sidePanel.exportName", { count: targets.length }));
            message.success(t("canvas.sidePanel.exported", { count: targets.length }));
            exitSelect();
        } catch (error) {
            console.error(error);
            message.error(t("canvas.sidePanel.exportFailed"));
        } finally {
            hide();
            setExporting(false);
        }
    }, [checked, exitSelect, message, t]);

    return useMemo(() => (
        <div className="flex h-full flex-col" onMouseLeave={() => onHoverPreview(null)}>
            <SidePanelHeader
                title={t("canvas.sidePanel.elements")}
                count={nodes.length}
                action={nodes.length ? (
                    <button
                        type="button"
                        onClick={() => (selectMode ? exitSelect() : setSelectMode(true))}
                        aria-pressed={selectMode}
                        className="ml-auto flex h-8 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-md px-2 text-xs font-medium transition hover:bg-black/5 dark:hover:bg-white/10"
                        style={selectMode ? { background: theme.toolbar.activeBg, color: theme.toolbar.activeText } : { color: theme.node.muted }}
                    >
                        <ListChecks className="size-4" />
                        {selectMode ? t("common.cancel") : t("canvas.sidePanel.select")}
                    </button>
                ) : null}
            />
            {nodes.length ? (
                <div className="space-y-2 px-3 pb-3">
                    <Input className="app-search-input" allowClear prefix={<Search className="size-4" style={{ color: theme.node.muted }} />} placeholder={t("canvas.sidePanel.searchNodes")} value={keyword} onChange={(e) => setKeyword(e.target.value)} />
                    <div className="flex items-center gap-2">
                        <Select className="min-w-0 flex-1" value={typeFilter} onChange={setTypeFilter} aria-label={t("canvas.sidePanel.filterNodes")} options={NODE_FILTER_VALUES.map((value) => ({ value, label: value === "all" ? t("common.all") : t(`canvas.sidePanel.filter.${value}`) }))} />
                        <ViewModeToggle mode={nodeViewMode} onToggle={() => setNodeViewMode(nodeViewMode === "grid" ? "list" : "grid")} theme={theme} />
                    </div>
                </div>
            ) : null}
            <div className="min-h-0 flex-1 overflow-y-auto px-2 pb-3">
                {!nodes.length ? (
                    <div className="flex h-full flex-col items-center justify-center px-4 pb-20 text-center">
                        <LayoutGrid className="mb-4 size-7" strokeWidth={1.4} style={{ color: theme.node.faint }} />
                        <p className="text-sm font-medium">{t("canvas.sidePanel.noNodes")}</p>
                        <p className="mt-1.5 text-xs leading-relaxed" style={{ color: theme.node.muted }}>{t("canvas.sidePanel.emptyNodeHint")}</p>
                    </div>
                ) : !filtered.length ? (
                    <div className="flex min-h-44 flex-col items-center justify-center px-4 text-center">
                        <Search className="mb-3 size-6" strokeWidth={1.5} style={{ color: theme.node.faint }} />
                        <p className="text-xs" style={{ color: theme.node.muted }}>{t("canvas.sidePanel.noMatchingNodes")}</p>
                        <button type="button" onClick={() => { setKeyword(""); setTypeFilter("all"); }} className="mt-2 rounded-md px-2 py-1 text-xs font-medium transition hover:bg-black/5 dark:hover:bg-white/10">{t("canvas.sidePanel.clearFilters")}</button>
                    </div>
                ) : nodeItems}
            </div>
            {selectMode && nodes.length ? (
                <div className="flex items-center gap-2 border-t px-3 py-2.5" style={{ borderColor: theme.toolbar.border }}>
                    <button type="button" onClick={toggleAll} className="min-h-9 rounded-md px-2 text-xs font-medium opacity-70 transition hover:bg-black/5 hover:opacity-100 dark:hover:bg-white/10">
                        {allChecked ? t("canvas.sidePanel.clearAll") : t("workbench.selectAll")}
                    </button>
                    <span className="text-xs opacity-45">{t("canvas.sidePanel.selected", { count: checked.size })}</span>
                    <button
                        type="button"
                        onClick={() => void handleExport()}
                        disabled={!checked.size || exporting}
                        className="ml-auto flex min-h-9 items-center gap-1.5 rounded-md px-3 text-xs font-semibold transition hover:bg-black/5 disabled:cursor-not-allowed disabled:opacity-40 dark:hover:bg-white/10"
                        style={{ color: theme.node.text }}
                    >
                        <Download className="size-3.5" />
                        {t("canvas.exportSelected")}
                    </button>
                </div>
            ) : null}
        </div>
    ), [nodes.length, onHoverPreview, theme, t, selectMode, exitSelect, keyword, typeFilter, nodeViewMode, setNodeViewMode, filtered.length, nodeItems, toggleAll, allChecked, checked.size, exporting, handleExport]);
});

function AddNodeToChatButton({ nodeId, onBeforeAdd }: { nodeId: string; onBeforeAdd: () => void }) {
    const { t } = useTranslation();
    const label = t("agent.composer.mentions.addToChat");
    return <Tooltip title={label}><button type="button" className={ROW_ACTION_CLASS} aria-label={label} onClick={() => {
        onBeforeAdd();
        useAgentStore.getState().addCanvasNodeReferences([nodeId]);
    }}><MessageSquarePlus className="size-4" /></button></Tooltip>;
}

const NodeThumbnail = memo(function NodeThumbnail({ storageKey, content, title }: { storageKey?: string; content?: string; title: string }) {
    const previewUrl = useImagePreview(storageKey);
    useEffect(() => { void ensureImagePreview(storageKey, { cachedOnly: true }); }, [storageKey]);
    const source = previewUrl || (!storageKey ? content : undefined);
    return source ? <img src={source} alt={title} loading="lazy" decoding="async" className="size-full object-cover" /> : <ImageIcon className="size-5 opacity-60" aria-hidden="true" />;
});

const MaterialNodeThumbnail = memo(function MaterialNodeThumbnail({ node, nodes, connections }: { node: CanvasNodeData; nodes: CanvasNodeData[]; connections: CanvasConnection[] }) {
    const tint = resolveEffectiveMaterialTint(node, nodes, connections);
    const previewUrl = useImagePreview(node.metadata?.storageKey);
    const source = useMaterialPreview(node.metadata?.content || previewUrl, node.metadata?.storageKey, tint?.hex);
    return source ? <img src={source} alt={node.title} loading="lazy" decoding="async" className="size-full object-cover" /> : <SwatchBook className="size-5 opacity-60" aria-hidden="true" />;
});

function CheckMark({ checked, theme }: { checked: boolean; theme: CanvasTheme }) {
    return (
        <span className="grid size-4 shrink-0 place-items-center rounded border transition" style={{ borderColor: checked ? theme.toolbar.activeText : theme.node.stroke, background: checked ? theme.toolbar.activeText : "transparent" }}>
            {checked ? <Check className="size-3 text-white" /> : null}
        </span>
    );
}

// ---------------------------------------------------------------------------
// Assets tab: collapsible type groups, list/grid views, hover quick preview, and click-to-insert.
// ---------------------------------------------------------------------------

const ASSET_GROUPS: { kind: AssetKind; icon: typeof Square }[] = [
    { kind: "image", icon: ImageIcon },
    { kind: "background", icon: Mountain },
    { kind: "text", icon: FileText },
    { kind: "palette", icon: Palette },
    { kind: "material", icon: SwatchBook },
];

const CanvasAssetsTab = memo(function CanvasAssetsTab({
    onInsert,
    onHoverPreview,
    theme,
}: {
    onInsert: (payload: InsertAssetPayload) => void;
    onHoverPreview: (target: CanvasHoverPreviewTarget | null) => void;
    theme: CanvasTheme;
}) {
    const { message } = App.useApp();
    const { t } = useTranslation();
    const assets = useVisibleAssets();
    const hydrated = useAssetStore((state) => state.hydrated);
    const assetViewMode = useCanvasSidePanelStore((state) => state.assetViewMode);
    const setAssetViewMode = useCanvasSidePanelStore((state) => state.setAssetViewMode);
    const showResult = useAssetMutationFeedback();
    const readOnly = getActiveWorkspace()?.role === "viewer";
    const [keyword, setKeyword] = useState("");
    const [tagFilter, setTagFilter] = useState<string[]>([]);
    const [kindFilter, setKindFilter] = useState<AssetKind | "all">("all");
    const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});
    const [uploading, setUploading] = useState(false);
    const [inserting, setInserting] = useState(false);
    const fileInputRef = useRef<HTMLInputElement>(null);

    const allTags = useMemo(() => [...new Set([...assets.flatMap((asset) => asset.tags || []), ...tagFilter])].sort(), [assets, tagFilter]);

    const filtered = useMemo(() => {
        const query = keyword.trim().toLowerCase();
        return assets.filter((asset) => (kindFilter === "all" || asset.kind === kindFilter) && assetMatchesTags(asset, tagFilter) && (!query || assetSearchText(asset).includes(query)));
    }, [assets, keyword, kindFilter, tagFilter]);

    const groups = useMemo(() => ASSET_GROUPS.map((group) => ({ ...group, items: filtered.filter((asset) => asset.kind === group.kind) })).filter((group) => group.items.length > 0), [filtered]);

    const handleFiles = async (fileList: FileList | null) => {
        const files = Array.from(fileList || []);
        if (!files.length || uploading) return;
        if (getActiveWorkspace()?.role === "viewer") { message.warning(t("assets.readOnly")); return; }
        setUploading(true);
        const hide = message.loading(t("canvas.sidePanel.addingAssets"), 0);
        const drafts: AssetDraft[] = [];
        try {
            for (const file of files) {
                if (file.type.startsWith("image/")) {
                    const image = await uploadImage(file);
                    const kind = kindFilter === "background" ? "background" : "image";
                    drafts.push({ kind, title: file.name || t(`assets.kinds.${kind}`), coverUrl: image.url, tags: [], data: { dataUrl: image.url, storageKey: image.storageKey, width: image.width, height: image.height, bytes: image.bytes, mimeType: image.mimeType } });
                }
            }
            if (!drafts.length) { message.warning(t("canvas.sidePanel.mediaOnly")); return; }
            const result = await useAssetStore.getState().addAssetsAndSave(drafts);
            if (showResult(result)) message.success(t("canvas.sidePanel.addedAssets", { count: drafts.length }));
        } catch (error) {
            message.error(error instanceof Error ? error.message : t("canvas.sidePanel.addFailed"));
        } finally {
            hide();
            setUploading(false);
        }
    };

    const removeAsset = async (id: string) => {
        onHoverPreview(null);
        if (showResult(await useAssetStore.getState().removeAssetAndSave(id))) message.success(t("canvas.sidePanel.assetRemoved"));
    };

    const insertAsset = useCallback(async (asset: Asset) => {
        if (inserting) return;
        onHoverPreview(null);
        setInserting(true);
        try { onInsert(await prepareAssetInsertPayload(asset)); }
        catch (error) { message.error(error instanceof Error ? error.message : t("assets.addFailed")); }
        finally { setInserting(false); }
    }, [inserting, message, onHoverPreview, onInsert, t]);

    return (
        <div className="flex h-full flex-col" onMouseLeave={() => onHoverPreview(null)}>
            <SidePanelHeader
                title={t("canvas.sidePanel.assets")}
                count={assets.length}
                action={
                    <>
                        <button
                            type="button"
                            disabled={uploading || readOnly || !hydrated}
                            title={readOnly ? t("assets.readOnly") : undefined}
                            onClick={() => fileInputRef.current?.click()}
                            className="ml-auto flex h-8 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-md px-2 text-xs font-medium transition hover:bg-black/5 disabled:cursor-not-allowed disabled:opacity-50 dark:hover:bg-white/10"
                            style={{ color: theme.node.text }}
                        >
                            <Plus className="size-4" />
                            {t("canvas.sidePanel.add")}
                        </button>
                        <input ref={fileInputRef} type="file" accept="image/*" multiple hidden onChange={(e) => { void handleFiles(e.target.files); e.target.value = ""; }} />
                    </>
                }
            />
            {assets.length || tagFilter.length ? (
                <div className="space-y-2 px-3 pb-3">
                    <Input className="app-search-input" allowClear prefix={<Search className="size-4" style={{ color: theme.node.muted }} />} placeholder={t("canvas.sidePanel.searchAssets")} value={keyword} onChange={(e) => setKeyword(e.target.value)} />
                    <div className="flex items-center gap-2">
                        <Select aria-label={t("assets.type")} className="min-w-0 flex-1" value={kindFilter} onChange={setKindFilter} options={[{ value: "all", label: t("common.all") }, ...ASSET_GROUPS.map(({ kind }) => ({ value: kind, label: t(`assets.kinds.${kind}`) }))]} />
                        <ViewModeToggle mode={assetViewMode} onToggle={() => setAssetViewMode(assetViewMode === "grid" ? "list" : "grid")} theme={theme} />
                    </div>
                    {allTags.length ? (
                        <Select<string[]> mode="multiple" maxTagCount="responsive" allowClear showSearch={{ optionFilterProp: "label" }}
                            className="w-full" aria-label={t("assets.filterTags")} placeholder={t("assets.filterTags")}
                            value={tagFilter} onChange={setTagFilter} options={allTags.map((tag) => ({ label: tag, value: tag }))} />
                    ) : null}
                </div>
            ) : null}
            <div className="min-h-0 flex-1 overflow-y-auto px-2 pb-3">
                {groups.length ? (
                    <div className="space-y-1">
                        {groups.map((group) => {
                            const open = !collapsed[group.kind];
                            return (
                                <div key={group.kind}>
                                    <SidePanelGroupHeader
                                        icon={group.icon}
                                        title={t(`assets.kinds.${group.kind}`)}
                                        count={group.items.length}
                                        open={open}
                                        onToggle={() => setCollapsed((prev) => ({ ...prev, [group.kind]: !prev[group.kind] }))}
                                    />
                                    {open ? (
                                        assetViewMode === "grid" ? (
                                            <div className={cn(GRID_LAYOUT_CLASS, "pb-2 pt-1")}>
                                                {group.items.map((asset) => (
                                                    <AssetItem key={`${asset.ownerWorkspaceId || "own"}:${asset.id}`} asset={asset} viewMode="grid" theme={theme} readOnly={readOnly} inserting={inserting} onInsert={() => void insertAsset(asset)} onRemove={() => removeAsset(asset.id)} onHoverPreview={onHoverPreview} />
                                                ))}
                                            </div>
                                        ) : (
                                            <div className="space-y-0.5 pb-1.5 pt-0.5">
                                                {group.items.map((asset) => (
                                                    <AssetItem key={`${asset.ownerWorkspaceId || "own"}:${asset.id}`} asset={asset} viewMode="list" theme={theme} readOnly={readOnly} inserting={inserting} onInsert={() => void insertAsset(asset)} onRemove={() => removeAsset(asset.id)} onHoverPreview={onHoverPreview} />
                                                ))}
                                            </div>
                                        )
                                    ) : null}
                                </div>
                            );
                        })}
                    </div>
                ) : (
                    <div className="flex h-full flex-col items-center justify-center px-4 pb-20 text-center">
                        <ImageIcon className="mb-4 size-7" strokeWidth={1.4} style={{ color: theme.node.faint }} />
                        <p className="text-sm font-medium">{t(assets.length ? "canvas.sidePanel.noMatchingAssets" : "canvas.sidePanel.noAssets")}</p>
                        {assets.length ? <button type="button" onClick={() => { setKeyword(""); setKindFilter("all"); setTagFilter([]); }} className="mt-2 rounded-md px-2 py-1 text-xs font-medium transition hover:bg-black/5 dark:hover:bg-white/10">{t("canvas.sidePanel.clearFilters")}</button> : null}
                    </div>
                )}
            </div>
        </div>
    );
});

function AssetItem({
    asset,
    inserting,
    viewMode,
    theme,
    readOnly,
    onInsert,
    onRemove,
    onHoverPreview,
}: {
    asset: Asset;
    inserting: boolean;
    viewMode: CanvasNodeViewMode;
    theme: CanvasTheme;
    readOnly: boolean;
    onInsert: () => void;
    onRemove: () => Promise<void>;
    onHoverPreview: (target: CanvasHoverPreviewTarget | null) => void;
}) {
    const { t } = useTranslation();
    const [previewOpen, setPreviewOpen] = useState(false);
    const { coverSrc, previewSrc } = useAssetVisualPreview(asset);
    const canZoom = Boolean(previewSrc && asset.kind !== "text" && asset.kind !== "palette");
    const subtitle = useMemo(() => {
        if (asset.kind === "palette") return asset.data.swatches.map((swatch) => swatch.code || swatch.hex).slice(0, 3).join(" · ") || t("assets.kinds.palette");
        if (asset.kind === "background" && asset.tags?.length) return asset.tags.slice(0, 3).join(" · ");
        if (asset.kind === "material") {
            const { category, finish, code, tintColor } = asset.data.material;
            return [t(`cmf.${category}`), t(`cmf.${finish}`), code || tintColor?.code].filter(Boolean).join(" · ");
        }
        return assetSummary(asset) || t(`assets.kinds.${asset.kind}`);
    }, [asset, t]);

    const openLightbox = () => {
        onHoverPreview(null);
        setPreviewOpen(true);
    };

    if (viewMode === "grid") {
        const cornerBtnStyle = { background: `color-mix(in srgb, ${theme.toolbar.panel} 88%, transparent)`, borderColor: theme.toolbar.border, color: theme.node.text };
        const cornerBtnClass = "grid size-6 place-items-center rounded-md border backdrop-blur-xs transition hover:brightness-95 disabled:cursor-not-allowed disabled:opacity-40";
        const displayTitle = asset.title || t(`assets.kinds.${asset.kind}`);
        const sharedLabel = asset.ownerWorkspaceName ? t("assets.sharedFrom", { name: asset.ownerWorkspaceName }) : "";
        return (
            <div
                data-side-panel-preview-item
                onMouseEnter={() => onHoverPreview({ kind: "asset", asset })}
                onMouseLeave={(event) => clearPreviewOnLeave(event, onHoverPreview)}
                className="group relative flex min-w-0 flex-col overflow-hidden rounded-lg p-1 text-left transition hover:bg-black/5 dark:hover:bg-white/5"
            >
                <div className={`relative w-full overflow-hidden rounded-md ${asset.kind === "background" ? "aspect-[3/2]" : "aspect-square"}`}>
                    <button type="button" disabled={readOnly || inserting} onClick={onInsert} title={t("canvas.sidePanel.inserted")} aria-label={`${displayTitle} · ${t("canvas.sidePanel.inserted")}`} className="grid size-full place-items-center overflow-hidden rounded-md">
                        <AssetCover asset={asset} coverSrc={coverSrc} compact />
                    </button>
                    <div className="absolute right-1 top-1 flex items-center gap-1 opacity-0 transition group-focus-within:opacity-100 group-hover:opacity-100">
                        {canZoom ? (
                            <button type="button" onClick={openLightbox} className={cornerBtnClass} style={cornerBtnStyle} aria-label={t("canvas.sidePanel.preview")} title={t("canvas.sidePanel.preview")}>
                                <Eye className="size-3.5" />
                            </button>
                        ) : null}
                        {isOwnAsset(asset) && <Popconfirm disabled={readOnly} title={t("canvas.sidePanel.removeAssetTitle")} okText={t("canvas.sidePanel.remove")} cancelText={t("common.cancel")} okButtonProps={{ danger: true }} onOpenChange={(open) => { if (open) onHoverPreview(null); }} onConfirm={onRemove}>
                            <button type="button" disabled={readOnly} className={cornerBtnClass} style={cornerBtnStyle} title={t(readOnly ? "assets.readOnly" : "canvas.sidePanel.removeAsset")} aria-label={t("canvas.sidePanel.removeAsset")}>
                                <Trash2 className="size-3.5" />
                            </button>
                        </Popconfirm>}
                    </div>
                </div>
                <Tooltip title={displayTitle} mouseEnterDelay={0.2}>
                    <button type="button" disabled={readOnly || inserting} onClick={onInsert} aria-label={displayTitle} className="mt-1 block w-full min-w-0 text-left text-xs font-medium leading-snug">
                        <span className="block w-full min-w-0 truncate">{displayTitle}</span>
                    </button>
                </Tooltip>
                {sharedLabel && (
                    <Tooltip title={sharedLabel} mouseEnterDelay={0.2}>
                        <span className="block w-full min-w-0 truncate text-[10px] opacity-55">{sharedLabel}</span>
                    </Tooltip>
                )}
                {previewOpen && canZoom ? <Image src={previewSrc} alt={asset.title} style={{ display: "none" }} preview={{ open: true, src: previewSrc, onOpenChange: setPreviewOpen }} /> : null}
            </div>
        );
    }

    return (
        <div
            data-side-panel-preview-item
            onMouseEnter={() => onHoverPreview({ kind: "asset", asset })}
            onMouseLeave={(event) => clearPreviewOnLeave(event, onHoverPreview)}
            className="group relative flex items-center rounded-lg transition hover:bg-black/5 dark:hover:bg-white/5"
        >
            <button type="button" disabled={readOnly || inserting} onClick={onInsert} title={t("canvas.sidePanel.inserted")} className="flex min-w-0 flex-1 items-center gap-3 py-2 pl-2 pr-1 text-left">
                <span className="grid size-10 shrink-0 place-items-center overflow-hidden rounded-md">
                    <AssetCover asset={asset} coverSrc={coverSrc} />
                </span>
                <span className="min-w-0 flex-1 space-y-0.5">
                    <span className="block truncate text-sm font-medium leading-snug">{asset.title || t(`assets.kinds.${asset.kind}`)}</span>
                    <span className="block truncate text-xs leading-snug opacity-50">{asset.ownerWorkspaceName ? `${t("assets.sharedFrom", { name: asset.ownerWorkspaceName })} · ${subtitle}` : subtitle}</span>
                </span>
            </button>
            <div className="flex shrink-0 items-center gap-0.5 pr-1.5">
                {canZoom ? (
                    <button type="button" onClick={openLightbox} className={ROW_ACTION_CLASS} aria-label={t("canvas.sidePanel.preview")} title={t("canvas.sidePanel.preview")}>
                        <Eye className="size-4" />
                    </button>
                ) : null}
                <button
                    type="button"
                    disabled={readOnly || inserting} onClick={onInsert}
                    className={ROW_ACTION_CLASS}
                    style={{ color: theme.toolbar.activeText }}
                    aria-label={t("canvas.sidePanel.inserted")}
                    title={t("canvas.sidePanel.inserted")}
                >
                    <Plus className="size-4" />
                </button>
                {isOwnAsset(asset) && <Popconfirm disabled={readOnly} title={t("canvas.sidePanel.removeAssetTitle")} okText={t("canvas.sidePanel.remove")} cancelText={t("common.cancel")} okButtonProps={{ danger: true }} onOpenChange={(open) => { if (open) onHoverPreview(null); }} onConfirm={onRemove}>
                    <button
                        type="button"
                        className={ROW_ACTION_CLASS}
                        disabled={readOnly}
                        title={t(readOnly ? "assets.readOnly" : "canvas.sidePanel.removeAsset")}
                        aria-label={t("canvas.sidePanel.removeAsset")}
                    >
                        <Trash2 className="size-4" />
                    </button>
                </Popconfirm>}
            </div>
            {previewOpen && canZoom ? <Image src={previewSrc} alt={asset.title} style={{ display: "none" }} preview={{ open: true, src: previewSrc, onOpenChange: setPreviewOpen }} /> : null}
        </div>
    );
}

function AssetCover({ asset, coverSrc, compact }: { asset: Asset; coverSrc: string; compact?: boolean }) {
    if (asset.kind === "palette") return <PaletteStrip swatches={asset.data.swatches} className="size-full rounded-md" />;
    if (asset.kind === "text") {
        if (compact) return <div className="size-full overflow-hidden whitespace-pre-wrap break-words p-2 text-left text-[11px] leading-snug opacity-80">{asset.data.content}</div>;
        return <FileText className="size-5 opacity-60" aria-hidden="true" />;
    }
    if (coverSrc) return <img src={coverSrc} alt="" className={asset.kind === "background" ? "size-full object-contain" : "size-full object-cover"} />;
    return asset.kind === "material" ? <SwatchBook className="size-5 opacity-60" aria-hidden="true" /> : <ImageIcon className="size-5 opacity-60" aria-hidden="true" />;
}

// ---------------------------------------------------------------------------
// Prompt library tab: collapsible source groups, hover quick preview, and view/insert actions.
// ---------------------------------------------------------------------------

const CanvasPromptsTab = memo(function CanvasPromptsTab({
    onInsert,
    onHoverPreview,
    theme,
}: {
    onInsert: (payload: InsertAssetPayload) => void;
    onHoverPreview: (target: CanvasHoverPreviewTarget | null) => void;
    theme: CanvasTheme;
}) {
    const { message } = App.useApp();
    const { t } = useTranslation();
    const sources = usePromptSourceStore((state) => state.sources);
    const enabledSources = useMemo(() => sources.filter((source) => source.enabled), [sources]);
    const [keyword, setKeyword] = useState("");
    const [selectedTags, setSelectedTags] = useState<string[]>([]);
    const [tagPickerOpen, setTagPickerOpen] = useState(false);
    const [expanded, setExpanded] = useState<Record<string, boolean>>({});
    const [workspaceOpen, setWorkspaceOpen] = useState(true);
    const [detail, setDetail] = useState<Prompt | null>(null);
    const workspaceId = getActiveWorkspace()?.id;
    const search = keyword.trim().toLowerCase();
    const [workspaceQuery, ...sourceQueries] = useQueries({
        queries: [
            { queryKey: ["prompts", workspaceId, "canvas-side-panel"], queryFn: fetchWorkspacePrompts, enabled: Boolean(workspaceId) },
            ...enabledSources.map((source) => ({
                queryKey: ["side-panel-prompts", source.id],
                queryFn: () => fetchSourcePrompts(source.id),
                enabled: Boolean(expanded[source.id] || search || selectedTags.length || tagPickerOpen),
                staleTime: 1000 * 60 * 60,
            })),
        ],
    });
    const showWorkspacePrompts = Boolean(workspaceId) && (!workspaceQuery.isSuccess || Boolean(workspaceQuery.data?.length));
    const showGroups = showWorkspacePrompts || enabledSources.length > 0;
    const loadedPrompts = [...(workspaceQuery.data || []), ...sourceQueries.flatMap((query) => query.data || [])];
    const tags = [...new Set([...collectPromptTags(loadedPrompts), ...selectedTags])];
    const tagPickerLoading = tagPickerOpen && (workspaceQuery.isLoading || sourceQueries.some((query) => query.isLoading));

    const copyPrompt = async (prompt: string) => {
        try {
            await navigator.clipboard.writeText(prompt);
            message.success(t("canvas.sidePanel.promptCopied"));
        } catch {
            message.error(t("canvas.sidePanel.copyFailed"));
        }
    };

    const openDetail = useCallback((prompt: Prompt) => {
        onHoverPreview(null);
        setDetail(prompt);
    }, [onHoverPreview]);

    const insertPrompt = useCallback((payload: InsertAssetPayload) => {
        onHoverPreview(null);
        onInsert(payload);
    }, [onHoverPreview, onInsert]);

    return (
        <div className="flex h-full flex-col" onMouseLeave={() => onHoverPreview(null)}>
            <SidePanelHeader title={t("canvas.sidePanel.prompts")} count={loadedPrompts.length || undefined} />
            {showGroups || selectedTags.length ? (
                <div className="space-y-2 px-3 pb-3">
                    <Input className="app-search-input" allowClear prefix={<Search className="size-4" style={{ color: theme.node.muted }} />} placeholder={t("canvas.sidePanel.searchPrompts")} value={keyword} onChange={(e) => setKeyword(e.target.value)} />
                    {tags.length || enabledSources.length ? (
                        <Select<string[]>
                            mode="multiple"
                            maxTagCount="responsive"
                            allowClear
                            aria-label={t("assets.filterTags")}
                            placeholder={t("assets.filterTags")}
                            className="w-full"
                            value={selectedTags}
                            onChange={setSelectedTags}
                            onOpenChange={setTagPickerOpen}
                            showSearch={{ optionFilterProp: "label" }}
                            notFoundContent={tagPickerLoading ? <Spin size="small" /> : undefined}
                            options={tags.map((name) => ({ value: name, label: name }))}
                        />
                    ) : null}
                </div>
            ) : null}
            <div className="min-h-0 flex-1 overflow-y-auto px-2 pb-3">
                {showGroups ? (
                    <div className="space-y-1">
                        {showWorkspacePrompts ? (
                            <PromptSourceGroup
                                sourceName={t("canvas.sidePanel.workspacePrompts")}
                                query={workspaceQuery}
                                keyword={search}
                                tags={selectedTags}
                                open={workspaceOpen}
                                theme={theme}
                                onToggle={() => setWorkspaceOpen((open) => !open)}
                                onInsert={insertPrompt}
                                onView={openDetail}
                                onHoverPreview={onHoverPreview}
                            />
                        ) : null}
                        {enabledSources.map((source, index) => (
                            <PromptSourceGroup
                                key={source.id}
                                sourceName={source.name}
                                query={sourceQueries[index]}
                                keyword={search}
                                tags={selectedTags}
                                open={!!expanded[source.id]}
                                theme={theme}
                                onToggle={() => setExpanded((prev) => ({ ...prev, [source.id]: !prev[source.id] }))}
                                onInsert={insertPrompt}
                                onView={openDetail}
                                onHoverPreview={onHoverPreview}
                            />
                        ))}
                    </div>
                ) : (
                    <div className="flex h-full flex-col items-center justify-center px-4 pb-20 text-center">
                        <BookOpen className="mb-4 size-7" strokeWidth={1.4} style={{ color: theme.node.faint }} />
                        <p className="text-sm font-medium">{t("canvas.sidePanel.noPrompts")}</p>
                    </div>
                )}
            </div>
            <PromptDetailDialog prompt={detail} onClose={() => setDetail(null)} onCopy={(prompt) => void copyPrompt(prompt)} />
        </div>
    );
});

function PromptSourceGroup({
    sourceName,
    query,
    keyword,
    tags,
    open,
    theme,
    onToggle,
    onInsert,
    onView,
    onHoverPreview,
}: {
    sourceName: string;
    query: UseQueryResult<Prompt[]>;
    keyword: string;
    tags: string[];
    open: boolean;
    theme: CanvasTheme;
    onToggle: () => void;
    onInsert: (payload: InsertAssetPayload) => void;
    onView: (prompt: Prompt) => void;
    onHoverPreview: (target: CanvasHoverPreviewTarget | null) => void;
}) {
    const { t } = useTranslation();
    const filtering = Boolean(keyword || tags.length);
    const showResults = open || filtering;

    const filtered = useMemo(() => {
        const items = query.data || [];
        return keyword || tags.length ? filterPrompts(items, { keyword, category: ALL_PROMPTS_OPTION, tags }) : items;
    }, [query.data, keyword, tags]);

    const insertPrompt = (item: Prompt) => onInsert({ kind: "text", content: item.prompt, title: item.title });

    return (
        <div>
            <SidePanelGroupHeader icon={BookOpen} title={sourceName} count={showResults && query.isSuccess ? filtered.length : undefined} open={showResults} onToggle={filtering ? undefined : onToggle} />
            {showResults ? (
                <div className="pb-1.5 pt-0.5">
                    {query.isLoading ? (
                        <div className="flex justify-center py-6">
                            <Spin size="small" />
                        </div>
                    ) : query.isError ? (
                        <button type="button" onClick={() => void query.refetch()} className="block w-full py-4 text-center text-xs text-red-500 opacity-80 transition hover:opacity-100">
                            {t("canvas.sidePanel.loadFailedRetry")}
                        </button>
                    ) : filtered.length ? (
                        <div className="space-y-0.5">
                            {filtered.map((item) => (
                                <PromptRow key={`${item.sourceId}:${item.id}`} item={item} theme={theme} onInsert={() => insertPrompt(item)} onView={() => onView(item)} onHoverPreview={onHoverPreview} />
                            ))}
                        </div>
                    ) : (
                        <div className="py-4 text-center text-xs" style={{ color: theme.node.muted }}>{filtering ? t("canvas.sidePanel.noMatchingPrompts") : t("canvas.sidePanel.sourceEmpty")}</div>
                    )}
                </div>
            ) : null}
        </div>
    );
}

function PromptRow({
    item,
    theme,
    onInsert,
    onView,
    onHoverPreview,
}: {
    item: Prompt;
    theme: CanvasTheme;
    onInsert: () => void;
    onView: () => void;
    onHoverPreview: (target: CanvasHoverPreviewTarget | null) => void;
}) {
    const { t } = useTranslation();
    return (
        <div
            data-side-panel-preview-item
            onMouseEnter={() => onHoverPreview({ kind: "prompt", prompt: item })}
            onMouseLeave={(event) => clearPreviewOnLeave(event, onHoverPreview)}
            className="group relative flex items-center rounded-lg transition hover:bg-black/5 dark:hover:bg-white/5"
        >
            <button type="button" onClick={onView} className="flex min-w-0 flex-1 items-center gap-3 py-2 pl-2 pr-1 text-left">
                {item.coverUrl ? (
                    <img src={item.coverUrl} alt="" className="size-10 shrink-0 rounded-md object-cover" loading="lazy" />
                ) : (
                    <span className="grid size-10 shrink-0 place-items-center rounded-md">
                        <FileText className="size-5 opacity-60" />
                    </span>
                )}
                <span className="min-w-0 flex-1 space-y-0.5">
                    <span className="block truncate text-sm font-medium leading-snug">{item.title}</span>
                    <span className="block truncate text-xs leading-snug opacity-50">{item.prompt}</span>
                </span>
            </button>
            <div className="flex shrink-0 items-center gap-0.5 pr-1.5">
                <button type="button" onClick={onView} className={ROW_ACTION_CLASS} aria-label={t("canvas.sidePanel.viewDetails")} title={t("canvas.sidePanel.viewDetails")}>
                    <Eye className="size-4" />
                </button>
                <button
                    type="button"
                    onClick={onInsert}
                    className={ROW_ACTION_CLASS}
                    style={{ color: theme.toolbar.activeText }}
                    aria-label={t("canvas.sidePanel.inserted")}
                    title={t("canvas.sidePanel.inserted")}
                >
                    <Plus className="size-4" />
                </button>
            </div>
        </div>
    );
}
