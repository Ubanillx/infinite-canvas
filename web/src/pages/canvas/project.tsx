import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { ReactNode, ChangeEvent as ReactChangeEvent, DragEvent as ReactDragEvent, MouseEvent as ReactMouseEvent, PointerEvent as ReactPointerEvent } from "react";
import { useNavigate, useParams, useSearchParams } from "react-router-dom";
import { Group, Video } from "lucide-react";
import { useMediaDownload } from "@/hooks/use-media-download";
import { useTranslation } from "react-i18next";
import { useShallow } from "zustand/react/shallow";

import { requestEdit, requestGeneration, requestImageQuestion } from "@/services/api/image";
import { requestAudioGeneration, storeGeneratedAudio } from "@/services/api/audio";
import { createVideoGenerationTask, isVideoTaskFailed, storeGeneratedVideo, waitForVideoGenerationTask } from "@/services/api/video";
import { defaultConfig, resolveModelScript, useConfigStore, useEffectiveConfig } from "@/stores/use-config-store";
import { ensureImagePreview, imageToDataUrl, uploadImage } from "@/services/image-storage";
import { uploadMediaFile, type UploadedFile } from "@/services/file-storage";
import { nanoid } from "nanoid";
import { getDataUrlByteSize, readImageMeta } from "@/lib/image-utils";
import { imageReferenceLabel } from "@/lib/image-reference-prompt";
import { canvasThemes, type CanvasBackgroundMode } from "@/lib/canvas-theme";
import { getCanvasConnectionIndex, getCanvasNodeIndex } from "@/lib/canvas/canvas-graph-index";
import { avoidCanvasNodeOverlap, expandCanvasGroups, placeCanvasNodes } from "@/lib/canvas/canvas-node-placement";
import { autoLayoutCanvas } from "@/lib/canvas/canvas-auto-layout";
import { assertCanvasTaskRequest, canvasTaskRetryConfig, savedCanvasTaskRetry } from "@/lib/canvas/canvas-generation-tasks";
import { createFrameTask } from "@/lib/canvas/frame-task";
import { useAssetStore, type AssetDraft } from "@/stores/use-asset-store";
import { useAssetMutationFeedback } from "@/lib/assets/asset-helpers";
import { useThemeStore } from "@/stores/use-theme-store";
import { cropDataUrl, splitDataUrl, upscaleDataUrl } from "@/lib/canvas/canvas-image-data";
import { fitNodeSize, nodeSizeFromRatio } from "@/lib/canvas/canvas-node-size";
import { captureVideoFrame, type VideoFramePosition } from "@/lib/canvas/canvas-video-frame";
import { App, Button, Modal } from "antd";
import { NODE_DEFAULT_SIZE, getNodeSpec } from "@/constant/canvas";
import { ActiveConnectionPath } from "@/components/canvas/canvas-connections";
import { CanvasConfigComposer } from "@/components/canvas/canvas-config-composer";
import { CanvasConfigNodePanel } from "@/components/canvas/canvas-config-node-panel";
import { CanvasNodeContextMenu } from "@/components/canvas/canvas-context-menu";
import { CanvasNodeAngleDialog, type CanvasImageAngleParams } from "@/components/canvas/canvas-node-angle-dialog";
import { CanvasImageLightbox } from "@/components/canvas/canvas-image-lightbox";
import { CanvasNodeCropDialog, type CanvasImageCropRect } from "@/components/canvas/canvas-node-crop-dialog";
import { CanvasNodeMaskEditDialog, type CanvasImageMaskEditPayload } from "@/components/canvas/canvas-node-mask-edit-dialog";
import { CanvasNodeSplitDialog, type CanvasImageSplitParams } from "@/components/canvas/canvas-node-split-dialog";
import { CanvasNodeUpscaleDialog, type CanvasImageUpscaleParams } from "@/components/canvas/canvas-node-upscale-dialog";
import { buildNodeGenerationContext, buildNodeGenerationInputs, buildNodeResponseMessages, hydrateNodeGenerationContext, type NodeGenerationInput } from "@/components/canvas/canvas-node-generation";
import { CanvasNodeHoverToolbar, CanvasNodeInfoModal } from "@/components/canvas/canvas-node-hover-toolbar";
import { CanvasSavePromptDialog, type CanvasPromptDraft } from "@/components/canvas/canvas-save-prompt-dialog";
import { CanvasSelectionToolbar } from "@/components/canvas/canvas-selection-toolbar";
import { CanvasReversePromptDialog } from "@/components/canvas/canvas-reverse-prompt-dialog";
import { InfiniteCanvas } from "@/components/canvas/infinite-canvas";
import { Minimap } from "@/components/canvas/canvas-mini-map";
import { CanvasNode } from "@/components/canvas/canvas-node";
import { CanvasNodePromptPanel, type CanvasNodeGenerationMode } from "@/components/canvas/canvas-node-prompt-panel";
import { CanvasToolbar } from "@/components/canvas/canvas-toolbar";
import { AssetPickerModal, type InsertAssetPayload } from "@/components/canvas/asset-picker-modal";
import { CanvasSidePanel } from "@/components/canvas/canvas-side-panel";
import { CanvasHoverPreviewOverlay, type CanvasHoverPreviewTarget } from "@/components/canvas/canvas-hover-preview";
import { CanvasPalettePanel } from "@/components/canvas/canvas-palette-panel";
import { CanvasMaterialPanel } from "@/components/canvas/canvas-material-panel";
import type { MaterialNodeTextureChange } from "@/components/canvas/nodes/palette-material-nodes";
import { CanvasZoomControls } from "@/components/canvas/canvas-zoom-controls";
import { useAgentStore } from "@/stores/use-agent-store";
import { flushCanvasSave, useCanvasStore } from "@/stores/canvas/use-canvas-store";
import type { TemplateCanvasContext } from "@/lib/agent/agent-template-tools";
import { useCanvasGenerationTasks } from "@/pages/canvas/hooks/use-canvas-generation-tasks";
import { useAgentBridge } from "@/pages/canvas/hooks/use-agent-bridge";
import { FullscreenPluginPanel, usePluginHost } from "@/pages/canvas/hooks/use-plugin-host";
import type { PluginProjectHost } from "@/lib/canvas/plugin-project";
import { readWorkspaceDataReceipt } from "@/services/workspace-data";
import { CanvasScene } from "@/pages/canvas/components/canvas-scene";
import { buildNodeMentionReferences, getGroupResourceNodes, isCanvasReferenceNode, resolveEffectiveMaterialTint, reuseCanvasResourceNodes, type CanvasResourceReference } from "@/lib/canvas/canvas-resource-references";
import { extractDominantColorsFromImage, findNearestColor } from "@/lib/color/color-math";
import { furnitureColorBook } from "@/lib/color/color-books";
import { useColorBookStore } from "@/stores/use-color-book-store";
import { exportCanvasProjects } from "@/lib/canvas/canvas-export";
import { applyNodeConfigPatch, audioMetadata, buildAudioGenerationMetadata, buildImageGenerationMetadata, createCanvasNode, imageMetadata, videoMetadata } from "@/lib/canvas/canvas-node-factory";
import { applyGroupSelection, applyUngroupSelection, canGroupSelectedNodes, canUngroupSelectedNodes, collectGroupMemberNodes, findContainingGroupId, findGroupDropTarget, focusViewportForNode, getConnectionTargetAnchor, getGroupWrapRect, nodeBounds, normalizeConnection, snapNodesIntoGroup } from "@/lib/canvas/canvas-node-geometry";
import {
    audioExtension,
    buildAngleLabel,
    buildAnglePrompt,
    buildGenerationConfig,
    findRetrySourceNode,
    generationReferenceUrls,
    getGenerationCount,
    getInputSummary,
    hasResumableVideoTask,
    canvasMediaUrls,
    hydrateCanvasImages,
    isAudioFile,
    isGenerationCanceled,
    resetInterruptedGeneration,
    resolveMetadataReferences,
    sourceNodeReferenceImages,
} from "@/lib/canvas/canvas-generation-helpers";
import { getNodeDefinition, isBuiltinNodeType as isBuiltinType, useNodeRegistryVersion } from "@/lib/canvas/node-registry";
import { registerBuiltinNodes } from "@/components/canvas/nodes/builtin-nodes";
import { CanvasPluginManagerModal } from "@/components/canvas/canvas-plugin-manager-modal";
import { CanvasRefreshShell } from "@/components/canvas/canvas-refresh-shell";
import { CanvasChannelAssistant } from "@/components/canvas/canvas-channel-assistant";
import { CanvasTopBar } from "@/components/canvas/canvas-top-bar";
import { CanvasCreateProjectDialog } from "@/components/canvas/canvas-create-project-dialog";
import { CanvasTemplateInsertDialog } from "@/components/canvas/canvas-template-insert-dialog";
import { positionTemplateContent } from "@/lib/canvas/canvas-template";
import { createReversePromptWorkflow, type CanvasReversePromptOptions } from "@/lib/canvas/canvas-reverse-prompt";
import { copyCanvasTemplateContent, requireTemplateWorkspace } from "@/services/canvas-templates";
import { getActiveWorkspace } from "@/lib/workspace";
import { addCanvasConflictCopy, registerCanvasConflictCopy, snapshotCanvasConflictCopy } from "@/lib/canvas/canvas-conflict-copy";
import { saveCanvasConflictCopy } from "@/services/workspace-data";
import { buildAgentGenerationPreferences } from "@/lib/agent/agent-generation-preferences";
import type { CanvasTemplateContent } from "@/types/canvas-template";
import { CanvasTemplateEditorDialog, type TemplateSource } from "@/components/canvas/canvas-template-editor-dialog";
import { ConnectionCreateMenu, NodeCreateMenu, type PendingConnectionCreate } from "@/components/canvas/canvas-create-menus";
import {
    CanvasNodeType,
    type CanvasAssistantImage,
    type CanvasAssistantSession,
    type CanvasConnection,
    type CanvasNodeData,
    type CanvasNodeImage,
    type CanvasNodeText,
    type CanvasNodeMetadata,
    type CanvasNodeTypeId,
    type ConnectionHandle,
    type ContextMenuState,
    type Position,
    type SelectionBox,
    type ViewportTransform,
} from "@/types/canvas";
import type { ReferenceImage } from "@/types/image";
import type { ReferenceAudio, ReferenceVideo } from "@/types/media";

// Register built-in nodes in the shared registry once when the module loads.
registerBuiltinNodes();

type CanvasClipboard = {
    nodes: CanvasNodeData[];
    connections: CanvasConnection[];
};

type ConnectionDropTarget = {
    nodeId: string | null;
    isNearNode: boolean;
};

type CanvasHistoryEntry = Pick<CanvasClipboard, "nodes" | "connections"> & {
    chatSessions: CanvasAssistantSession[];
    activeChatId: string | null;
    backgroundMode: CanvasBackgroundMode;
    showImageInfo: boolean;
};

type CanvasGenerationRequest = {
    targetNodeId: string;
    originNodeId: string;
    runningNodeId: string;
    controller: AbortController;
};

const VIDEO_NODE_MAX_WIDTH = 420;
const VIDEO_NODE_MAX_HEIGHT = 420;
// Stable empty reference array prevents `... || []` from invalidating CanvasNode's React.memo on every render.
const EMPTY_REFERENCES: CanvasResourceReference[] = [];
const CONNECTION_HANDLE_HIT_RADIUS = 40;
const CONNECTION_NODE_HIT_PADDING = 32;
const NODE_STATUS_IDLE = "idle" as const;
const NODE_STATUS_LOADING = "loading" as const;
const NODE_STATUS_SUCCESS = "success" as const;
const NODE_STATUS_ERROR = "error" as const;

function appendPlacedNodes(existing: CanvasNodeData[], incoming: CanvasNodeData[]) {
    const placed = placeCanvasNodes(existing, incoming);
    const groups = new Set(placed.flatMap((node) => [node.metadata?.groupId, node.type === CanvasNodeType.Group ? node.id : undefined].filter((id): id is string => Boolean(id))));
    return expandCanvasGroups([...existing, ...placed], groups);
}

function updatePlacedMediaNode(nodes: CanvasNodeData[], id: string, transform: (node: CanvasNodeData) => CanvasNodeData) {
    let resized = false;
    const updated = nodes.map((node) => {
        if (node.id !== id) return node;
        const next = transform(node);
        resized = next.width !== node.width || next.height !== node.height;
        return next;
    });
    return resized ? avoidCanvasNodeOverlap(updated, new Set([id])) : updated;
}

function applyGeneratedVideo(item: CanvasNodeData, video: UploadedFile, extra: CanvasNodeData["metadata"] = {}): CanvasNodeData {
    const videoSize = fitNodeSize(video.width || item.width, video.height || item.height, VIDEO_NODE_MAX_WIDTH, VIDEO_NODE_MAX_HEIGHT);
    return {
        ...item,
        width: videoSize.width,
        height: videoSize.height,
        position: { x: item.position.x + item.width / 2 - videoSize.width / 2, y: item.position.y + item.height / 2 - videoSize.height / 2 },
        metadata: { ...item.metadata, ...videoMetadata(video), ...extra },
    };
}

export default function CanvasPage() {
    const [mounted, setMounted] = useState(false);
    const { id: projectId } = useParams<{ id: string }>();

    useEffect(() => {
        setMounted(true);
    }, []);

    if (!mounted) return <CanvasRefreshShell />;

    // Keep editor state and async callbacks owned by one canvas, including its first autosave.
    return <InfiniteCanvasPage key={projectId} />;
}

function measureFocusFrame(container: HTMLDivElement | null, nodeId: string) {
    if (!container) return {};
    const nodeRect = container.querySelector<HTMLElement>(`[data-node-id="${nodeId}"]`)?.getBoundingClientRect();
    const panelRect = container.querySelector<HTMLElement>(`[data-node-id="${nodeId}"] [data-node-panel]`)?.getBoundingClientRect();
    const toolbarRect = document.querySelector<HTMLElement>(`[data-node-toolbar="${nodeId}"]`)?.getBoundingClientRect();
    const dockRect = document.querySelector<HTMLElement>("[data-canvas-bottom-toolbar]")?.getBoundingClientRect();
    const below = nodeRect && panelRect ? panelRect.bottom - nodeRect.bottom : 0;
    const above = nodeRect && toolbarRect ? nodeRect.top - toolbarRect.top : 0;
    return { above, below, bottomInset: dockRect && below > 0 ? Math.max(0, container.getBoundingClientRect().bottom - dockRect.top) : 0 };
}

function InfiniteCanvasPage() {
    const { message, modal } = App.useApp();
    const { t } = useTranslation();
    const downloadMedia = useMediaDownload();
    // Subscribe to the registry version so plugin registration changes rerender the canvas.
    const nodeRegistryVersion = useNodeRegistryVersion((state) => state.version);
    const params = useParams<{ id: string }>();
    const navigate = useNavigate();
    const [searchParams] = useSearchParams();
    const projectId = params.id || "";
    const localAgentConnected = useAgentStore((state) => state.connected);
    const localAgentActivity = useAgentStore((state) => state.activity);
    const localAgentEnabled = useAgentStore((state) => state.enabled);
    const localAgentEngine = useAgentStore((state) => state.engine);
    const fragmentBootstrap = useAgentStore((state) => state.fragmentBootstrap);
    const agentPanelOpen = useAgentStore((state) => state.panelOpen);
    const toggleAgentPanel = useAgentStore((state) => state.togglePanel);
    const openAgentPanel = useAgentStore((state) => state.openPanel);
    const containerRef = useRef<HTMLDivElement>(null);
    const viewportOverlayRef = useRef<HTMLElement>(null);
    const sceneCoverageRef = useRef<((viewport: ViewportTransform) => boolean) | null>(null);
    const imageInputRef = useRef<HTMLInputElement>(null);
    const uploadTargetRef = useRef<{ nodeId?: string; position?: Position } | null>(null);
    const clipboardRef = useRef<CanvasClipboard | null>(null);
    const historyRef = useRef<{ past: CanvasHistoryEntry[]; future: CanvasHistoryEntry[] }>({ past: [], future: [] });
    const lastHistoryRef = useRef<CanvasHistoryEntry | null>(null);
    const historyCommitTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const viewportSaveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const applyingHistoryRef = useRef(false);
    const historyPausedRef = useRef(false);
    const nodeDraggingRef = useRef(false);
    const dragRef = useRef<{
        isDraggingNode: boolean;
        hasMoved: boolean;
        pointerId?: number;
        startX: number;
        startY: number;
        // Keyed by node id so drag frames look positions up in O(1) instead of scanning the array per node.
        initialSelectedNodes: Map<string, { x: number; y: number }>;
        movedIds: Set<string>;
    }>({
        isDraggingNode: false,
        hasMoved: false,
        startX: 0,
        startY: 0,
        initialSelectedNodes: new Map(),
        movedIds: new Set(),
    });

    const config = useConfigStore((state) => state.config);
    const effectiveConfig = useEffectiveConfig();
    const isAiConfigReady = useConfigStore((state) => state.isAiConfigReady);
    const openConfigDialog = useConfigStore((state) => state.openConfigDialog);
    const showAssetMutationResult = useAssetMutationFeedback();
    const cleanupAssetImages = useAssetStore((state) => state.cleanupImages);
    const hydrated = useCanvasStore((state) => state.hydrated);
    const openProject = useCanvasStore((state) => state.openProject);
    const updateProject = useCanvasStore((state) => state.updateProject);
    const renameProject = useCanvasStore((state) => state.renameProject);
    const deleteProjects = useCanvasStore((state) => state.deleteProjects);
    const currentProject = useCanvasStore(useShallow((state) => {
        const project = state.projects.find((item) => item.id === projectId);
        return project ? { title: project.title, description: project.description, folderId: project.folderId } : undefined;
    }));
    const theme = canvasThemes[useThemeStore((state) => state.theme)];
    const [nodes, setNodes] = useState<CanvasNodeData[]>([]);
    const [connections, setConnections] = useState<CanvasConnection[]>([]);
    const [chatSessions, setChatSessions] = useState<CanvasAssistantSession[]>([]);
    const [channelAssistantOpen, setChannelAssistantOpen] = useState(false);
    const [activeChatId, setActiveChatId] = useState<string | null>(null);
    const [viewport, setViewport] = useState<ViewportTransform>({ x: 0, y: 0, k: 1 });
    const [canvasTool, setCanvasTool] = useState<"select" | "pan">("pan");
    const [size, setSize] = useState({ width: 1200, height: 720 });
    const [selectedNodeIds, setSelectedNodeIds] = useState<Set<string>>(new Set());
    const [selectedConnectionId, setSelectedConnectionId] = useState<string | null>(null);
    const [hoveredNodeId, setHoveredNodeId] = useState<string | null>(null);
    const [connectingParams, setConnectingParams] = useState<ConnectionHandle | null>(null);
    const [connectionTargetNodeId, setConnectionTargetNodeId] = useState<string | null>(null);
    const [pendingConnectionCreate, setPendingConnectionCreate] = useState<PendingConnectionCreate | null>(null);
    const [mouseWorld, setMouseWorld] = useState<Position>({ x: 0, y: 0 });
    const [selectionBox, setSelectionBox] = useState<SelectionBox | null>(null);
    const [contextMenu, setContextMenu] = useState<ContextMenuState | null>(null);
    const [nodeCreatePosition, setNodeCreatePosition] = useState<Position | null>(null);
    const [runningNodeId, setRunningNodeId] = useState<string | null>(null);
    const [isMiniMapOpen, setIsMiniMapOpen] = useState(false);
    const [backgroundMode, setBackgroundMode] = useState<CanvasBackgroundMode>("lines");
    const [showImageInfo, setShowImageInfo] = useState(false);
    const [clearConfirmOpen, setClearConfirmOpen] = useState(false);
    const [createProjectOpen, setCreateProjectOpen] = useState(false);
    const [templateSource, setTemplateSource] = useState<TemplateSource | null>(null);
    const [insertTemplateOpen, setInsertTemplateOpen] = useState(false);
    const [createTemplateId, setCreateTemplateId] = useState<string>();
    const templateActiveRef = useRef(true);
    const templateCanvasRef = useRef<TemplateCanvasContext | null>(null);
    const templateLoadedProjectRef = useRef("");
    useEffect(() => { templateActiveRef.current = true; return () => { templateActiveRef.current = false; }; }, []);
    const [assetPickerOpen, setAssetPickerOpen] = useState(false);
    const [projectLoaded, setProjectLoaded] = useState(false);
    const [projectLoadError, setProjectLoadError] = useState<Error | null>(null);
    const [restoreAttempt, setRestoreAttempt] = useState(0);
    const [toolbarNodeId, setToolbarNodeId] = useState<string | null>(null);
    const [nodeImageSettingsOpen, setNodeImageSettingsOpen] = useState(false);
    const [dialogNodeId, setDialogNodeId] = useState<string | null>(null);
    const [infoNodeId, setInfoNodeId] = useState<string | null>(null);
    const [savePromptDraft, setSavePromptDraft] = useState<CanvasPromptDraft | null>(null);
    const [pluginManagerOpen, setPluginManagerOpen] = useState(false);
    const [cropNodeId, setCropNodeId] = useState<string | null>(null);
    const [maskEditNodeId, setMaskEditNodeId] = useState<string | null>(null);
    const [splitNodeId, setSplitNodeId] = useState<string | null>(null);
    const [upscaleNodeId, setUpscaleNodeId] = useState<string | null>(null);
    const [superResolveNodeId, setSuperResolveNodeId] = useState<string | null>(null);
    const [angleNodeId, setAngleNodeId] = useState<string | null>(null);
    const [reversePromptNodeIds, setReversePromptNodeIds] = useState<string[] | null>(null);
    const [previewNodeId, setPreviewNodeId] = useState<string | null>(null);
    const [hoverPreviewTarget, setHoverPreviewTarget] = useState<CanvasHoverPreviewTarget | null>(null);
    const [previewImageId, setPreviewImageId] = useState<string | null>(null);
    const [titleEditing, setTitleEditing] = useState(false);
    const [titleDraft, setTitleDraft] = useState("");
    const [historyState, setHistoryState] = useState({ canUndo: false, canRedo: false });
    const [expandedBatchNodeIds, setExpandedBatchNodeIds] = useState<Set<string>>(new Set());
    const [isNodeDragging, setIsNodeDragging] = useState(false);
    const [isNodeResizing, setIsNodeResizing] = useState(false);
    const [dropTargetGroupId, setDropTargetGroupId] = useState<string | null>(null);
    const [referencePickerNodeId, setReferencePickerNodeId] = useState<string | null>(null);

    const nodesRef = useRef(nodes);
    const connectionsRef = useRef(connections);
    const selectedNodeIdsRef = useRef(selectedNodeIds);
    const viewportRef = useRef(viewport);
    const sizeRef = useRef(size);
    const focusAnimRef = useRef<number | null>(null);
    const generateNodeRef = useRef<((nodeId: string, mode: CanvasNodeGenerationMode, prompt: string, requestId?: string, onCreatedNodes?: (ids: string[]) => void) => Promise<void>) | null>(null);
    const connectingParamsRef = useRef(connectingParams);
    const connectionTargetNodeIdRef = useRef(connectionTargetNodeId);
    const selectionBoxRef = useRef(selectionBox);
    const pendingConnectionCreateRef = useRef(pendingConnectionCreate);
    const generationRequestsRef = useRef(new Map<string, CanvasGenerationRequest>());
    const videoPollIdsRef = useRef(new Set<string>());
    const canvasTasks = useCanvasGenerationTasks({ projectId, loaded: projectLoaded, nodes, nodesRef, connectionsRef, setNodes });
    const agentGenerationPreferences = useMemo(() => buildAgentGenerationPreferences(effectiveConfig), [effectiveConfig]);

    const createHistoryEntry = useCallback(
        (): CanvasHistoryEntry => ({
            nodes: nodesRef.current,
            connections: connectionsRef.current,
            chatSessions,
            activeChatId,
            backgroundMode,
            showImageInfo,
        }),
        [activeChatId, backgroundMode, chatSessions, showImageInfo],
    );
    const createHistoryEntryRef = useRef(createHistoryEntry);
    createHistoryEntryRef.current = createHistoryEntry;

    useEffect(() => {
        if (!projectLoaded) return;
        const workspaceId = getActiveWorkspace()?.id;
        let pendingCopy: ReturnType<typeof openProject> = null;
        return registerCanvasConflictCopy(async () => {
            const workspace = getActiveWorkspace();
            const project = openProject(projectId);
            if (!workspaceId || !workspace || workspace.id !== workspaceId || workspace.role === "viewer" || !project) throw new Error("当前画布或工作区不可写");
            if (!pendingCopy) {
                const now = new Date().toISOString();
                pendingCopy = snapshotCanvasConflictCopy({ ...project, ...createHistoryEntryRef.current(), viewport: viewportRef.current }, nanoid(), now);
            }
            const copy = pendingCopy;
            await saveCanvasConflictCopy(workspace.id, (latest) => addCanvasConflictCopy(latest, copy));
            if (getActiveWorkspace()?.id === workspaceId && window.location.pathname === `/canvas/${encodeURIComponent(projectId)}`) window.location.assign(`/canvas/${encodeURIComponent(copy.id)}`);
        });
    }, [openProject, projectId, projectLoaded]);

    const cleanupCanvasFiles = useCallback(
        (extra?: unknown) => {
            cleanupAssetImages({ extra, history: historyRef.current, lastHistory: lastHistoryRef.current });
        },
        [cleanupAssetImages],
    );

    const startGenerationRequest = useCallback((targetNodeId: string, originNodeId: string, runningId = originNodeId, controller = new AbortController()) => {
        const previous = generationRequestsRef.current.get(targetNodeId);
        if (previous?.controller !== controller) previous?.controller.abort();
        generationRequestsRef.current.set(targetNodeId, { targetNodeId, originNodeId, runningNodeId: runningId, controller });
        return controller;
    }, []);

    const finishGenerationRequest = useCallback((targetNodeId: string, controller: AbortController) => {
        const request = generationRequestsRef.current.get(targetNodeId);
        if (request?.controller === controller) generationRequestsRef.current.delete(targetNodeId);
    }, []);

    const completeVideoNodeTask = useCallback(
        async (nodeId: string, config: Parameters<typeof buildGenerationConfig>[0], prompt: string, images: Parameters<typeof createVideoGenerationTask>[2], signal: AbortSignal, extra: CanvasNodeData["metadata"] = {}, videos: ReferenceVideo[] = [], audios: ReferenceAudio[] = []) => {
            if (!resolveModelScript(config, config.model)) {
                await canvasTasks.run({ nodeId, originNodeId: nodeId, kind: "video", config, prompt, images, videos, audios, signal });
                return;
            }
            setNodes((items) => items.map((node) => node.id === nodeId ? { ...node, metadata: { ...node.metadata, generationTask: undefined } } : node));
            const task = await createVideoGenerationTask(config, prompt, images, { signal, videos, audios });
            if (task.provider !== "plugin") {
                const provider = task.provider;
                setNodes((prev) => prev.map((item) => (item.id === nodeId ? { ...item, metadata: { ...item.metadata, videoTaskId: task.id, videoTaskProvider: provider, model: config.model } } : item)));
            }
            const video = await storeGeneratedVideo(await waitForVideoGenerationTask(config, task, { signal }));
            setNodes((prev) => updatePlacedMediaNode(prev, nodeId, (item) => applyGeneratedVideo(item, video, { prompt, model: config.model, ...extra })));
        },
        [canvasTasks.run],
    );

    const pollVideoNodeTask = useCallback(
        async (node: CanvasNodeData, silent = false) => {
            const taskId = node.metadata?.videoTaskId;
            if (!taskId || node.metadata?.content || generationRequestsRef.current.has(node.id) || videoPollIdsRef.current.has(node.id)) return;
            videoPollIdsRef.current.add(node.id);
            let controller: AbortController | undefined;
            try {
                const generationConfig = buildGenerationConfig(effectiveConfig, node, "video");
                if (!isAiConfigReady(generationConfig, generationConfig.model)) {
                    if (silent) {
                        setNodes((prev) => prev.map((item) => (item.id === node.id ? { ...item, metadata: { ...item.metadata, status: NODE_STATUS_ERROR, errorDetails: t("workbench.configFirst") } } : item)));
                        return;
                    }
                    openConfigDialog(true);
                    return;
                }
                setRunningNodeId(node.id);
                setNodes((prev) => prev.map((item) => (item.id === node.id ? { ...item, metadata: { ...item.metadata, status: NODE_STATUS_LOADING, errorDetails: undefined } } : item)));
                controller = startGenerationRequest(node.id, node.id, node.id);
                const video = await storeGeneratedVideo(await waitForVideoGenerationTask(generationConfig, { id: taskId, provider: node.metadata?.videoTaskProvider || "openai", model: generationConfig.model }, { signal: controller.signal }));
                setNodes((prev) =>
                    updatePlacedMediaNode(prev, node.id, (item) =>
                        applyGeneratedVideo(item, video, {
                                  prompt: item.metadata?.prompt,
                                  model: generationConfig.model,
                                  size: generationConfig.size,
                                  seconds: generationConfig.videoSeconds,
                                  vquality: generationConfig.vquality,
                                  generateAudio: generationConfig.videoGenerateAudio,
                                  watermark: generationConfig.videoWatermark,
                                  videoMode: generationConfig.videoMode,
                              }),
                    ),
                );
            } catch (error) {
                if (isGenerationCanceled(error)) return;
                const errorDetails = error instanceof Error ? error.message : t("canvas.projectPage.generationFailed");
                message.error(errorDetails);
                setNodes((prev) =>
                    prev.map((item) =>
                        item.id === node.id
                            ? {
                                  ...item,
                                  metadata: {
                                      ...item.metadata,
                                      status: item.metadata?.content ? NODE_STATUS_SUCCESS : NODE_STATUS_ERROR,
                                      errorDetails: item.metadata?.content ? undefined : errorDetails,
                                      ...(isVideoTaskFailed(error) ? { videoTaskId: undefined } : {}),
                                  },
                              }
                            : item,
                    ),
                );
            } finally {
                videoPollIdsRef.current.delete(node.id);
                if (controller) {
                    finishGenerationRequest(node.id, controller);
                    setRunningNodeId((current) => (current === node.id ? null : current));
                }
            }
        },
        [canvasTasks.run, effectiveConfig, finishGenerationRequest, isAiConfigReady, message, openConfigDialog, startGenerationRequest, t],
    );

    const stopGenerationByRunningId = useCallback((runningId: string) => {
        canvasTasks.stop(runningId);
        const affectedNodeIds = new Set<string>();
        generationRequestsRef.current.forEach((request) => {
            if (request.runningNodeId !== runningId) return;
            request.controller.abort();
            generationRequestsRef.current.delete(request.targetNodeId);
            affectedNodeIds.add(request.targetNodeId);
            affectedNodeIds.add(request.originNodeId);
        });
        setRunningNodeId((current) => (current === runningId ? null : current));
        if (!affectedNodeIds.size) return;
        setNodes((prev) =>
            prev.map((node) =>
                affectedNodeIds.has(node.id) && !node.metadata?.generationTask && node.metadata?.status === NODE_STATUS_LOADING
                    ? {
                          ...node,
                          metadata: {
                              ...node.metadata,
                              status: NODE_STATUS_IDLE,
                              errorDetails: undefined,
                              images: node.metadata.images?.map((image) => (image.status === NODE_STATUS_LOADING ? { ...image, status: NODE_STATUS_ERROR, errorDetails: t("common.requestCanceled") } : image)),
                              texts: node.metadata.texts?.map((text) => (text.status === NODE_STATUS_LOADING ? { ...text, status: NODE_STATUS_ERROR, errorDetails: t("common.requestCanceled") } : text)),
                          },
                      }
                    : node,
            ),
        );
    }, [canvasTasks.stop, t]);

    const confirmStopGeneration = useCallback(
        (nodeId: string) => {
            modal.confirm({
                title: t("canvas.projectPage.stopTitle"),
                content: nodesRef.current.some((node) => node.metadata?.generationTask && (node.id === nodeId || node.metadata.generationTask.originNodeId === nodeId)) ? "停止本页等待后，服务端任务仍可能继续执行和计费。可通过重试或重新打开画布读取原任务结果。" : t("canvas.projectPage.stopDescription"),
                okText: t("canvas.projectPage.stop"),
                cancelText: t("canvas.projectPage.continue"),
                okButtonProps: { danger: true },
                onOk: () => stopGenerationByRunningId(nodeId),
            });
        },
        [modal, stopGenerationByRunningId, t],
    );

    useEffect(() => {
        if (!hydrated) return;
        let active = true;
        templateLoadedProjectRef.current = "";
        templateCanvasRef.current = null;
        setProjectLoaded(false);
        setProjectLoadError(null);
        const project = openProject(projectId);
        if (!project) {
            navigate("/canvas", { replace: true });
            return;
        }

        const restore = async () => {
            const workspaceId = getActiveWorkspace()?.id;
            if (!workspaceId) throw new Error("未选择工作区");
            const restoredNodes = canvasMediaUrls(resetInterruptedGeneration(project.nodes), workspaceId);
            const restoredSessions = project.chatSessions || [];
            if (!active) return;
            setNodes(restoredNodes);
            setConnections(project.connections);
            setChatSessions(restoredSessions);
            setActiveChatId(project.activeChatId || null);
            setBackgroundMode(project.backgroundMode);
            setShowImageInfo(project.showImageInfo || false);
            setViewport(project.viewport);
            historyRef.current = { past: [], future: [] };
            if (historyCommitTimerRef.current) {
                clearTimeout(historyCommitTimerRef.current);
                historyCommitTimerRef.current = null;
            }
            lastHistoryRef.current = {
                nodes: restoredNodes,
                connections: project.connections,
                chatSessions: restoredSessions,
                activeChatId: project.activeChatId || null,
                backgroundMode: project.backgroundMode,
                showImageInfo: project.showImageInfo || false,
            };
            setHistoryState({ canUndo: false, canRedo: false });
            templateLoadedProjectRef.current = projectId;
            setProjectLoaded(true);
        };
        void restore().catch((error) => {
            if (active) setProjectLoadError(error instanceof Error ? error : new Error());
        });
        return () => { active = false; };
    }, [hydrated, navigate, openProject, projectId, restoreAttempt]);

    useEffect(() => {
        if (!projectLoaded) return;
        nodesRef.current.filter((node) => !node.metadata?.generationTask && hasResumableVideoTask(node)).forEach((node) => void pollVideoNodeTask(node, true));
        // Resume once after the current canvas is restored, not on later config identity changes.
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [projectLoaded]);

    useEffect(() => {
        if (!projectLoaded || !["new", "recent", "choose"].includes(searchParams.get("mode") || "")) return;
        if (!searchParams.has("agentUrl") && !localAgentEnabled && !fragmentBootstrap) openAgentPanel();
    }, [fragmentBootstrap, localAgentEnabled, openAgentPanel, projectLoaded, searchParams]);

    useEffect(() => {
        if (!projectLoaded || applyingHistoryRef.current || historyPausedRef.current || isNodeResizing) return;
        const next = createHistoryEntry();
        const previous = lastHistoryRef.current;
        if (
            previous?.nodes === next.nodes &&
            previous.connections === next.connections &&
            previous.chatSessions === next.chatSessions &&
            previous.activeChatId === next.activeChatId &&
            previous.backgroundMode === next.backgroundMode &&
            previous.showImageInfo === next.showImageInfo
        )
            return;

        if (historyCommitTimerRef.current) clearTimeout(historyCommitTimerRef.current);
        historyCommitTimerRef.current = setTimeout(() => {
            const current = createHistoryEntry();
            const last = lastHistoryRef.current;
            if (!last) return;
            historyRef.current.past = [...historyRef.current.past.slice(-49), last];
            historyRef.current.future = [];
            setHistoryState({ canUndo: true, canRedo: false });
            lastHistoryRef.current = current;
            historyCommitTimerRef.current = null;
        }, 180);

        return () => {
            if (historyCommitTimerRef.current) {
                clearTimeout(historyCommitTimerRef.current);
                historyCommitTimerRef.current = null;
            }
        };
    }, [activeChatId, backgroundMode, chatSessions, connections, createHistoryEntry, isNodeDragging, isNodeResizing, nodes, projectLoaded, showImageInfo]);

    useEffect(() => {
        if (!projectLoaded || historyPausedRef.current || isNodeDragging || isNodeResizing) return;
        updateProject(projectId, { nodes, connections, chatSessions, activeChatId, backgroundMode, showImageInfo });
    }, [activeChatId, backgroundMode, chatSessions, connections, isNodeDragging, isNodeResizing, nodes, projectId, projectLoaded, showImageInfo, updateProject]);

    useEffect(() => {
        if (!dialogNodeId) setNodeImageSettingsOpen(false);
    }, [dialogNodeId]);

    useEffect(() => {
        if (!projectLoaded) return;
        if (viewportSaveTimerRef.current) clearTimeout(viewportSaveTimerRef.current);
        viewportSaveTimerRef.current = setTimeout(() => {
            updateProject(projectId, { viewport });
            viewportSaveTimerRef.current = null;
        }, 500);
        return () => {
            if (viewportSaveTimerRef.current) clearTimeout(viewportSaveTimerRef.current);
        };
    }, [projectId, projectLoaded, updateProject, viewport]);

    useLayoutEffect(() => {
        nodesRef.current = nodes;
        connectionsRef.current = connections;
        selectedNodeIdsRef.current = selectedNodeIds;
        sizeRef.current = size;
        connectingParamsRef.current = connectingParams;
        connectionTargetNodeIdRef.current = connectionTargetNodeId;
        pendingConnectionCreateRef.current = pendingConnectionCreate;
    }, [nodes, connections, selectedNodeIds, size, connectingParams, connectionTargetNodeId, pendingConnectionCreate]);

    useLayoutEffect(() => {
        selectionBoxRef.current = selectionBox;
    }, [selectionBox]);

    useEffect(() => {
        if (!projectLoaded) return;
        const el = containerRef.current;
        if (!el) return;

        const updateSize = (width: number, height: number) => {
            setSize((current) => current.width === width && current.height === height ? current : { width, height });
        };

        updateSize(el.clientWidth, el.clientHeight);
        const resizeObserver = new ResizeObserver(([entry]) => updateSize(entry.contentRect.width, entry.contentRect.height));
        resizeObserver.observe(el);
        return () => resizeObserver.disconnect();
    }, [projectLoaded]);

    const screenToCanvas = useCallback((clientX: number, clientY: number) => {
        const rect = containerRef.current?.getBoundingClientRect();
        const currentViewport = viewportRef.current;
        const localX = clientX - (rect?.left || 0);
        const localY = clientY - (rect?.top || 0);

        return {
            x: (localX - currentViewport.x) / currentViewport.k,
            y: (localY - currentViewport.y) / currentViewport.k,
        };
    }, []);

    const getCanvasCenter = useCallback(() => {
        const current = viewportRef.current;
        return { x: (sizeRef.current.width / 2 - current.x) / current.k, y: (sizeRef.current.height / 2 - current.y) / current.k };
    }, []);

    const setConnecting = useCallback((next: ConnectionHandle | null) => {
        connectingParamsRef.current = next;
        setConnectingParams(next);
        if (!next) {
            connectionTargetNodeIdRef.current = null;
            setConnectionTargetNodeId(null);
        }
    }, []);

    const keepNodeToolbar = useCallback(
        (nodeId: string) => {
            if (nodeDraggingRef.current || nodeImageSettingsOpen || !selectedNodeIdsRef.current.has(nodeId)) return;
            setToolbarNodeId(nodeId);
        },
        [nodeImageSettingsOpen],
    );

    const hideNodeToolbar = useCallback(() => {}, []);

    const connectNodes = useCallback(
        (current: ConnectionHandle, targetNodeId: string) => {
            if (current.nodeId === targetNodeId) return;

            const connection = normalizeConnection(current.nodeId, targetNodeId, nodesRef.current, current.handleType);
            if (!connection) {
                message.warning(t("canvas.projectPage.configConnection"));
                return;
            }
            const { fromNodeId, toNodeId } = connection;
            const exists = connectionsRef.current.some((conn) => conn.fromNodeId === fromNodeId && conn.toNodeId === toNodeId);
            if (!exists) {
                setConnections((prev) => [...prev, { id: `conn-${Date.now()}`, fromNodeId, toNodeId }]);
            }
            setContextMenu(null);
        },
        [message, t],
    );

    const createConnectedNode = useCallback(
        (type: CanvasNodeType, pending: PendingConnectionCreate) => {
            const metadata = type === CanvasNodeType.Config ? { model: effectiveConfig.imageModel || effectiveConfig.model, size: effectiveConfig.size, count: getGenerationCount(effectiveConfig.canvasImageCount || effectiveConfig.count) } : undefined;
            const newNode = createCanvasNode(type, pending.position, metadata);
            const connection = normalizeConnection(pending.connection.nodeId, newNode.id, [...nodesRef.current, newNode], pending.connection.handleType);
            if (!connection) {
                message.warning(t("canvas.projectPage.configConnection"));
                return;
            }
            setNodes((prev) => appendPlacedNodes(prev, [newNode]));
            setConnections((prev) => [...prev, { id: nanoid(), ...connection }]);
            setSelectedNodeIds(new Set([newNode.id]));
            setSelectedConnectionId(null);
            if (type !== CanvasNodeType.Text && type !== CanvasNodeType.Audio) setDialogNodeId(newNode.id);
            setPendingConnectionCreate(null);
            setConnecting(null);
        },
        [effectiveConfig.canvasImageCount, effectiveConfig.count, effectiveConfig.imageModel, effectiveConfig.model, effectiveConfig.size, message, setConnecting, t],
    );

    const cancelPendingConnectionCreate = useCallback(() => {
        setPendingConnectionCreate(null);
        setConnecting(null);
    }, [setConnecting]);

    const getConnectionDropTarget = useCallback(
        (world: Position, current: ConnectionHandle): ConnectionDropTarget => {
            const scale = Math.max(viewportRef.current.k, 0.05);
            const padding = CONNECTION_NODE_HIT_PADDING / scale;
            const handleRadius = CONNECTION_HANDLE_HIT_RADIUS / scale;
            let isNearNode = false;
            let bestNodeId: string | null = null;
            let bestPriority = Number.POSITIVE_INFINITY;

            for (let index = nodesRef.current.length - 1; index >= 0; index -= 1) {
                const node = nodesRef.current[index];
                const anchor = getConnectionTargetAnchor(node, current);
                const dx = world.x - anchor.x;
                const dy = world.y - anchor.y;
                const hitsHandle = dx * dx + dy * dy <= handleRadius * handleRadius;
                const hitsInside = world.x >= node.position.x && world.x <= node.position.x + node.width && world.y >= node.position.y && world.y <= node.position.y + node.height;
                const hitsExpanded = world.x >= node.position.x - padding && world.x <= node.position.x + node.width + padding && world.y >= node.position.y - padding && world.y <= node.position.y + node.height + padding;

                if (!hitsHandle && !hitsInside && !hitsExpanded) continue;
                isNearNode = true;
                if (node.id === current.nodeId || !normalizeConnection(current.nodeId, node.id, nodesRef.current, current.handleType)) continue;

                const priority = hitsInside ? 0 : hitsHandle ? 1 : 2;
                if (priority < bestPriority) {
                    bestNodeId = node.id;
                    bestPriority = priority;
                    if (priority === 0) break;
                }
            }

            return { nodeId: bestNodeId, isNearNode };
        },
        [],
    );

    const nodeById = useMemo(() => getCanvasNodeIndex(nodes).byId, [nodes]);
    const connectionIndex = useMemo(() => getCanvasConnectionIndex(connections), [connections]);

    // The toolbar follows a single selected node selected by click, creation, marquee, or keyboard.
    // It stays hidden for multi-selection and while isNodeDragging is true.
    const singleSelectedNodeId = selectedNodeIds.size === 1 ? Array.from(selectedNodeIds)[0] : null;
    const toolbarNode = (toolbarNodeId ? nodeById.get(toolbarNodeId) || null : null) || (singleSelectedNodeId ? nodeById.get(singleSelectedNodeId) || null : null);
    const infoNode = infoNodeId ? nodeById.get(infoNodeId) || null : null;
    const cropNode = cropNodeId ? nodeById.get(cropNodeId) || null : null;
    const maskEditNode = maskEditNodeId ? nodeById.get(maskEditNodeId) || null : null;
    const splitNode = splitNodeId ? nodeById.get(splitNodeId) || null : null;
    const upscaleNode = upscaleNodeId ? nodeById.get(upscaleNodeId) || null : null;
    const superResolveNode = superResolveNodeId ? nodeById.get(superResolveNodeId) || null : null;
    const angleNode = angleNodeId ? nodeById.get(angleNodeId) || null : null;
    const contextMenuNode = contextMenu?.type === "node" ? nodeById.get(contextMenu.nodeId) || null : null;
    const previewNode = previewNodeId ? nodeById.get(previewNodeId) || null : null;
    const previewContent = previewImageId ? previewNode?.metadata?.images?.find((image) => image.id === previewImageId)?.content : previewNode?.metadata?.content;
    const hasMultipleSelectedNodes = selectedNodeIds.size > 1;
    const selectedNodes = useMemo(() => nodes.filter((node) => selectedNodeIds.has(node.id)), [nodes, selectedNodeIds]);
    const showSelectionToolbar = hasMultipleSelectedNodes || selectedNodes[0]?.type === CanvasNodeType.Group;
    const canGroupSelection = useMemo(() => canGroupSelectedNodes(selectedNodeIds, nodes), [selectedNodeIds, nodes]);
    const canUngroupSelection = useMemo(() => canUngroupSelectedNodes(selectedNodeIds, nodes), [selectedNodeIds, nodes]);
    const activeNodeId = hasMultipleSelectedNodes ? null : hoveredNodeId || (selectedNodeIds.size === 1 ? Array.from(selectedNodeIds)[0] : null);
    const resourceNodesRef = useRef(nodes);
    const resourceNodes = useMemo(() => reuseCanvasResourceNodes(resourceNodesRef.current, nodes), [nodes, nodeRegistryVersion]);
    useLayoutEffect(() => { resourceNodesRef.current = resourceNodes; }, [resourceNodes]);
    const { byId: resourceNodeById, byGroup: resourceNodesByGroup } = useMemo(() => getCanvasNodeIndex(resourceNodes), [resourceNodes]);
    const relatedHighlight = useMemo(() => {
        const nodeIds = new Set<string>();
        const connectionIds = new Set<string>();

        if (!activeNodeId) return { nodeIds, connectionIds };

        const addNode = (nodeId: string) => {
            nodeIds.add(nodeId);
            if (resourceNodeById.get(nodeId)?.type === CanvasNodeType.Group) resourceNodesByGroup.get(nodeId)?.forEach((node) => nodeIds.add(node.id));
        };
        addNode(activeNodeId);
        const addConnection = (connection: CanvasConnection) => {
            connectionIds.add(connection.id);
            addNode(connection.fromNodeId);
            addNode(connection.toNodeId);
        };
        connectionIndex.incoming.get(activeNodeId)?.forEach(addConnection);
        connectionIndex.outgoing.get(activeNodeId)?.forEach(addConnection);

        return { nodeIds, connectionIds };
    }, [activeNodeId, connectionIndex, resourceNodeById, resourceNodesByGroup]);

    const configInputsById = useMemo(() => {
        const map = new Map<string, NodeGenerationInput[]>();
        resourceNodes.forEach((node) => {
            if (node.type !== CanvasNodeType.Config) return;
            map.set(node.id, buildNodeGenerationInputs(node.id, resourceNodes, connections, true));
        });
        return map;
    }, [connections, resourceNodes, nodeRegistryVersion]);
    const mentionReferencesByNodeId = useMemo(() => {
        const map = new Map<string, ReturnType<typeof buildNodeMentionReferences>>();
        // Only selected text editors and the open prompt panel consume mentions.
        const ids = new Set(selectedNodeIds);
        if (dialogNodeId) ids.add(dialogNodeId);
        ids.forEach((id) => {
            const node = resourceNodeById.get(id);
            if (node && (node.type === CanvasNodeType.Text || (id === dialogNodeId && node.type !== CanvasNodeType.Config && node.type !== CanvasNodeType.Palette && node.type !== CanvasNodeType.Material))) map.set(id, buildNodeMentionReferences(node, resourceNodes, connections));
        });
        return map;
    }, [connections, dialogNodeId, resourceNodeById, resourceNodes, nodeRegistryVersion, selectedNodeIds, t]);
    const connectedNodesByNodeId = useMemo(() => {
        const map = new Map<string, CanvasNodeData[]>();
        // Only the open node panel consumes this list.
        if (!dialogNodeId) return map;
        const connected: CanvasNodeData[] = [];
        connectionIndex.incoming.get(dialogNodeId)?.forEach((connection) => {
            const source = nodeById.get(connection.fromNodeId);
            if (source) connected.push(source);
        });
        map.set(dialogNodeId, connected);
        return map;
    }, [connectionIndex, dialogNodeId, nodeById]);
    const referenceConnectedNodeIds = useMemo(() => {
        const ids = new Set<string>();
        if (!referencePickerNodeId) return ids;
        ids.add(referencePickerNodeId);
        connectionIndex.incoming.get(referencePickerNodeId)?.forEach((connection) => {
            const node = resourceNodeById.get(connection.fromNodeId);
            if (!node) return;
            ids.add(node.id);
            if (node.type === CanvasNodeType.Group) getGroupResourceNodes(node.id, resourceNodes).forEach((child) => ids.add(child.id));
        });
        return ids;
    }, [connectionIndex, resourceNodeById, resourceNodes, referencePickerNodeId]);
    const { applyAgentOps } = useAgentBridge({
        templateCanvasRef,
        projectId,
        title: currentProject?.title,
        nodes,
        connections,
        selectedNodeIds,
        viewport,
        generationPreferences: agentGenerationPreferences,
        nodesRef,
        connectionsRef,
        selectedNodeIdsRef,
        viewportRef,
        sizeRef,
        generateNodeRef,
        setNodes,
        setConnections,
        setSelectedNodeIds,
        setSelectedConnectionId,
        setViewport,
        setContextMenu,
    });

    const pluginWorkspaceId = useRef(getActiveWorkspace()?.id || "").current;
    const isPluginProjectActive = useCallback(() => templateActiveRef.current && templateLoadedProjectRef.current === projectId && window.location.pathname === `/canvas/${encodeURIComponent(projectId)}` && Boolean(openProject(projectId)), [openProject, projectId]);
    const { pluginHost, renderPluginPanel, buildNodeToolbarItems, closePanel } = usePluginHost({
        effectiveConfig,
        isAiConfigReady,
        openConfigDialog,
        theme,
        nodesRef,
        connectionsRef,
        viewportRef,
        setNodes,
        setDialogNodeId,
        applyAgentOps,
        workspaceId: pluginWorkspaceId,
        isActive: isPluginProjectActive,
    });
    const pluginImports = useRef(new Map<string, {
        nodes: CanvasNodeData[];
        connections: CanvasConnection[];
        attempted: boolean;
        pending?: ReturnType<PluginProjectHost["importMedia"]>;
        commit?: Awaited<ReturnType<PluginProjectHost["importMedia"]>>;
    }>());
    const pluginProjectHost = useMemo<PluginProjectHost>(() => {
        async function commit(nodes: CanvasNodeData[], connections = connectionsRef.current) {
            const workspace = getActiveWorkspace();
            if (workspace?.id !== pluginWorkspaceId || workspace.role === "viewer" || !isPluginProjectActive()) throw new Error("当前画布或工作区不可写");
            nodesRef.current = nodes;
            connectionsRef.current = connections;
            setNodes(nodes);
            setConnections(connections);
            updateProject(projectId, { nodes, connections });
            return flushCanvasSave(pluginWorkspaceId, { reconcileLostResponse: true });
        }
        return {
            workspaceId: pluginWorkspaceId,
            projectId,
            isActive: isPluginProjectActive,
            getNode: (id) => getCanvasNodeIndex(nodesRef.current).byId.get(id) || null,
            getUpstream: (id) => (getCanvasConnectionIndex(connectionsRef.current).incoming.get(id) || []).flatMap(({ fromNodeId }) => {
                const node = getCanvasNodeIndex(nodesRef.current).byId.get(fromNodeId);
                return node ? [node] : [];
            }),
            saveScene: (id, pluginScene) => commit(nodesRef.current.map((node) => node.id === id ? { ...node, metadata: { ...node.metadata, pluginScene } } : node)),
            async importMedia(id, files, importId, check, signal) {
                const key = `${pluginWorkspaceId}:${projectId}:${id}:${importId}`;
                let operation = pluginImports.current.get(key);
                if (!operation) {
                    operation = { nodes: [], connections: [], attempted: false };
                    const index = getCanvasNodeIndex(nodesRef.current).byId;
                    for (let item = 0; item < files.length; item++) {
                        const node = index.get(`plugin-import:${id}:${importId}:${item}`);
                        if (!node) break;
                        operation.nodes.push(node);
                        operation.connections.push({ id: `plugin-import-edge:${id}:${importId}:${item}`, fromNodeId: id, toNodeId: node.id });
                    }
                    operation.attempted = operation.nodes.length > 0;
                    pluginImports.current.set(key, operation);
                }
                if (operation.commit) return operation.commit;
                if (operation.pending) return operation.pending;
                const staged = operation;
                staged.pending = (async () => {
                    check();
                    if (staged.attempted) {
                        const receipt = await readWorkspaceDataReceipt<{ state?: { projects?: Array<{ id: string; nodes: CanvasNodeData[]; connections: CanvasConnection[] }> } }>("canvas", pluginWorkspaceId, signal);
                        check();
                        const projects = receipt.payload?.state?.projects;
                        const saved = Array.isArray(projects) ? projects.find((item) => item?.id === projectId) : undefined;
                        const savedNodes = new Map((Array.isArray(saved?.nodes) ? saved.nodes : []).map((node) => [node.id, node]));
                        const savedEdges = new Map((Array.isArray(saved?.connections) ? saved.connections : []).map((edge) => [edge.id, edge]));
                        if (staged.nodes.length === files.length && staged.nodes.every((node) => savedNodes.get(node.id)?.metadata?.storageKey === node.metadata?.storageKey) && staged.connections.every((edge) => {
                            const savedEdge = savedEdges.get(edge.id);
                            return savedEdge?.fromNodeId === edge.fromNodeId && savedEdge.toNodeId === edge.toNodeId;
                        })) {
                            staged.commit = { ...receipt.commit, nodeIds: staged.nodes.map((node) => node.id) };
                            return staged.commit;
                        }
                    }
                    const source = getCanvasNodeIndex(nodesRef.current).byId.get(id)!;
                    for (let index = staged.nodes.length; index < files.length; index++) {
                        check();
                        const file = files[index];
                        const media = file.type.startsWith("image/") ? await uploadImage(file, { workspaceId: pluginWorkspaceId, signal }) : await uploadMediaFile(file, "video", { workspaceId: pluginWorkspaceId, signal });
                        check();
                        const image = file.type.startsWith("image/");
                        const downstream = new Set((getCanvasConnectionIndex(connectionsRef.current).outgoing.get(id) || []).map((edge) => edge.toNodeId));
                        const y = [...nodesRef.current, ...staged.nodes].reduce((bottom, node) => downstream.has(node.id) || staged.nodes.includes(node) ? Math.max(bottom, node.position.y + node.height + 32) : bottom, source.position.y);
                        const node: CanvasNodeData = {
                            id: `plugin-import:${id}:${importId}:${index}`,
                            title: file.name,
                            type: image ? CanvasNodeType.Image : CanvasNodeType.Video,
                            ...fitNodeSize(media.width || 1280, media.height || 720, image ? undefined : VIDEO_NODE_MAX_WIDTH, image ? undefined : VIDEO_NODE_MAX_HEIGHT),
                            metadata: image ? imageMetadata(media as Awaited<ReturnType<typeof uploadImage>>) : videoMetadata(media as UploadedFile),
                            position: { x: source.position.x + source.width + 32, y },
                        };
                        staged.nodes.push(node);
                        staged.connections.push({ id: `plugin-import-edge:${id}:${importId}:${index}`, fromNodeId: id, toNodeId: node.id });
                    }
                    check();
                    const existingNodes = new Set(nodesRef.current.map((node) => node.id));
                    const existingEdges = new Set(connectionsRef.current.map((edge) => edge.id));
                    staged.attempted = true;
                    const result = await commit(appendPlacedNodes(nodesRef.current, staged.nodes.filter((node) => !existingNodes.has(node.id))), [...connectionsRef.current, ...staged.connections.filter((edge) => !existingEdges.has(edge.id))]);
                    staged.commit = { ...result, nodeIds: staged.nodes.map((node) => node.id) };
                    return staged.commit;
                })();
                try { return await staged.pending; }
                finally { staged.pending = undefined; }
            },
        };
    }, [isPluginProjectActive, pluginWorkspaceId, projectId, updateProject]);
    const createNode = useCallback(
        (type: CanvasNodeTypeId, position?: Position) => {
            const targetPosition = position || getCanvasCenter();
            const configMetadata =
                type === CanvasNodeType.Config
                    ? {
                          model: effectiveConfig.imageModel || effectiveConfig.model,
                          size: effectiveConfig.size,
                          count: getGenerationCount(effectiveConfig.canvasImageCount || effectiveConfig.count),
                      }
                    : undefined;
            const newNode = createCanvasNode(type, targetPosition, configMetadata);

            setNodes((prev) => appendPlacedNodes(prev, [newNode]));
            setSelectedNodeIds(new Set([newNode.id]));
            setSelectedConnectionId(null);
            const definition = getNodeDefinition(type);
            // Display-only plugin nodes with hidePanel do not open a panel; custom Panels require autoOpenPanel on creation.
            // Plugin nodes declaring useBuiltinPanel open the built-in generation panel on creation, like image nodes.
            // Built-in image, video, and config nodes retain their existing open-on-create behavior.
            const wantsPanel = definition?.hidePanel
                ? false
                : definition?.Panel
                  ? Boolean(definition.autoOpenPanel)
                  : definition?.useBuiltinPanel
                    ? true
                    : isBuiltinType(type) && type !== CanvasNodeType.Text && type !== CanvasNodeType.Audio && type !== CanvasNodeType.Group;
            if (wantsPanel) setDialogNodeId(newNode.id);
        },
        [effectiveConfig.canvasImageCount, effectiveConfig.count, effectiveConfig.imageModel, effectiveConfig.model, effectiveConfig.size, getCanvasCenter],
    );

    const deleteNodes = useCallback(
        (ids: Set<string>) => {
            if (!ids.size) return;
            const allIds = new Set(ids);
            setNodes((prev) => {
                const next = prev.filter((node) => !allIds.has(node.id));
                return next.map((node) => {
                    const groupId = node.metadata?.groupId;
                    if (groupId && allIds.has(groupId)) return { ...node, metadata: { ...node.metadata, groupId: undefined } };
                    return node;
                });
            });
            setConnections((prev) => prev.filter((conn) => !allIds.has(conn.fromNodeId) && !allIds.has(conn.toNodeId)));
            setSelectedNodeIds(new Set());
            setSelectedConnectionId(null);
            setHoveredNodeId((current) => (current && allIds.has(current) ? null : current));
            setToolbarNodeId((current) => (current && allIds.has(current) ? null : current));
            setDialogNodeId((current) => (current && allIds.has(current) ? null : current));
            setInfoNodeId((current) => (current && allIds.has(current) ? null : current));
            setCropNodeId((current) => (current && allIds.has(current) ? null : current));
            setMaskEditNodeId((current) => (current && allIds.has(current) ? null : current));
            setAngleNodeId((current) => (current && allIds.has(current) ? null : current));
            setPreviewNodeId((current) => (current && allIds.has(current) ? null : current));
            setRunningNodeId((current) => (current && allIds.has(current) ? null : current));
            setReferencePickerNodeId((current) => (current && allIds.has(current) ? null : current));
            setExpandedBatchNodeIds((current) => new Set([...current].filter((nodeId) => !allIds.has(nodeId))));
            setContextMenu((current) => (current?.type === "node" && allIds.has(current.nodeId) ? null : current));
            cleanupCanvasFiles({ projectId, nodes: nodesRef.current.filter((node) => !allIds.has(node.id)), chatSessions });
        },
        [chatSessions, cleanupCanvasFiles, projectId],
    );

    const groupSelection = useCallback(() => {
        const selectedIds = selectedNodeIdsRef.current;
        const members = collectGroupMemberNodes(selectedIds, nodesRef.current);
        if (members.length < 2) return;
        const rect = getGroupWrapRect(members);
        const created = createCanvasNode(CanvasNodeType.Group, { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 });
        const result = applyGroupSelection(selectedIds, nodesRef.current, connectionsRef.current, { ...created, position: { x: rect.x, y: rect.y }, width: rect.width, height: rect.height });
        if (!result) return;
        setNodes(result.nodes);
        setConnections(result.connections);
        setSelectedNodeIds(new Set(result.selectedIds));
        setSelectedConnectionId(null);
        setToolbarNodeId(result.selectedIds[0] || null);
        setDialogNodeId(null);
        setContextMenu(null);
    }, []);

    const ungroupSelection = useCallback((ids?: Set<string>) => {
        const result = applyUngroupSelection(ids || selectedNodeIdsRef.current, nodesRef.current, connectionsRef.current);
        if (!result) return;
        setNodes(result.nodes);
        setConnections(result.connections);
        setSelectedNodeIds(new Set(result.selectedIds));
        setSelectedConnectionId(null);
        setToolbarNodeId(result.selectedIds.length === 1 ? result.selectedIds[0] : null);
        setDialogNodeId(null);
        setContextMenu(null);
    }, []);

    const deleteConnection = useCallback((connectionId: string) => {
        setConnections((prev) => prev.filter((conn) => conn.id !== connectionId));
        setSelectedConnectionId((current) => (current === connectionId ? null : current));
        setContextMenu((current) => (current?.type === "connection" && current.connectionId === connectionId ? null : current));
    }, []);

    const disconnectNodeReference = useCallback((fromNodeId: string, toNodeId: string) => {
        setConnections((prev) => prev.filter((connection) => connection.fromNodeId !== fromNodeId || connection.toNodeId !== toNodeId));
    }, []);

    const startNodeReferenceSelection = useCallback((nodeId: string) => {
        setReferencePickerNodeId(nodeId);
        setSelectedNodeIds(new Set([nodeId]));
        setSelectedConnectionId(null);
        setDialogNodeId(null);
    }, []);

    const exitNodeReferenceSelection = useCallback(() => {
        if (!referencePickerNodeId) return;
        setSelectedNodeIds(new Set([referencePickerNodeId]));
        setDialogNodeId(referencePickerNodeId);
        setReferencePickerNodeId(null);
    }, [referencePickerNodeId]);

    const selectNodeReference = useCallback((fromNodeId: string) => {
        if (!referencePickerNodeId || referenceConnectedNodeIds.has(fromNodeId)) return;
        const source = nodesRef.current.find((node) => node.id === fromNodeId);
        if (!source || !isCanvasReferenceNode(source, nodesRef.current)) return;
        setConnections((prev) => [...prev, { id: nanoid(), fromNodeId, toNodeId: referencePickerNodeId }]);
    }, [referenceConnectedNodeIds, referencePickerNodeId]);

    useEffect(() => {
        if (!referencePickerNodeId) return;
        const exit = (event: KeyboardEvent) => {
            if (event.key !== "Escape") return;
            event.preventDefault();
            event.stopImmediatePropagation();
            exitNodeReferenceSelection();
        };
        window.addEventListener("keydown", exit, true);
        return () => window.removeEventListener("keydown", exit, true);
    }, [exitNodeReferenceSelection, referencePickerNodeId]);

    const deselectCanvas = useCallback(() => {
        cancelPendingConnectionCreate();
        setSelectedNodeIds(new Set());
        setSelectedConnectionId(null);
        setContextMenu(null);
        setSelectionBox(null);
        setHoveredNodeId(null);
        setToolbarNodeId(null);
        setDialogNodeId(null);
    }, [cancelPendingConnectionCreate]);

    const clearCanvas = useCallback(() => {
        setNodes([]);
        setConnections([]);
        setInfoNodeId(null);
        setCropNodeId(null);
        setMaskEditNodeId(null);
        setAngleNodeId(null);
        setPreviewNodeId(null);
        setRunningNodeId(null);
        deselectCanvas();
        setClearConfirmOpen(false);
        cleanupCanvasFiles({ projectId, nodes: [], chatSessions: [] });
    }, [cleanupCanvasFiles, deselectCanvas, projectId]);

    const duplicateNode = useCallback((nodeId: string) => {
        const source = nodesRef.current.find((node) => node.id === nodeId);
        if (!source) return;

        const id = `${source.type}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
        const next: CanvasNodeData = {
            ...source,
            id,
            title: `${source.title} Copy`,
            position: { x: source.position.x + 36, y: source.position.y + 36 },
        };
        const referenceConnections = connectionsRef.current.filter((connection) => connection.toNodeId === nodeId).map((connection) => ({ ...connection, id: nanoid(), toNodeId: id }));

        setNodes((prev) => appendPlacedNodes(prev, [next]));
        setConnections((prev) => [...prev, ...referenceConnections]);
        setSelectedNodeIds(new Set([id]));
        setSelectedConnectionId(null);
        if (next.type !== CanvasNodeType.Group) setDialogNodeId(id);
    }, []);

    const copySelectedNodes = useCallback(() => {
        const selectedIds = selectedNodeIdsRef.current;
        if (!selectedIds.size) return;

        const copiedNodes = nodesRef.current
            .filter((node) => selectedIds.has(node.id))
            .map((node) => ({
                ...node,
                position: { ...node.position },
                metadata: node.metadata ? { ...node.metadata, generationTask: undefined } : undefined,
            }));

        if (!copiedNodes.length) return;

        clipboardRef.current = {
            nodes: copiedNodes,
            connections: connectionsRef.current.filter((connection) => selectedIds.has(connection.toNodeId)).map((connection) => ({ ...connection })),
        };
    }, []);

    const pasteCopiedNodes = useCallback(() => {
        const clipboard = clipboardRef.current;
        if (!clipboard?.nodes.length) return false;

        const center = getCanvasCenter();
        const bounds = clipboard.nodes.reduce(
            (acc, node) => ({
                left: Math.min(acc.left, node.position.x),
                top: Math.min(acc.top, node.position.y),
                right: Math.max(acc.right, node.position.x + node.width),
                bottom: Math.max(acc.bottom, node.position.y + node.height),
            }),
            { left: Infinity, top: Infinity, right: -Infinity, bottom: -Infinity },
        );
        const dx = center.x - (bounds.left + bounds.right) / 2;
        const dy = center.y - (bounds.top + bounds.bottom) / 2;
        const idMap = new Map<string, string>();
        const nextNodes = clipboard.nodes.map((node, index) => {
            const id = `${node.type}-${Date.now()}-${index}-${Math.random().toString(36).slice(2, 7)}`;
            idMap.set(node.id, id);
            return {
                ...node,
                id,
                title: node.title.endsWith(" Copy") ? node.title : `${node.title} Copy`,
                position: {
                    x: node.position.x + dx,
                    y: node.position.y + dy,
                },
                metadata: node.metadata ? { ...node.metadata, generationTask: undefined } : undefined,
            };
        });

        const pastedNodes = nextNodes.map((node) => {
            const groupId = node.metadata?.groupId;
            if (!groupId) return node;
            return { ...node, metadata: { ...node.metadata, groupId: idMap.get(groupId) } };
        });

        const nextConnections = clipboard.connections.flatMap((connection, index) => {
            const toNodeId = idMap.get(connection.toNodeId);
            if (!toNodeId) return [];
            return [
                {
                    ...connection,
                    id: `conn-${Date.now()}-${index}-${Math.random().toString(36).slice(2, 7)}`,
                    fromNodeId: idMap.get(connection.fromNodeId) ?? connection.fromNodeId,
                    toNodeId,
                },
            ];
        });

        setNodes((prev) => appendPlacedNodes(prev, pastedNodes));
        setConnections((prev) => [...prev, ...nextConnections]);
        setSelectedNodeIds(new Set(pastedNodes.map((node) => node.id)));
        setSelectedConnectionId(null);
        setContextMenu(null);
        setDialogNodeId(pastedNodes[0]?.type === CanvasNodeType.Group ? null : pastedNodes[0]?.id || null);
        return true;
    }, [getCanvasCenter]);

    const resetViewport = useCallback(() => {
        setViewport({ x: size.width / 2, y: size.height / 2, k: 1 });
        setContextMenu(null);
    }, [size.height, size.width]);

    const focusNode = useCallback(
        (nodeId: string) => {
            const node = nodesRef.current.find((item) => item.id === nodeId);
            if (!node) return;
            setHoverPreviewTarget(null);
            const target = focusViewportForNode(node, sizeRef.current, measureFocusFrame(containerRef.current, nodeId));
            setSelectedNodeIds(new Set([nodeId]));
            setSelectedConnectionId(null);
            setContextMenu(null);

            if (focusAnimRef.current) cancelAnimationFrame(focusAnimRef.current);
            const start = { ...viewportRef.current };
            const duration = 450;
            const easeOutCubic = (t: number) => 1 - Math.pow(1 - t, 3);
            let startTime: number | null = null;
            const step = (now: number) => {
                if (startTime === null) startTime = now;
                const progress = Math.min((now - startTime) / duration, 1);
                const t = easeOutCubic(progress);
                setViewport({ x: start.x + (target.x - start.x) * t, y: start.y + (target.y - start.y) * t, k: start.k + (target.k - start.k) * t });
                focusAnimRef.current = progress < 1 ? requestAnimationFrame(step) : null;
            };
            focusAnimRef.current = requestAnimationFrame(step);
        },
        [],
    );

    const focusNodeRef = useRef(focusNode);
    useEffect(() => {
        focusNodeRef.current = focusNode;
    }, [focusNode]);

    const focusSelectedNode = useCallback(() => {
        const nodeId = selectedNodeIdsRef.current.values().next().value;
        if (nodeId) focusNode(nodeId);
    }, [focusNode]);

    useEffect(() => () => void (focusAnimRef.current && cancelAnimationFrame(focusAnimRef.current)), []);

    const setZoomScale = useCallback(
        (scale: number) => {
            const nextScale = Math.min(Math.max(scale, 0.05), 5);
            setViewport((prev) => ({
                x: size.width / 2 - ((size.width / 2 - prev.x) / prev.k) * nextScale,
                y: size.height / 2 - ((size.height / 2 - prev.y) / prev.k) * nextScale,
                k: nextScale,
            }));
            setContextMenu(null);
        },
        [size.height, size.width],
    );

    const applyHistory = useCallback((entry: CanvasHistoryEntry) => {
        if (historyCommitTimerRef.current) {
            clearTimeout(historyCommitTimerRef.current);
            historyCommitTimerRef.current = null;
        }
        applyingHistoryRef.current = true;
        setNodes(entry.nodes);
        setConnections(entry.connections);
        setChatSessions(entry.chatSessions);
        setActiveChatId(entry.activeChatId);
        setBackgroundMode(entry.backgroundMode);
        setShowImageInfo(entry.showImageInfo);
        setSelectedNodeIds(new Set());
        setSelectedConnectionId(null);
        setContextMenu(null);
        setTimeout(() => {
            lastHistoryRef.current = entry;
            applyingHistoryRef.current = false;
            setHistoryState({ canUndo: historyRef.current.past.length > 0, canRedo: historyRef.current.future.length > 0 });
        });
    }, []);

    const undoCanvas = useCallback(() => {
        const previous = historyRef.current.past.pop();
        const current = lastHistoryRef.current;
        if (!previous || !current) return;
        historyRef.current.future.push(current);
        applyHistory(previous);
    }, [applyHistory]);

    const redoCanvas = useCallback(() => {
        const next = historyRef.current.future.pop();
        const current = lastHistoryRef.current;
        if (!next || !current) return;
        historyRef.current.past.push(current);
        applyHistory(next);
    }, [applyHistory]);

    const arrangeCanvas = useCallback((selectionOnly = false) => {
        if (getActiveWorkspace()?.role === "viewer" || historyPausedRef.current) return;
        const before = createHistoryEntryRef.current();
        const selection = selectionOnly ? [...selectedNodeIdsRef.current] : undefined;
        if (selectionOnly && !selection?.length) return;
        const next = autoLayoutCanvas(before.nodes, before.connections, selection);
        if (next.every((node, index) => {
            const old = before.nodes[index];
            return node.position.x === old.position.x && node.position.y === old.position.y && node.width === old.width && node.height === old.height;
        })) {
            message.info(t("canvas.layout.unchanged"));
            return;
        }
        if (historyCommitTimerRef.current) { clearTimeout(historyCommitTimerRef.current); historyCommitTimerRef.current = null; }
        const last = lastHistoryRef.current;
        if (last && (last.nodes !== before.nodes || last.connections !== before.connections || last.chatSessions !== before.chatSessions || last.activeChatId !== before.activeChatId || last.backgroundMode !== before.backgroundMode || last.showImageInfo !== before.showImageInfo)) historyRef.current.past.push(last);
        historyRef.current.past = [...historyRef.current.past.slice(-49), before];
        historyRef.current.future = [];
        lastHistoryRef.current = { ...before, nodes: next };
        nodesRef.current = next;
        setNodes(next);
        setHistoryState({ canUndo: true, canRedo: false });
        setContextMenu(null);
        setDialogNodeId(null);
        setHoverPreviewTarget(null);
        if (focusAnimRef.current) { cancelAnimationFrame(focusAnimRef.current); focusAnimRef.current = null; }
        const arranged = next.filter((node, index) => !selection || selection.includes(node.id) || node !== before.nodes[index]);
        const bounds = nodeBounds(arranged);
        const { width, height } = sizeRef.current;
        const top = width < 768 ? 128 : 72;
        const availableHeight = Math.max(1, height - top - (width < 768 ? 180 : 88));
        const k = Math.max(0.05, Math.min(1, Math.max(1, width - 64) / (bounds.right - bounds.left), availableHeight / (bounds.bottom - bounds.top)));
        setViewport({ x: width / 2 - (bounds.left + bounds.right) / 2 * k, y: top + availableHeight / 2 - (bounds.top + bounds.bottom) / 2 * k, k });
        message.success(t("canvas.layout.done"));
    }, [message, t]);

    const createAndOpenProject = useCallback(() => {
        setCreateTemplateId(undefined);
        setCreateProjectOpen(true);
    }, []);

    const saveTemplateSnapshot = useCallback((selection?: string[], replacing = false) => setTemplateSource(structuredClone({
        title: currentProject?.title || t("canvas.projectPage.untitledCanvas"), description: currentProject?.description,
        nodes: nodesRef.current, connections: connectionsRef.current, backgroundMode, showImageInfo, viewport: viewportRef.current,
        selection, replacing,
    })), [currentProject?.title, currentProject?.description, t, backgroundMode, showImageInfo]);

    const insertPreparedTemplate = useCallback(async (content: CanvasTemplateContent, center?: Position) => {
        const workspaceId = getActiveWorkspace()?.id;
        requireTemplateWorkspace(workspaceId);
        const assertTarget = () => {
            requireTemplateWorkspace(workspaceId);
            if (!templateActiveRef.current || templateLoadedProjectRef.current !== projectId || window.location.pathname !== `/canvas/${projectId}` || !useCanvasStore.getState().projects.some((project) => project.id === projectId)) throw new Error("目标画布尚未就绪、已关闭或删除，请重新读取后操作");
        };
        assertTarget();
        const restored = await hydrateCanvasImages(content.nodes);
        assertTarget();
        const view = viewportRef.current;
        const inserted = positionTemplateContent({ ...content, nodes: restored }, center || { x: (size.width / 2 - view.x) / view.k, y: (size.height / 2 - view.y) / view.k });
        if (!inserted.nodes.length) throw new Error("模板没有可插入的节点");
        if (historyCommitTimerRef.current) { clearTimeout(historyCommitTimerRef.current); historyCommitTimerRef.current = null; }
        const before = createHistoryEntryRef.current();
        const last = lastHistoryRef.current;
        // Flush pending edits separately; the entire inserted graph is exactly one history entry.
        if (last && (last.nodes !== before.nodes || last.connections !== before.connections || last.chatSessions !== before.chatSessions || last.activeChatId !== before.activeChatId || last.backgroundMode !== before.backgroundMode || last.showImageInfo !== before.showImageInfo)) historyRef.current.past.push(last);
        historyRef.current.past = [...historyRef.current.past.slice(-49), before];
        historyRef.current.future = [];
        const nextNodes = appendPlacedNodes(nodesRef.current, inserted.nodes);
        const nextConnections = [...connectionsRef.current, ...inserted.connections];
        lastHistoryRef.current = { ...before, nodes: nextNodes, connections: nextConnections };
        nodesRef.current = nextNodes;
        connectionsRef.current = nextConnections;
        setNodes(nextNodes); setConnections(nextConnections);
        setSelectedNodeIds(new Set(inserted.nodes.map((node) => node.id)));
        setSelectedConnectionId(null);
        setHistoryState({ canUndo: true, canRedo: false });
        updateProject(projectId, { nodes: nextNodes, connections: nextConnections });
        const commit = await flushCanvasSave(workspaceId);
        return { ...commit, insertedNodeIds: inserted.nodes.map((node) => node.id) };
    }, [projectId, size.height, size.width, updateProject]);

    templateCanvasRef.current = projectLoaded && templateLoadedProjectRef.current === projectId ? {
        projectId,
        getContent: () => structuredClone({ nodes: nodesRef.current, connections: connectionsRef.current, backgroundMode, showImageInfo, viewport: viewportRef.current }),
        insert: insertPreparedTemplate,
    } : null;
    const insertTemplate = useCallback(async (source: CanvasTemplateContent) => {
        const workspaceId = getActiveWorkspace()?.id;
        requireTemplateWorkspace(workspaceId);
        await insertPreparedTemplate(await copyCanvasTemplateContent(source, workspaceId));
    }, [insertPreparedTemplate]);

    const deleteCurrentProject = useCallback(() => {
        deleteProjects([projectId]);
        cleanupAssetImages();
        navigate("/canvas");
    }, [cleanupAssetImages, deleteProjects, navigate, projectId]);

    const exportCurrentProject = useCallback(async () => {
        const project = useCanvasStore.getState().projects.find((item) => item.id === projectId);
        if (!project) return message.error(t("canvas.projectPage.notFound"));
        const hide = message.loading(t("canvas.projectPage.exporting"), 0);
        try {
            await exportCanvasProjects([project], project.title || t("canvas.title"));
            message.success(t("canvas.projectPage.exported"));
        } catch (error) {
            console.error(error);
            message.error(t("canvas.sidePanel.exportFailed"));
        } finally {
            hide();
        }
    }, [message, projectId, t]);

    const handleCanvasMouseDown = useCallback(
        (event: ReactPointerEvent<HTMLDivElement>) => {
            setContextMenu(null);
            setNodeCreatePosition(null);
            setHoveredNodeId(null);
            setToolbarNodeId(null);
            setDialogNodeId(null);
            if (pendingConnectionCreateRef.current) cancelPendingConnectionCreate();
            if (event.button !== 0) return;

            const world = screenToCanvas(event.clientX, event.clientY);
            const nextSelectionBox = {
                startWorldX: world.x,
                startWorldY: world.y,
                currentWorldX: world.x,
                currentWorldY: world.y,
                additive: event.shiftKey,
                initialSelectedNodeIds: event.shiftKey ? Array.from(selectedNodeIdsRef.current) : [],
            };
            selectionBoxRef.current = nextSelectionBox;
            setSelectionBox(nextSelectionBox);
            if (!event.shiftKey) {
                setSelectedNodeIds(new Set());
            }

            setSelectedConnectionId(null);
        },
        [cancelPendingConnectionCreate, screenToCanvas],
    );

    // Selection-only logic shared by the bubbling drag entry point and outer capture handler.
    // Returns the single target ID after the click, or null for multi-selection or deselection, to sync the toolbar.
    const selectNodeByEvent = useCallback((event: Pick<ReactMouseEvent, "shiftKey" | "metaKey" | "ctrlKey">, nodeId: string) => {
        const current = selectedNodeIdsRef.current;
        const toggle = event.shiftKey || event.metaKey || event.ctrlKey;
        const nextSelected = toggle ? new Set(current) : current.has(nodeId) ? current : new Set([nodeId]);
        if (toggle) {
            if (nextSelected.has(nodeId)) nextSelected.delete(nodeId);
            else nextSelected.add(nodeId);
        }
        setSelectedNodeIds(nextSelected);
        const soloId = nextSelected.size === 1 && nextSelected.has(nodeId) ? nodeId : null;
        setToolbarNodeId(soloId);
        return { nextSelected, soloId };
    }, []);

    // Capture-phase selection lets any inner element, including textarea or iframe, select the node and show its toolbar.
    // It only selects; body onMouseDown still starts dragging, so text selection inside editors does not drag the node.
    // Cache the capture result for the following bubbling drag handler to avoid applying shift-selection twice.
    const pendingSelectionRef = useRef<Set<string> | null>(null);
    const handleNodeSelectCapture = useCallback(
        (event: ReactMouseEvent, nodeId: string) => {
            if (event.button !== 0) return;
            setContextMenu(null);
            setHoveredNodeId(null);
            setSelectedConnectionId(null);
            const { nextSelected } = selectNodeByEvent(event, nodeId);
            pendingSelectionRef.current = nextSelected;
        },
        [selectNodeByEvent],
    );

    const handleNodeMouseDown = useCallback((event: ReactMouseEvent | ReactPointerEvent, nodeId: string) => {
        event.stopPropagation();
        if (event.button !== 0 || dragRef.current.isDraggingNode) return;
        // Capture already selected the node; this only starts dragging, with a fallback selection if capture did not run.
        const currentNodes = nodesRef.current;
        const nextSelected = pendingSelectionRef.current ?? selectNodeByEvent(event, nodeId).nextSelected;
        pendingSelectionRef.current = null;
        const dragIds = new Set(nextSelected);
        const { byId, byGroup } = getCanvasNodeIndex(currentNodes);
        nextSelected.forEach((id) => {
            if (byId.get(id)?.type === CanvasNodeType.Group) byGroup.get(id)?.forEach((child) => dragIds.add(child.id));
        });
        const initialSelectedNodes = new Map<string, Position>();
        dragIds.forEach((id) => {
            const node = byId.get(id);
            if (node) initialSelectedNodes.set(id, { x: node.position.x, y: node.position.y });
        });
        dragRef.current = {
            isDraggingNode: true,
            hasMoved: false,
            pointerId: "pointerId" in event ? event.pointerId : undefined,
            startX: event.clientX,
            startY: event.clientY,
            initialSelectedNodes,
            movedIds: new Set(initialSelectedNodes.keys()),
        };
        historyPausedRef.current = true;
        nodeDraggingRef.current = true;
        setIsNodeDragging(true);
    }, [selectNodeByEvent]);

    const nodeDragTask = useMemo(() => createFrameTask<Position>(({ x, y }) => {
        if (!dragRef.current.isDraggingNode) return;
        const dx = (x - dragRef.current.startX) / viewportRef.current.k;
        const dy = (y - dragRef.current.startY) / viewportRef.current.k;
        const initialPositions = dragRef.current.initialSelectedNodes;
        const move = (items: CanvasNodeData[]) => items.map((node) => {
            const initial = initialPositions.get(node.id);
            if (!initial || (node.position.x === initial.x + dx && node.position.y === initial.y + dy)) return node;
            return { ...node, position: { x: initial.x + dx, y: initial.y + dy } };
        });
        const current = nodesRef.current;
        const next = move(current);
        setDropTargetGroupId(findGroupDropTarget(dragRef.current.movedIds, next)?.id || null);
        // Reuse the hit-test result unless another edit was queued since the last committed frame.
        setNodes((prev) => prev === current ? next : move(prev));
    }), []);

    const finishNodeDrag = useCallback((clientX?: number, clientY?: number) => {
        if (clientX == null) nodeDragTask.flush();
        else nodeDragTask.cancel();
        if (!dragRef.current.isDraggingNode) return;

        const wasClick = !dragRef.current.hasMoved && dragRef.current.initialSelectedNodes.size === 1;
        const clickedNodeId = dragRef.current.initialSelectedNodes.keys().next().value;
        const currentViewport = viewportRef.current;
        const dx = clientX == null ? 0 : (clientX - dragRef.current.startX) / currentViewport.k;
        const dy = clientY == null ? 0 : (clientY - dragRef.current.startY) / currentViewport.k;
        const initialPositions = dragRef.current.initialSelectedNodes;
        const movedIds = dragRef.current.movedIds;

        historyPausedRef.current = false;
        nodeDraggingRef.current = false;
        setIsNodeDragging(false);
        setDropTargetGroupId(null);
        if (dragRef.current.hasMoved && clientX != null && clientY != null) {
            setNodes((prev) => {
                const moved = prev.map((node) => {
                    const initial = initialPositions.get(node.id);
                    return initial ? { ...node, position: { x: initial.x + dx, y: initial.y + dy } } : node;
                });
                const targetGroup = findGroupDropTarget(movedIds, moved);
                if (targetGroup) return snapNodesIntoGroup(movedIds, moved, targetGroup);
                return moved.map((node) => {
                    if (!movedIds.has(node.id) || node.type === CanvasNodeType.Group) return node;
                    const groupId = findContainingGroupId(node, moved);
                    if (node.metadata?.groupId === groupId) return node;
                    return { ...node, metadata: { ...node.metadata, groupId } };
                });
            });
        }

        dragRef.current.isDraggingNode = false;
        dragRef.current.hasMoved = false;
        dragRef.current.pointerId = undefined;
        dragRef.current.initialSelectedNodes = new Map();
        dragRef.current.movedIds = new Set();
        if (selectedNodeIdsRef.current.size > 1) {
            setDialogNodeId(null);
        } else if (wasClick && clickedNodeId) {
            const clickedNode = nodesRef.current.find((node) => node.id === clickedNodeId);
            const clickedDefinition = clickedNode ? getNodeDefinition(clickedNode.type) : undefined;
            if (clickedDefinition?.hidePanel) {
                // Clicking a display-only plugin node selects it without opening a lower panel.
                setDialogNodeId((current) => (current === clickedNodeId ? current : null));
            } else if (clickedNode?.type !== CanvasNodeType.Group) {
                setDialogNodeId(clickedNodeId);
                if (useConfigStore.getState().config.autoFocusOnSelect) {
                    // Wait for the generation panel to render so centering accounts for it.
                    requestAnimationFrame(() => focusNodeRef.current(clickedNodeId));
                }
            }
        }
    }, [nodeDragTask]);

    const connectionMoveTask = useMemo(() => createFrameTask<Position>(({ x, y }) => {
        const current = connectingParamsRef.current;
        if (!current || pendingConnectionCreateRef.current) return;
        const world = screenToCanvas(x, y);
        const dropTarget = getConnectionDropTarget(world, current);
        connectionTargetNodeIdRef.current = dropTarget.nodeId;
        setConnectionTargetNodeId(dropTarget.nodeId);
        setMouseWorld(world);
    }), [getConnectionDropTarget, screenToCanvas]);

    const moveDraggedNode = useCallback((event: MouseEvent) => {
        const drag = dragRef.current;
        if (Math.abs(event.clientX - drag.startX) > 3 || Math.abs(event.clientY - drag.startY) > 3) drag.hasMoved = true;
        if (drag.hasMoved) nodeDragTask.schedule({ x: event.clientX, y: event.clientY });
    }, [nodeDragTask]);

    const handleGlobalMouseMove = useCallback(
        (event: MouseEvent) => {
            if (dragRef.current.isDraggingNode) {
                if (dragRef.current.pointerId == null) moveDraggedNode(event);
                return;
            }

            if (connectingParamsRef.current && !pendingConnectionCreateRef.current) {
                connectionMoveTask.schedule({ x: event.clientX, y: event.clientY });
            }
        },
        [connectionMoveTask, moveDraggedNode],
    );

    const selectionMoveTask = useMemo(() => createFrameTask<Position>(
        ({ x, y }) => {
            const currentSelection = selectionBoxRef.current;
            if (!currentSelection) return;
            const world = screenToCanvas(x, y);
            const rectX = Math.min(currentSelection.startWorldX, world.x);
            const rectY = Math.min(currentSelection.startWorldY, world.y);
            const rectW = Math.abs(world.x - currentSelection.startWorldX);
            const rectH = Math.abs(world.y - currentSelection.startWorldY);
            const nextSelected = new Set<string>(currentSelection.additive ? currentSelection.initialSelectedNodeIds : []);

            nodesRef.current
                .forEach((node) => {
                    const intersects = rectX < node.position.x + node.width && rectX + rectW > node.position.x && rectY < node.position.y + node.height && rectY + rectH > node.position.y;

                    if (intersects) nextSelected.add(node.id);
                });

            const nextSelectionBox = { ...currentSelection, currentWorldX: world.x, currentWorldY: world.y };
            selectionBoxRef.current = nextSelectionBox;
            setSelectionBox(nextSelectionBox);
            setSelectedNodeIds((current) => current.size === nextSelected.size && [...current].every((id) => nextSelected.has(id)) ? current : nextSelected);
        },
    ), [screenToCanvas]);

    const handleGlobalPointerMove = useCallback((event: PointerEvent) => {
        if (dragRef.current.pointerId === event.pointerId) {
            moveDraggedNode(event);
            return;
        }
        if (!selectionBoxRef.current) return;
        if (event.buttons === 0) {
            selectionMoveTask.flush();
            selectionBoxRef.current = null;
            setSelectionBox(null);
        } else selectionMoveTask.schedule({ x: event.clientX, y: event.clientY });
    }, [moveDraggedNode, selectionMoveTask]);

    const handleGlobalMouseUp = useCallback(
        (event: MouseEvent) => {
            connectionMoveTask.cancel();
            if (dragRef.current.pointerId == null) finishNodeDrag(event.clientX, event.clientY);

            selectionBoxRef.current = null;
            setSelectionBox(null);

            if (pendingConnectionCreateRef.current) return;

            const currentConnection = connectingParamsRef.current;
            if (currentConnection) {
                const world = screenToCanvas(event.clientX, event.clientY);
                const dropTarget = getConnectionDropTarget(world, currentConnection);
                if (dropTarget.nodeId) {
                    connectNodes(currentConnection, dropTarget.nodeId);
                    setConnecting(null);
                } else if (dropTarget.isNearNode) {
                    setConnecting(null);
                } else {
                    setMouseWorld(world);
                    setPendingConnectionCreate({ connection: currentConnection, position: world });
                }
            }
        },
        [connectionMoveTask, connectNodes, finishNodeDrag, getConnectionDropTarget, screenToCanvas, setConnecting],
    );

    useEffect(() => {
        const handlePointerUp = (event: PointerEvent) => {
            if (selectionBoxRef.current) {
                selectionMoveTask.schedule({ x: event.clientX, y: event.clientY });
                selectionMoveTask.flush();
                selectionBoxRef.current = null;
                setSelectionBox(null);
            }
            const pointerId = dragRef.current.pointerId;
            if (pointerId === event.pointerId || (pointerId == null && event.pointerType === "mouse")) finishNodeDrag(event.clientX, event.clientY);
        };
        const cancelNodeDrag = () => {
            selectionMoveTask.flush();
            connectionMoveTask.cancel();
            selectionBoxRef.current = null;
            setSelectionBox(null);
            finishNodeDrag();
        };
        const handlePointerCancel = (event: PointerEvent) => {
            const pointerId = dragRef.current.pointerId;
            if (pointerId == null || pointerId === event.pointerId) cancelNodeDrag();
        };
        window.addEventListener("mousemove", handleGlobalMouseMove);
        window.addEventListener("mouseup", handleGlobalMouseUp);
        window.addEventListener("pointerup", handlePointerUp);
        window.addEventListener("pointercancel", handlePointerCancel);
        window.addEventListener("blur", cancelNodeDrag);
        window.addEventListener("pointermove", handleGlobalPointerMove);
        return () => {
            nodeDragTask.cancel();
            connectionMoveTask.cancel();
            selectionMoveTask.cancel();
            window.removeEventListener("mousemove", handleGlobalMouseMove);
            window.removeEventListener("mouseup", handleGlobalMouseUp);
            window.removeEventListener("pointerup", handlePointerUp);
            window.removeEventListener("pointercancel", handlePointerCancel);
            window.removeEventListener("blur", cancelNodeDrag);
            window.removeEventListener("pointermove", handleGlobalPointerMove);
        };
    }, [connectionMoveTask, finishNodeDrag, handleGlobalMouseMove, handleGlobalMouseUp, handleGlobalPointerMove, nodeDragTask, selectionMoveTask]);

    const createImageFileNode = useCallback(async (file: File, position: Position) => {
        const image = await uploadImage(file);
        const size = fitNodeSize(image.width, image.height);
        const id = `image-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
        const newNode: CanvasNodeData = {
            id,
            type: CanvasNodeType.Image,
            title: file.name,
            position: { x: position.x - size.width / 2, y: position.y - size.height / 2 },
            width: size.width,
            height: size.height,
            metadata: imageMetadata(image),
        };

        setNodes((prev) => appendPlacedNodes(prev, [newNode]));
        setSelectedNodeIds(new Set([id]));
        setSelectedConnectionId(null);
        setDialogNodeId(id);
    }, []);

    const createVideoFileNode = useCallback(async (file: File, position: Position) => {
        const video = await uploadMediaFile(file, "video");
        const size = fitNodeSize(video.width || 1280, video.height || 720, VIDEO_NODE_MAX_WIDTH, VIDEO_NODE_MAX_HEIGHT);
        const id = `video-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
        setNodes((prev) => appendPlacedNodes(prev, [
            {
                id,
                type: CanvasNodeType.Video,
                title: file.name,
                position: { x: position.x - size.width / 2, y: position.y - size.height / 2 },
                width: size.width,
                height: size.height,
                metadata: videoMetadata(video),
            },
        ]));
        setSelectedNodeIds(new Set([id]));
        setSelectedConnectionId(null);
        setDialogNodeId(id);
    }, []);

    const createAudioFileNode = useCallback(async (file: File, position: Position) => {
        const audio = await uploadMediaFile(file, "audio");
        const spec = NODE_DEFAULT_SIZE[CanvasNodeType.Audio];
        const id = `audio-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
        setNodes((prev) => appendPlacedNodes(prev, [
            {
                id,
                type: CanvasNodeType.Audio,
                title: file.name,
                position: { x: position.x - spec.width / 2, y: position.y - spec.height / 2 },
                width: spec.width,
                height: spec.height,
                metadata: audioMetadata(audio),
            },
        ]));
        setSelectedNodeIds(new Set([id]));
        setSelectedConnectionId(null);
    }, []);

    const reportMediaUploadError = useCallback((error: unknown) => {
        message.error(error instanceof Error ? error.message : t("common.mediaSaveFailed"));
    }, [message]);

    const createTextNodeFromClipboard = useCallback(
        (text: string) => {
            const trimmed = text.trim();
            if (!trimmed) return false;

            const node = {
                ...createCanvasNode(CanvasNodeType.Text, getCanvasCenter(), { content: trimmed, status: NODE_STATUS_SUCCESS }),
                title: trimmed.slice(0, 32) || t("canvas.projectPage.clipboardText"),
            };

            setNodes((prev) => appendPlacedNodes(prev, [node]));
            setSelectedNodeIds(new Set([node.id]));
            setSelectedConnectionId(null);
            setContextMenu(null);
            setDialogNodeId(node.id);
            return true;
        },
        [getCanvasCenter, t],
    );

    const pasteSystemClipboard = useCallback(async () => {
        if (!navigator.clipboard) return;

        const items = await navigator.clipboard.read();
        const imageItem = items.find((item) => item.types.some((type) => type.startsWith("image/")));
        if (imageItem) {
            const imageType = imageItem.types.find((type) => type.startsWith("image/"));
            if (!imageType) return;
            const blob = await imageItem.getType(imageType);
            const file = new File([blob], "clipboard-image.png", { type: imageType });
            void createImageFileNode(file, getCanvasCenter())
                .then(() => message.success(t("canvas.projectPage.clipboardImageAdded")))
                .catch(reportMediaUploadError);
            return;
        }

        const text = await navigator.clipboard.readText();
        if (createTextNodeFromClipboard(text)) message.success(t("canvas.projectPage.clipboardTextAdded"));
    }, [createImageFileNode, createTextNodeFromClipboard, getCanvasCenter, message, reportMediaUploadError, t]);

    useEffect(() => {
        const handleKeyDown = (event: KeyboardEvent) => {
            const target = event.target instanceof Element ? event.target : null;
            if (event.target instanceof HTMLInputElement || event.target instanceof HTMLTextAreaElement || event.target instanceof HTMLSelectElement || target?.closest("[contenteditable='true'],[data-canvas-no-zoom],[data-canvas-shortcuts-ignore]")) return;

            const key = event.key.toLowerCase();
            const isModifierShortcut = event.metaKey || event.ctrlKey;

            if (isModifierShortcut && key === "c" && window.getSelection()?.toString()) return;

            if (isModifierShortcut && !event.altKey && key === "z") {
                event.preventDefault();
                if (event.shiftKey) redoCanvas();
                else undoCanvas();
                return;
            }

            if (isModifierShortcut && !event.altKey && key === "y") {
                event.preventDefault();
                redoCanvas();
                return;
            }

            if (isModifierShortcut && !event.altKey && key === "a") {
                event.preventDefault();
                setSelectedNodeIds(new Set(nodesRef.current.map((node) => node.id)));
                setSelectedConnectionId(null);
                setContextMenu(null);
                setSelectionBox(null);
                return;
            }

            if (isModifierShortcut && !event.altKey && key === "g") {
                if (event.shiftKey) {
                    if (canUngroupSelectedNodes(selectedNodeIdsRef.current, nodesRef.current)) {
                        event.preventDefault();
                        ungroupSelection();
                    }
                    return;
                }
                if (canGroupSelectedNodes(selectedNodeIdsRef.current, nodesRef.current)) {
                    event.preventDefault();
                    groupSelection();
                }
                return;
            }

            if (isModifierShortcut && !event.altKey && key === "c") {
                event.preventDefault();
                copySelectedNodes();
                return;
            }

            if (isModifierShortcut && !event.altKey && key === "v") {
                event.preventDefault();
                if (!pasteCopiedNodes()) void pasteSystemClipboard();
                return;
            }

            if (event.key === "Delete" || event.key === "Backspace") {
                if (selectedNodeIdsRef.current.size) {
                    deleteNodes(new Set(selectedNodeIdsRef.current));
                } else if (selectedConnectionId) {
                    deleteConnection(selectedConnectionId);
                }
            }

            if (event.key === "Escape") {
                setSelectedNodeIds(new Set());
                setSelectedConnectionId(null);
                setContextMenu(null);
                setNodeCreatePosition(null);
                setSelectionBox(null);
                setConnecting(null);
                setHoveredNodeId(null);
                setToolbarNodeId(null);
                setDialogNodeId(null);
                setInfoNodeId(null);
                setCropNodeId(null);
                setMaskEditNodeId(null);
                setPendingConnectionCreate(null);
            }
        };

        window.addEventListener("keydown", handleKeyDown);
        return () => window.removeEventListener("keydown", handleKeyDown);
    }, [copySelectedNodes, deleteConnection, deleteNodes, groupSelection, pasteCopiedNodes, pasteSystemClipboard, redoCanvas, selectedConnectionId, setConnecting, undoCanvas, ungroupSelection]);

    const handleConnectStart = useCallback(
        (event: ReactMouseEvent, nodeId: string, handleType: "source" | "target") => {
            event.stopPropagation();
            setMouseWorld(screenToCanvas(event.clientX, event.clientY));
            setConnecting({ nodeId, handleType });
            connectionTargetNodeIdRef.current = null;
            setConnectionTargetNodeId(null);
            setSelectedConnectionId(null);
        },
        [screenToCanvas, setConnecting],
    );

    const handleNodeResize = useCallback((nodeId: string, width: number, height: number, position?: Position) => {
        setNodes((prev) => prev.map((node) => (node.id === nodeId ? { ...node, width, height, position: position || node.position } : node)));
    }, []);

    const handleNodeResizeStart = useCallback(() => {
        setIsNodeResizing(true);
    }, []);
    const handleNodeResizeEnd = useCallback(() => setIsNodeResizing(false), []);

    const toggleNodeFreeResize = useCallback((nodeId: string) => {
        setNodes((prev) =>
            prev.map((node) => {
                if (node.id !== nodeId) return node;
                const freeResize = !node.metadata?.freeResize;
                if (freeResize || node.type !== CanvasNodeType.Image) return { ...node, metadata: { ...node.metadata, freeResize } };
                const ratio = (node.metadata?.naturalWidth || node.width) / (node.metadata?.naturalHeight || node.height || 1);
                const height = node.width / ratio;
                return { ...node, height, position: { x: node.position.x, y: node.position.y + node.height / 2 - height / 2 }, metadata: { ...node.metadata, freeResize } };
            }),
        );
    }, []);

    const handleNodeContentChange = useCallback((nodeId: string, content: string) => {
        setNodes((prev) =>
            prev.map((node) =>
                node.id === nodeId
                    ? { ...node, metadata: { ...node.metadata, generationTask: undefined, content, texts: node.metadata?.texts?.map((text) => (text.id === node.metadata?.primaryTextId ? { ...text, content } : text)) } }
                    : node,
            ),
        );
    }, []);

    const handleNodeTitleChange = useCallback((nodeId: string, title: string) => {
        setNodes((prev) => prev.map((node) => (node.id === nodeId ? { ...node, title } : node)));
    }, []);

    const toggleBatchExpanded = useCallback((nodeId: string) => {
        setExpandedBatchNodeIds((current) => {
            const next = new Set(current);
            if (next.has(nodeId)) next.delete(nodeId);
            else next.add(nodeId);
            return next;
        });
    }, []);

    const setBatchPrimary = useCallback((nodeId: string, itemId: string) => {
        setNodes((prev) =>
            prev.map((node) => {
                if (node.id !== nodeId) return node;
                if (node.type === CanvasNodeType.Text) {
                    const text = node.metadata?.texts?.find((item) => item.id === itemId);
                    return text?.content ? { ...node, metadata: { ...node.metadata, content: text.content, primaryTextId: text.id } } : node;
                }
                const image = node.metadata?.images?.find((item) => item.id === itemId);
                if (!image?.content) return node;
                const edge = Math.max(node.width, node.height);
                const size = node.metadata?.freeResize ? { width: node.width, height: node.height } : fitNodeSize(image.naturalWidth, image.naturalHeight, edge, edge);
                return {
                    ...node,
                    position: { x: node.position.x + node.width / 2 - size.width / 2, y: node.position.y + node.height / 2 - size.height / 2 },
                    ...size,
                    metadata: {
                        ...node.metadata,
                        content: image.content,
                        storageKey: image.storageKey,
                        naturalWidth: image.naturalWidth,
                        naturalHeight: image.naturalHeight,
                        bytes: image.bytes,
                        mimeType: image.mimeType,
                        primaryImageId: image.id,
                    },
                };
            }),
        );
    }, []);

    const duplicateBatchImage = useCallback((node: CanvasNodeData, imageId: string) => {
        const image = node.metadata?.images?.find((item) => item.id === imageId);
        if (!image?.content) return;
        const id = nanoid();
        const edge = Math.max(node.width, node.height);
        const size = fitNodeSize(image.naturalWidth, image.naturalHeight, edge, edge);
        const copy: CanvasNodeData = {
            id,
            type: CanvasNodeType.Image,
            title: node.title,
            position: { x: node.position.x + node.width * 2 + 96, y: node.position.y + node.height / 2 - size.height / 2 },
            ...size,
            metadata: {
                content: image.content,
                storageKey: image.storageKey,
                naturalWidth: image.naturalWidth,
                naturalHeight: image.naturalHeight,
                bytes: image.bytes,
                mimeType: image.mimeType,
                status: NODE_STATUS_SUCCESS,
                prompt: node.metadata?.prompt,
                generationType: node.metadata?.generationType,
                model: node.metadata?.model,
                size: node.metadata?.size,
                quality: node.metadata?.quality,
                background: node.metadata?.background,
                references: node.metadata?.references,
            },
        };
        setNodes((prev) => appendPlacedNodes(prev, [copy]));
        setSelectedNodeIds(new Set([id]));
        setSelectedConnectionId(null);
        setDialogNodeId(id);
    }, []);

    const handleNodePromptChange = useCallback((nodeId: string, prompt: string) => {
        setNodes((prev) => prev.map((node) => (node.id === nodeId ? { ...node, metadata: { ...node.metadata, prompt } } : node)));
    }, []);

    const handleConfigNodeChange = useCallback((nodeId: string, patch: Partial<CanvasNodeData["metadata"]>) => {
        setNodes((prev) => prev.map((node) => (node.id === nodeId ? applyNodeConfigPatch(node, patch) : node)));
    }, []);

    const handleMaterialTextureChange = useCallback<MaterialNodeTextureChange>((id, patch, sourceAssetId, material) => {
        setNodes((previous) => previous.map((node) => node.id === id && node.metadata?.material ? {
            ...node, metadata: { ...node.metadata, ...patch, material: { ...(material || node.metadata.material), sourceAssetId } },
        } : node));
    }, []);

    const extractNodePalette = useCallback(async (node: CanvasNodeData) => {
        const metadata = node.metadata;
        if (!metadata || (!metadata.content && !metadata.storageKey)) return;
        try {
            const source = await imageToDataUrl({ storageKey: metadata.storageKey, dataUrl: metadata.storageKey ? undefined : metadata.content });
            const colors = await extractDominantColorsFromImage(source);
            if (!colors.length) { message.warning(t("cmf.noColors")); return; }
            const current = nodesRef.current.find((item) => item.id === node.id);
            if (!current || current.metadata?.content !== metadata.content || current.metadata?.storageKey !== metadata.storageKey) return;
            const books = [furnitureColorBook, ...useColorBookStore.getState().books];
            const matches = colors.map((color) => findNearestColor(color.hex, books));
            const swatches = colors.map(({ hex, ratio }, index) => {
                const match = matches[index];
                return { id: nanoid(), hex, ratio: ratio * 100, code: match?.entry.code, book: match?.book.name, name: match?.entry.name || hex, nameZh: match?.entry.nameZh };
            });
            const spec = getNodeSpec(CanvasNodeType.Palette);
            const palette = createCanvasNode(CanvasNodeType.Palette, { x: current.position.x + current.width + 96 + spec.width / 2, y: current.position.y + current.height / 2 }, { palette: { swatches } });
            setNodes((previous) => appendPlacedNodes(previous, [palette]));
            setSelectedNodeIds(new Set([palette.id]));
            setSelectedConnectionId(null);
            setDialogNodeId(palette.id);
            message.success(t("cmf.extracted", { count: swatches.length }));
            const nearest = matches.flatMap((match, index) => match ? [`C${index + 1} · ${match.entry.code} (ΔE ${match.deltaE.toFixed(2)})`] : []);
            if (nearest.length) message.info(t("cmf.nearestColors", { matches: nearest.join(" · ") }));
        } catch { message.error(t("cmf.extractFailed")); }
    }, [message, t]);

    const downloadNodeImage = useCallback((node: CanvasNodeData) => {
        if ((node.type !== CanvasNodeType.Image && node.type !== CanvasNodeType.Video && node.type !== CanvasNodeType.Audio) || !node.metadata?.content) return;
        const kind = node.type === CanvasNodeType.Video ? "video" : node.type === CanvasNodeType.Audio ? "audio" : "image";
        void downloadMedia({ url: node.metadata.content, storageKey: node.metadata.storageKey, kind }, `canvas-${node.type}-${node.id}.${kind === "video" ? "mp4" : kind === "audio" ? audioExtension(node.metadata.mimeType) : "png"}`);
    }, [downloadMedia]);

    const downloadBatchImage = useCallback((node: CanvasNodeData, imageId: string) => {
        const image = node.metadata?.images?.find((item) => item.id === imageId);
        if (!image?.content) return;
        void downloadMedia({ url: image.content, storageKey: image.storageKey, kind: "image" }, `canvas-image-${node.id}-${image.id}.png`);
    }, [downloadMedia]);

    const captureVideoNodeFrame = useCallback(
        async (nodeId: string, position: VideoFramePosition) => {
            setContextMenu(null);
            const node = nodesRef.current.find((item) => item.id === nodeId);
            const video = Array.from(containerRef.current!.querySelectorAll<HTMLVideoElement>("video[data-canvas-video]")).find((item) => item.dataset.canvasVideo === nodeId);
            if (node?.type !== CanvasNodeType.Video || !node.metadata?.content || !video) return message.error(t("canvas.videoFrames.failed"));
            try {
                const image = await uploadImage(await captureVideoFrame(node.metadata.content, position, video.currentTime));
                const size = fitNodeSize(image.width, image.height, VIDEO_NODE_MAX_WIDTH, VIDEO_NODE_MAX_HEIGHT);
                const id = nanoid();
                const x = node.position.x + node.width + 96;
                const y = node.position.y + node.height / 2 - size.height / 2;
                const child: CanvasNodeData = {
                    id,
                    type: CanvasNodeType.Image,
                    title: t(`canvas.videoFrames.${position}Title`, { name: node.title || t("assets.kinds.video") }),
                    position: { x, y },
                    ...size,
                    metadata: imageMetadata(image),
                };
                setNodes((prev) => appendPlacedNodes(prev, [child]));
                setConnections((prev) => [...prev, { id: nanoid(), fromNodeId: node.id, toNodeId: id }]);
                setSelectedNodeIds(new Set([id]));
                setSelectedConnectionId(null);
                setDialogNodeId(id);
                message.success(t("canvas.videoFrames.captured"));
            } catch {
                message.error(t("canvas.videoFrames.failed"));
            }
        },
        [message, t],
    );

    const saveNodeAsset = useCallback(
        async (node: CanvasNodeData) => {
            if (getActiveWorkspace()?.role === "viewer") {
                message.warning(t("assets.readOnly"));
                return;
            }
            const saveAsset = async (asset: AssetDraft) => {
                const result = await useAssetStore.getState().addAssetsAndSave([asset]);
                if (showAssetMutationResult(result)) message.success(t("common.addedToAssets"));
            };
            const metadata = node.metadata;
            if (node.type === CanvasNodeType.Palette && metadata?.palette?.swatches.length) {
                await saveAsset({ kind: "palette", title: node.title, coverUrl: "", tags: [], source: "Canvas", data: metadata.palette });
                return;
            }
            if (node.type === CanvasNodeType.Material && metadata?.material) {
                try {
                    const image = metadata.storageKey ? { storageKey: metadata.storageKey, url: metadata.content || "", width: metadata.naturalWidth || node.width, height: metadata.naturalHeight || node.height, bytes: metadata.bytes || 0, mimeType: metadata.mimeType || "image/png" }
                        : await uploadImage(metadata.content || "");
                    await saveAsset({ kind: "material", title: node.title, coverUrl: image.url, tags: [], source: "Canvas", data: { dataUrl: image.url, storageKey: image.storageKey, width: image.width, height: image.height, bytes: image.bytes, mimeType: image.mimeType, material: { ...metadata.material, sourceAssetId: undefined } } });
                } catch { message.error(t("common.mediaSaveFailed")); }
                return;
            }
            if (node.type === CanvasNodeType.Text) {
                const content = node.metadata?.content?.trim();
                if (!content) return message.error(t("canvas.projectPage.noTextToSave"));
                await saveAsset({ kind: "text", title: node.metadata?.prompt?.slice(0, 24) || t("canvas.projectPage.canvasText"), coverUrl: "", tags: [], source: "Canvas", data: { content }, metadata: { source: "canvas", nodeId: node.id } });
                return;
            }
            if (node.type === CanvasNodeType.Video) {
                if (!node.metadata?.content) return message.error(t("canvas.projectPage.noVideoToSave"));
                await saveAsset({
                    kind: "video",
                    title: node.metadata?.prompt?.slice(0, 24) || t("canvas.projectPage.canvasVideo"),
                    coverUrl: "",
                    tags: [],
                    source: "Canvas",
                    data: { url: node.metadata.content, storageKey: node.metadata.storageKey, width: node.width, height: node.height, bytes: node.metadata.bytes || 0, mimeType: node.metadata.mimeType || "video/mp4" },
                    metadata: { source: "canvas", nodeId: node.id, prompt: node.metadata?.prompt },
                });
                return;
            }
            if (!node.metadata?.content) return message.error(t("canvas.projectPage.noImageToSave"));
            const dataUrl = node.metadata.storageKey ? "" : node.metadata.content;
            await saveAsset({
                kind: "image",
                title: node.metadata?.prompt?.slice(0, 24) || t("canvas.projectPage.canvasImage"),
                coverUrl: node.metadata.content,
                tags: [],
                source: "Canvas",
                data: {
                    dataUrl,
                    storageKey: node.metadata.storageKey,
                    width: node.metadata.naturalWidth || node.width,
                    height: node.metadata.naturalHeight || node.height,
                    bytes: node.metadata.bytes || getDataUrlByteSize(dataUrl),
                    mimeType: node.metadata.mimeType || "image/png",
                },
                metadata: { source: "canvas", nodeId: node.id, prompt: node.metadata?.prompt },
            });
        },
        [message, showAssetMutationResult, t],
    );

    const openImageReversePrompt = useCallback(
        (node: CanvasNodeData) => {
            if (node.type !== CanvasNodeType.Image || !node.metadata?.content) {
                message.warning(t("canvas.projectPage.emptyReverse"));
                return;
            }

            setReversePromptNodeIds([node.id]);
        },
        [message, t],
    );

    const openSelectedImageReversePrompt = useCallback(() => {
        setReversePromptNodeIds(nodesRef.current.filter((node) => selectedNodeIdsRef.current.has(node.id) && node.type === CanvasNodeType.Image && node.metadata?.content).map((node) => node.id));
    }, []);

    const createImageReversePromptNodes = useCallback(
        (options: CanvasReversePromptOptions) => {
            const workflow = createReversePromptWorkflow(nodesRef.current, options);
            if (!workflow) {
                message.warning(t("canvas.reversePrompt.referencesMissing"));
                return;
            }
            const { configNode } = workflow;
            if (options.generate && !isAiConfigReady(buildGenerationConfig(effectiveConfig, configNode, "text"), options.model)) {
                openConfigDialog(true);
                return;
            }

            const nextNodes = appendPlacedNodes(nodesRef.current, workflow.nodes);
            const nextConnections = [...connectionsRef.current, ...workflow.connections];
            nodesRef.current = nextNodes;
            connectionsRef.current = nextConnections;
            setNodes(nextNodes);
            setConnections(nextConnections);
            setSelectedNodeIds(new Set([configNode.id]));
            setSelectedConnectionId(null);
            setDialogNodeId(configNode.id);
            setContextMenu(null);
            setReversePromptNodeIds(null);
            requestAnimationFrame(() => focusNodeRef.current(configNode.id));
            if (options.generate) void generateNodeRef.current?.(configNode.id, "text", configNode.metadata!.composerContent!);
        },
        [effectiveConfig, isAiConfigReady, message, openConfigDialog, t],
    );

    const cropImageNode = useCallback(async (node: CanvasNodeData, crop: CanvasImageCropRect) => {
        if (!node.metadata?.content) return;
        const cropped = await cropDataUrl(node.metadata.content, crop);
        const image = await uploadImage(cropped);
        const width = Math.min(node.width, Math.max(220, image.width));
        const childId = nanoid();
        const child: CanvasNodeData = {
            id: childId,
            type: CanvasNodeType.Image,
            title: "Cropped Image",
            position: { x: node.position.x + node.width + 96, y: node.position.y },
            width,
            height: width * (image.height / image.width),
            metadata: {
                ...imageMetadata(image),
                prompt: node.metadata?.prompt,
            },
        };
        setNodes((prev) => appendPlacedNodes(prev, [child]));
        setConnections((prev) => [...prev, { id: nanoid(), fromNodeId: node.id, toNodeId: childId }]);
        setSelectedNodeIds(new Set([childId]));
        setDialogNodeId(childId);
        setCropNodeId(null);
    }, []);

    const splitImageNode = useCallback(
        async (node: CanvasNodeData, params: CanvasImageSplitParams) => {
            if (!node.metadata?.content) return;
            setSplitNodeId(null);
            const pieces = await splitDataUrl(node.metadata.content, params);
            const gap = 16;
            const cellWidth = node.width / params.columns;
            const cellHeight = node.height / params.rows;
            const startX = node.position.x + node.width + 96;
            const startY = node.position.y;
            const childNodes = await Promise.all(
                pieces.map(async (piece) => {
                    const image = await uploadImage(piece.dataUrl);
                    const id = nanoid();
                    return {
                        id,
                        type: CanvasNodeType.Image,
                        title: t("canvas.projectPage.splitTitle", { name: node.title || t("assets.kinds.image"), row: piece.row + 1, column: piece.column + 1 }),
                        position: { x: startX + piece.column * (cellWidth + gap), y: startY + piece.row * (cellHeight + gap) },
                        width: cellWidth,
                        height: cellHeight,
                        metadata: {
                            ...imageMetadata(image),
                            prompt: node.metadata?.prompt,
                        },
                    } satisfies CanvasNodeData;
                }),
            );
            setNodes((prev) => appendPlacedNodes(prev, childNodes));
            setConnections((prev) => [...prev, ...childNodes.map((child) => ({ id: nanoid(), fromNodeId: node.id, toNodeId: child.id }))]);
            setSelectedNodeIds(new Set(childNodes.map((child) => child.id)));
            setSelectedConnectionId(null);
            setDialogNodeId(null);
            message.success(t("canvas.projectPage.splitSuccess", { count: childNodes.length }));
        },
        [message, t],
    );

    const maskEditImageNode = useCallback(
        async (node: CanvasNodeData, payload: CanvasImageMaskEditPayload) => {
            if (!node.metadata?.content) return;
            const generationConfig = { ...buildGenerationConfig(effectiveConfig, node, "image"), count: "1", size: node.metadata?.size || "auto" };
            if (payload.generate && !isAiConfigReady(generationConfig, generationConfig.model)) {
                openConfigDialog(true);
                return;
            }
            const userPrompt = payload.prompt.trim();
            const prompt = t("canvas.projectPage.maskPrompt", { source: imageReferenceLabel(0), mask: imageReferenceLabel(1), prompt: userPrompt });
            setMaskEditNodeId(null);
            const maskImage = await uploadImage(payload.maskDataUrl);
            const maskNodeId = nanoid();
            const childId = nanoid();
            const source = { id: node.id, name: `${node.title || node.id}.png`, type: node.metadata.mimeType || "image/png", dataUrl: node.metadata.content, storageKey: node.metadata.storageKey };
            const maskSource = { id: maskNodeId, name: "mask.png", type: maskImage.mimeType || "image/png", dataUrl: maskImage.url, storageKey: maskImage.storageKey };
            const references = [source, maskSource];
            const generationMetadata = buildImageGenerationMetadata("edit", generationConfig, 1, references);
            const childMetadata = payload.generate ? { prompt, status: NODE_STATUS_LOADING, ...generationMetadata } : { prompt };
            setNodes((prev) => appendPlacedNodes(prev, [
                {
                    id: maskNodeId,
                    type: CanvasNodeType.Image,
                    title: t("canvas.projectPage.maskNodeTitle"),
                    position: { x: node.position.x, y: node.position.y + node.height + 96 },
                    width: node.width,
                    height: node.height,
                    metadata: imageMetadata(maskImage),
                },
                {
                    id: childId,
                    type: CanvasNodeType.Image,
                    title: userPrompt.slice(0, 32) || t("canvas.projectPage.maskResult"),
                    position: { x: node.position.x + node.width + 96, y: node.position.y },
                    width: node.width,
                    height: node.height,
                    metadata: childMetadata,
                },
            ]));
            setConnections((prev) => [
                ...prev,
                { id: nanoid(), fromNodeId: node.id, toNodeId: childId },
                { id: nanoid(), fromNodeId: maskNodeId, toNodeId: childId },
            ]);
            setSelectedNodeIds(new Set([childId]));
            setSelectedConnectionId(null);
            setDialogNodeId(childId);
            if (!payload.generate) return;
            setRunningNodeId(childId);
            const controller = startGenerationRequest(childId, node.id, childId);
            try {
                if (!resolveModelScript(generationConfig, generationConfig.model)) {
                    await canvasTasks.run({ nodeId: childId, originNodeId: node.id, kind: "image", config: generationConfig, prompt, images: references, signal: controller.signal });
                    return;
                }
                const image = await requestEdit(generationConfig, prompt, references, { signal: controller.signal }).then((items) => items[0]);
                const uploaded = await uploadImage(image.dataUrl, { signal: controller.signal });
                const size = fitNodeSize(uploaded.width, uploaded.height, node.width, node.height);
                setNodes((prev) => updatePlacedMediaNode(prev, childId, (item) => ({ ...item, width: size.width, height: size.height, metadata: { ...item.metadata, ...imageMetadata(uploaded), prompt, ...generationMetadata } })));
            } catch (error) {
                if (isGenerationCanceled(error)) return;
                const errorDetails = error instanceof Error ? error.message : t("canvas.projectPage.maskFailed");
                message.error(errorDetails);
                setNodes((prev) => prev.map((item) => (item.id === childId ? { ...item, metadata: { ...item.metadata, status: NODE_STATUS_ERROR, errorDetails } } : item)));
            } finally {
                finishGenerationRequest(childId, controller);
                setRunningNodeId(null);
            }
        },
        [canvasTasks.run, effectiveConfig, finishGenerationRequest, isAiConfigReady, message, openConfigDialog, startGenerationRequest, t],
    );

    const upscaleImageNode = useCallback(async (node: CanvasNodeData, params: CanvasImageUpscaleParams) => {
        if (!node.metadata?.content) return;
        setUpscaleNodeId(null);
        const upscaled = await upscaleDataUrl(node.metadata.content, params);
        const image = await uploadImage(upscaled);
        const size = fitNodeSize(image.width, image.height);
        const childId = nanoid();
        const child: CanvasNodeData = {
            id: childId,
            type: CanvasNodeType.Image,
            title: "Upscaled Image",
            position: { x: node.position.x + node.width + 96, y: node.position.y },
            width: size.width,
            height: size.height,
            metadata: {
                ...imageMetadata(image),
                prompt: node.metadata?.prompt,
            },
        };
        setNodes((prev) => appendPlacedNodes(prev, [child]));
        setConnections((prev) => [...prev, { id: nanoid(), fromNodeId: node.id, toNodeId: childId }]);
        setSelectedNodeIds(new Set([childId]));
        setDialogNodeId(childId);
    }, []);

    const generateAngleNode = useCallback(
        async (node: CanvasNodeData, params: CanvasImageAngleParams) => {
            if (!node.metadata?.content) return;
            const generationConfig = { ...buildGenerationConfig(effectiveConfig, node, "image"), count: "1" };
            if (!isAiConfigReady(generationConfig, generationConfig.model)) {
                openConfigDialog(true);
                return;
            }
            const childId = nanoid();
            const imageConfig = NODE_DEFAULT_SIZE[CanvasNodeType.Image];
            const title = buildAngleLabel(params);
            const prompt = buildAnglePrompt(params);
            const generationMetadata = buildImageGenerationMetadata("edit", generationConfig, 1, [
                { id: node.id, name: `${node.title || node.id}.png`, type: node.metadata.mimeType || "image/png", dataUrl: node.metadata.content, storageKey: node.metadata.storageKey },
            ]);
            setAngleNodeId(null);
            setRunningNodeId(childId);
            setNodes((prev) => appendPlacedNodes(prev, [
                {
                    id: childId,
                    type: CanvasNodeType.Image,
                    title,
                    position: { x: node.position.x + node.width + 96, y: node.position.y },
                    width: imageConfig.width,
                    height: imageConfig.height,
                    metadata: { prompt, status: NODE_STATUS_LOADING, ...generationMetadata },
                },
            ]));
            setConnections((prev) => [...prev, { id: nanoid(), fromNodeId: node.id, toNodeId: childId }]);
            setSelectedNodeIds(new Set([childId]));
            setDialogNodeId(childId);
            const controller = startGenerationRequest(childId, node.id, childId);
            try {
                if (!resolveModelScript(generationConfig, generationConfig.model)) {
                    await canvasTasks.run({ nodeId: childId, originNodeId: node.id, kind: "image", config: generationConfig, prompt, images: [{ id: node.id, name: `${node.title || node.id}.png`, type: node.metadata.mimeType || "image/png", dataUrl: node.metadata.content, storageKey: node.metadata.storageKey }], signal: controller.signal });
                    return;
                }
                const image = await requestEdit(
                    generationConfig,
                    prompt,
                    [{ id: node.id, name: `${node.title || node.id}.png`, type: node.metadata.mimeType || "image/png", dataUrl: node.metadata.content, storageKey: node.metadata.storageKey }],
                    { signal: controller.signal },
                ).then((items) => items[0]);
                const uploaded = await uploadImage(image.dataUrl, { signal: controller.signal });
                const size = fitNodeSize(uploaded.width, uploaded.height, imageConfig.width, imageConfig.height);
                setNodes((prev) => updatePlacedMediaNode(prev, childId, (item) => ({ ...item, width: size.width, height: size.height, metadata: { ...item.metadata, ...imageMetadata(uploaded), prompt, ...generationMetadata } })));
            } catch (error) {
                if (isGenerationCanceled(error)) return;
                const errorDetails = error instanceof Error ? error.message : t("canvas.projectPage.generationFailed");
                setNodes((prev) => prev.map((item) => (item.id === childId ? { ...item, metadata: { ...item.metadata, status: NODE_STATUS_ERROR, errorDetails } } : item)));
            } finally {
                finishGenerationRequest(childId, controller);
                setRunningNodeId(null);
            }
        },
        [canvasTasks.run, effectiveConfig, finishGenerationRequest, openConfigDialog, startGenerationRequest, t],
    );

    const handleFontSizeChange = useCallback((nodeId: string, fontSize: number) => {
        setNodes((prev) => prev.map((node) => (node.id === nodeId ? { ...node, metadata: { ...node.metadata, fontSize } } : node)));
    }, []);

    const handleUploadRequest = useCallback((nodeId?: string, position?: Position) => {
        uploadTargetRef.current = { nodeId, position };
        imageInputRef.current?.click();
    }, []);

    const handleImageInputChange = useCallback(
        async (event: ReactChangeEvent<HTMLInputElement>) => {
            const files = Array.from(event.target.files || []).filter(
                (f) => f.type.startsWith("image/") || f.type.startsWith("video/") || isAudioFile(f),
            );
            if (!files.length) {
                uploadTargetRef.current = null;
                event.target.value = "";
                return;
            }

            const target = uploadTargetRef.current;
            const basePosition =
                target?.position ||
                screenToCanvas(
                    (containerRef.current?.getBoundingClientRect().left || 0) + size.width / 2,
                    (containerRef.current?.getBoundingClientRect().top || 0) + size.height / 2,
                );
            const STAGGER = 40; // Offset between multiple imported files.

            // When replacing a target node, use the first file as the replacement and create the rest nearby.
            if (target?.nodeId) {
                const [first, ...rest] = files;

                // Replace the target node with the first file.
                if (isAudioFile(first)) {
                    const audio = await uploadMediaFile(first, "audio");
                    const spec = NODE_DEFAULT_SIZE[CanvasNodeType.Audio];
                    setNodes((prev) =>
                        updatePlacedMediaNode(prev, target.nodeId!, (node) => ({
                            ...node,
                            type: CanvasNodeType.Audio,
                            title: first.name,
                            position: { x: node.position.x + node.width / 2 - spec.width / 2, y: node.position.y + node.height / 2 - spec.height / 2 },
                            width: spec.width,
                            height: spec.height,
                            metadata: { ...node.metadata, ...audioMetadata(audio), generationTask: undefined, errorDetails: undefined },
                        })),
                    );
                    setSelectedNodeIds(new Set([target.nodeId]));
                    setSelectedConnectionId(null);
                } else if (first.type.startsWith("video/")) {
                    const video = await uploadMediaFile(first, "video");
                    const nextSize = fitNodeSize(video.width || 1280, video.height || 720, VIDEO_NODE_MAX_WIDTH, VIDEO_NODE_MAX_HEIGHT);
                    setNodes((prev) =>
                        updatePlacedMediaNode(prev, target.nodeId!, (node) => ({
                            ...node,
                            type: CanvasNodeType.Video,
                            title: first.name,
                            position: { x: node.position.x + node.width / 2 - nextSize.width / 2, y: node.position.y + node.height / 2 - nextSize.height / 2 },
                            width: nextSize.width,
                            height: nextSize.height,
                            metadata: { ...node.metadata, ...videoMetadata(video), generationTask: undefined, errorDetails: undefined },
                        })),
                    );
                    setSelectedNodeIds(new Set([target.nodeId]));
                    setSelectedConnectionId(null);
                } else {
                    const image = await uploadImage(first);
                    const s = fitNodeSize(image.width, image.height);
                    setNodes((prev) =>
                        updatePlacedMediaNode(prev, target.nodeId!, (node) => ({
                            ...node,
                            type: CanvasNodeType.Image,
                            title: first.name,
                            width: s.width,
                            height: s.height,
                            metadata: {
                                ...node.metadata,
                                ...imageMetadata(image),
                                generationTask: undefined,
                                errorDetails: undefined,
                                freeResize: false,
                                images: undefined,
                                generationType: undefined,
                                model: undefined,
                                size: undefined,
                                quality: undefined,
                                count: undefined,
                                references: undefined,
                                primaryImageId: undefined,
                            },
                        })),
                    );
                    setSelectedNodeIds(new Set([target.nodeId]));
                    setSelectedConnectionId(null);
                }

                // Create the remaining files near the target node.
                for (let i = 0; i < rest.length; i++) {
                    const offsetPos = { x: basePosition.x + (i + 1) * STAGGER, y: basePosition.y + (i + 1) * STAGGER };
                    const f = rest[i];
                    if (isAudioFile(f)) {
                        void createAudioFileNode(f, offsetPos).catch(reportMediaUploadError);
                    } else if (f.type.startsWith("video/")) {
                        void createVideoFileNode(f, offsetPos).catch(reportMediaUploadError);
                    } else {
                        void createImageFileNode(f, offsetPos).catch(reportMediaUploadError);
                    }
                }
            } else {
                // Without a replacement target, create all files near the canvas center.
                for (let i = 0; i < files.length; i++) {
                    const offsetPos = { x: basePosition.x + i * STAGGER, y: basePosition.y + i * STAGGER };
                    const f = files[i];
                    if (isAudioFile(f)) {
                        void createAudioFileNode(f, offsetPos).catch(reportMediaUploadError);
                    } else if (f.type.startsWith("video/")) {
                        void createVideoFileNode(f, offsetPos).catch(reportMediaUploadError);
                    } else {
                        void createImageFileNode(f, offsetPos).catch(reportMediaUploadError);
                    }
                }
            }

            uploadTargetRef.current = null;
            event.target.value = "";
        },
        [createAudioFileNode, createImageFileNode, createVideoFileNode, reportMediaUploadError, screenToCanvas, size.height, size.width],
    );

    const handleDrop = useCallback(
        (event: ReactDragEvent<HTMLDivElement>) => {
            event.preventDefault();
            const files = Array.from(event.dataTransfer.files).filter(
                (item) => item.type.startsWith("image/") || item.type.startsWith("video/") || isAudioFile(item),
            );
            if (!files.length) return;

            const basePos = screenToCanvas(event.clientX, event.clientY);
            const STAGGER = 40;
            for (let i = 0; i < files.length; i++) {
                const pos = { x: basePos.x + i * STAGGER, y: basePos.y + i * STAGGER };
                const f = files[i];
                if (isAudioFile(f)) {
                    void createAudioFileNode(f, pos).catch(reportMediaUploadError);
                } else if (f.type.startsWith("video/")) {
                    void createVideoFileNode(f, pos).catch(reportMediaUploadError);
                } else {
                    void createImageFileNode(f, pos).catch(reportMediaUploadError);
                }
            }
        },
        [createAudioFileNode, createImageFileNode, createVideoFileNode, reportMediaUploadError, screenToCanvas],
    );

    const startTitleEditing = useCallback(() => {
        setTitleDraft(currentProject?.title || t("canvas.projectPage.untitledCanvas"));
        setTitleEditing(true);
    }, [currentProject?.title, t]);

    const finishTitleEditing = useCallback(() => {
        const nextTitle = titleDraft.trim();
        if (nextTitle) renameProject(projectId, nextTitle);
        setTitleEditing(false);
    }, [projectId, renameProject, titleDraft]);

    const preventCanvasContextMenu = useCallback((event: ReactMouseEvent) => {
        if ((event.target as HTMLElement).closest("[data-node-id]")) return;
        event.preventDefault();
        setContextMenu(null);
    }, []);

    const handleGenerateNode = useCallback(
        async (nodeId: string, mode: CanvasNodeGenerationMode, prompt: string, requestId?: string, onCreatedNodes?: (ids: string[]) => void) => {
            const sourceNode = nodesRef.current.find((node) => node.id === nodeId);
            const generationConfig = buildGenerationConfig(effectiveConfig, sourceNode, mode);
            const requestFingerprint = JSON.stringify({ nodeId, mode, prompt, model: generationConfig.model, quality: generationConfig.quality, size: generationConfig.size, count: generationConfig.count, background: generationConfig.background, seconds: generationConfig.videoSeconds, resolution: generationConfig.vquality, generateAudio: generationConfig.videoGenerateAudio, watermark: generationConfig.videoWatermark, videoMode: generationConfig.videoMode, systemPrompt: generationConfig.systemPrompt, textCount: sourceNode?.metadata?.textCount || 1, reasoningEffort: generationConfig.reasoningEffort, audioVoice: generationConfig.audioVoice, audioFormat: generationConfig.audioFormat, audioSpeed: generationConfig.audioSpeed, audioInstructions: generationConfig.audioInstructions });
            const sameRequest = requestId ? nodesRef.current.find((node) => node.metadata?.generationTask?.requestId === requestId) : undefined;
            if (sameRequest) {
                const binding = sameRequest.metadata!.generationTask!;
                assertCanvasTaskRequest(binding, nodeId, mode, requestFingerprint);
                onCreatedNodes?.([]);
                await canvasTasks.recover(sameRequest);
                return;
            }
            const busy = nodesRef.current.find((node) => {
                const binding = node.metadata?.generationTask;
                return binding && (node.id === nodeId || binding.originNodeId === nodeId) && (!binding.status || ["queued", "submitting", "running", "archiving", "needs_attention"].includes(binding.status));
            });
            if (busy) {
                if (requestId) throw new Error("节点已有未核对完成的生成请求，请先读取原任务状态");
                onCreatedNodes?.([]);
                await canvasTasks.recover(busy);
                return;
            }
            if (!isAiConfigReady(generationConfig, generationConfig.model)) {
                openConfigDialog(true);
                return;
            }

            // useBuiltinPanel.writeBackToSelf reuses built-in generation while writing the result back to the plugin node.
            // Image mode currently supports display-only nodes such as panoramas, with a useBuiltinPanel.promptPrefix.
            const builtinPanel = sourceNode ? getNodeDefinition(sourceNode.type)?.useBuiltinPanel : undefined;
            if (sourceNode && builtinPanel?.writeBackToSelf && builtinPanel.mode === "image") {
                const scene = prompt.trim();
                if (!scene) return;
                setRunningNodeId(nodeId);
                const controller = startGenerationRequest(nodeId, nodeId, nodeId);
                setNodes((prev) => prev.map((node) => (node.id === nodeId ? { ...node, metadata: { ...node.metadata, prompt: scene, status: NODE_STATUS_LOADING, errorDetails: undefined } } : node)));
                onCreatedNodes?.([nodeId]);
                try {
                    const fullPrompt = (builtinPanel.promptPrefix || "") + scene;
                    const context = await hydrateNodeGenerationContext(buildNodeGenerationContext(nodeId, nodesRef.current, connectionsRef.current, fullPrompt));
                    const refs = context.referenceImages;
                    if (!resolveModelScript(generationConfig, generationConfig.model)) {
                        await canvasTasks.run({ requestId, requestFingerprint, nodeId, originNodeId: nodeId, kind: "image", config: generationConfig, prompt: context.prompt, images: refs, signal: controller.signal });
                        return;
                    }
                    setNodes((items) => items.map((node) => node.id === nodeId ? { ...node, metadata: { ...node.metadata, generationTask: undefined } } : node));
                    const image = refs.length
                        ? await requestEdit({ ...generationConfig, count: "1" }, context.prompt, refs, { signal: controller.signal }).then((items) => items[0])
                        : await requestGeneration({ ...generationConfig, count: "1" }, context.prompt, { signal: controller.signal }).then((items) => items[0]);
                    const uploaded = await uploadImage(image.dataUrl, { signal: controller.signal });
                    setNodes((prev) =>
                        prev.map((node) => (node.id === nodeId ? { ...node, metadata: { ...node.metadata, ...imageMetadata(uploaded), prompt: scene, model: generationConfig.model, status: NODE_STATUS_SUCCESS, errorDetails: undefined } } : node)),
                    );
                    setDialogNodeId(null);
                } catch (error) {
                    if (!isGenerationCanceled(error)) {
                        const errorDetails = error instanceof Error ? error.message : t("canvas.projectPage.generationFailed");
                        message.error(errorDetails);
                        setNodes((prev) => prev.map((node) => (node.id === nodeId ? { ...node, metadata: { ...node.metadata, status: NODE_STATUS_ERROR, errorDetails } } : node)));
                    }
                } finally {
                    finishGenerationRequest(nodeId, controller);
                }
                return;
            }

            setRunningNodeId(nodeId);
            const overwriteExisting = effectiveConfig.nodeRegenerateBehavior === "overwrite";
            const runController = startGenerationRequest(nodeId, nodeId, nodeId);
            const sourceTextContent = sourceNode?.type === CanvasNodeType.Text ? sourceNode.metadata?.content?.trim() || "" : "";
            const editingTextNode = mode === "text" && Boolean(sourceTextContent);
            const markSourceStatus = sourceNode?.type !== CanvasNodeType.Image && !editingTextNode;
            let pendingChildIds: string[] = [];

            try {
                const hasSourceImage = mode === "image" && sourceNode?.type === CanvasNodeType.Image && Boolean(sourceNode.metadata?.content) && !overwriteExisting;
                const context = buildNodeGenerationContext(nodeId, nodesRef.current, connectionsRef.current, editingTextNode ? t("canvas.projectPage.editTextPrompt", { source: sourceTextContent, prompt }) : prompt, hasSourceImage ? 1 : 0);
                const generationContext = await hydrateNodeGenerationContext(context);
                const effectivePrompt = generationContext.prompt.trim();
                if (runController.signal.aborted || (!effectivePrompt && (mode === "text" || mode === "audio"))) return;
                if (markSourceStatus) setNodes((prev) => prev.map((node) => (node.id === nodeId ? { ...node, metadata: { ...node.metadata, ...(node.type === CanvasNodeType.Config ? {} : { prompt }), status: NODE_STATUS_LOADING, errorDetails: undefined } } : node)));

                if (mode === "image") {
                    const count = getGenerationCount(generationConfig.count);
                    const isConfigNode = sourceNode?.type === CanvasNodeType.Config;
                    const isImageNode = sourceNode?.type === CanvasNodeType.Image;
                    const isEmptyImageNode = isImageNode && !sourceNode?.metadata?.content;
                    const reuseImageNode = isImageNode && (overwriteExisting || isEmptyImageNode);
                    const sourceReference =
                        isImageNode && sourceNode?.metadata?.content && !overwriteExisting
                            ? [{ id: sourceNode.id, name: `${sourceNode.title || sourceNode.id}.png`, type: sourceNode.metadata.mimeType || "image/png", dataUrl: sourceNode.metadata.content, storageKey: sourceNode.metadata.storageKey }]
                            : [];
                    const referenceImages = [...new Map([...sourceReference, ...generationContext.referenceImages].map((image) => [image.id, image])).values()];
                    const generationType = referenceImages.length ? ("edit" as const) : ("generation" as const);
                    const modelScript = resolveModelScript(generationConfig, generationConfig.model);
                    const replayReferences = (context.materialTints?.size || context.paletteImageIds?.size) ? await Promise.all(referenceImages.map(async (image) => (context.materialTints?.has(image.id) || context.paletteImageIds?.has(image.id))
                        ? { ...image, storageKey: (await uploadImage(image.dataUrl, { signal: runController.signal })).storageKey }
                        : image)) : referenceImages;
                    if (runController.signal.aborted) return;
                    const generationMetadata = buildImageGenerationMetadata(generationType, generationConfig, count, replayReferences);
                    const parentConfig = NODE_DEFAULT_SIZE[isConfigNode ? CanvasNodeType.Config : isImageNode ? CanvasNodeType.Image : CanvasNodeType.Text];
                    const imageConfig = NODE_DEFAULT_SIZE[CanvasNodeType.Image];
                    const parentPosition = sourceNode?.position || { x: 0, y: 0 };
                    const rootId = reuseImageNode ? nodeId : nanoid();
                    const imageIds = Array.from({ length: count }, () => nanoid());
                    pendingChildIds = [rootId];
                    const rootNode: CanvasNodeData = {
                        id: rootId,
                        type: CanvasNodeType.Image,
                        title: effectivePrompt.slice(0, 32) || "Generated Image",
                        position: {
                            x: reuseImageNode ? parentPosition.x : parentPosition.x + parentConfig.width + 96,
                            y: parentPosition.y + parentConfig.height / 2 - imageConfig.height / 2,
                        },
                        width: reuseImageNode ? sourceNode?.width || imageConfig.width : imageConfig.width,
                        height: reuseImageNode ? sourceNode?.height || imageConfig.height : imageConfig.height,
                        metadata: {
                            prompt: effectivePrompt,
                            status: NODE_STATUS_LOADING,
                            images: imageIds.map((id) => ({ id, status: NODE_STATUS_LOADING, content: "", naturalWidth: 0, naturalHeight: 0, bytes: 0, mimeType: "" })),
                            primaryImageId: undefined,
                            ...generationMetadata,
                        },
                    };

                    setNodes((prev) => {
                        const existing = prev.map((node) =>
                            node.id === nodeId
                                ? isConfigNode
                                    ? {
                                          ...node,
                                          metadata: { ...node.metadata, status: NODE_STATUS_LOADING, errorDetails: undefined },
                                      }
                                    : reuseImageNode
                                      ? {
                                            ...node,
                                            position: rootNode.position,
                                            width: rootNode.width,
                                            height: rootNode.height,
                                            title: rootNode.title,
                                            metadata: { ...node.metadata, ...rootNode.metadata, content: undefined, storageKey: undefined, naturalWidth: undefined, naturalHeight: undefined, bytes: undefined, mimeType: undefined, errorDetails: undefined },
                                        }
                                      : isImageNode
                                        ? {
                                              ...node,
                                              metadata: { ...node.metadata, status: NODE_STATUS_SUCCESS, errorDetails: undefined },
                                          }
                                        : {
                                              ...node,
                                              type: CanvasNodeType.Text,
                                              title: prompt.slice(0, 32) || "Prompt",
                                              width: parentConfig.width,
                                              height: parentConfig.height,
                                              metadata: { ...node.metadata, content: prompt, prompt, status: NODE_STATUS_SUCCESS, fontSize: 14, errorDetails: undefined },
                                          }
                                : node,
                        );
                        return reuseImageNode ? existing : appendPlacedNodes(existing, [rootNode]);
                    });
                    if (!reuseImageNode) setConnections((prev) => [...prev, { id: nanoid(), fromNodeId: nodeId, toNodeId: rootId }]);
                    onCreatedNodes?.([rootId]);
                    setSelectedNodeIds(new Set([nodeId]));
                    setSelectedConnectionId(null);
                    setDialogNodeId(nodeId);

                    const controller = rootId === nodeId ? runController : startGenerationRequest(rootId, nodeId, nodeId, runController);
                    if (!modelScript) {
                        try {
                            await canvasTasks.run({ requestId, requestFingerprint, nodeId: rootId, originNodeId: nodeId, kind: "image", config: generationConfig, prompt: effectivePrompt, images: replayReferences, slotIds: imageIds, signal: controller.signal });
                        } finally {
                            if (rootId !== nodeId) finishGenerationRequest(rootId, controller);
                        }
                        return;
                    }
                    setNodes((items) => items.map((node) => node.id === rootId ? { ...node, metadata: { ...node.metadata, generationTask: undefined } } : node));
                    let hasSuccess = false;
                    let hasFailure = false;
                    let firstError = "";
                    await Promise.all(
                        imageIds.map(async (imageId) => {
                            try {
                                const image = referenceImages.length
                                    ? await requestEdit({ ...generationConfig, count: "1" }, effectivePrompt, referenceImages, { signal: controller.signal }).then((items) => items[0])
                                    : await requestGeneration({ ...generationConfig, count: "1" }, effectivePrompt, { signal: controller.signal }).then((items) => items[0]);
                                const uploaded = await uploadImage(image.dataUrl, { signal: controller.signal });
                                const imageSize = fitNodeSize(uploaded.width, uploaded.height, imageConfig.width, imageConfig.height);
                                const item: CanvasNodeImage = { id: imageId, status: NODE_STATUS_SUCCESS, content: uploaded.url, storageKey: uploaded.storageKey, naturalWidth: uploaded.width, naturalHeight: uploaded.height, bytes: uploaded.bytes, mimeType: uploaded.mimeType };
                                setNodes((prev) =>
                                    updatePlacedMediaNode(prev, rootId, (node) => {
                                        if (node.id !== rootId) return node;
                                        const images = node.metadata?.images?.map((image) => (image.id === imageId ? item : image)) || [];
                                        if (node.metadata?.primaryImageId) return { ...node, metadata: { ...node.metadata, images } };
                                        const center = { x: node.position.x + node.width / 2, y: node.position.y + node.height / 2 };
                                        return {
                                            ...node,
                                            position: { x: center.x - imageSize.width / 2, y: center.y - imageSize.height / 2 },
                                            ...imageSize,
                                            metadata: {
                                                ...node.metadata,
                                                content: item.content,
                                                storageKey: item.storageKey,
                                                naturalWidth: item.naturalWidth,
                                                naturalHeight: item.naturalHeight,
                                                bytes: item.bytes,
                                                mimeType: item.mimeType,
                                                images,
                                                primaryImageId: imageId,
                                            },
                                        };
                                    }),
                                );
                                hasSuccess = true;
                                if (isConfigNode) setNodes((prev) => prev.map((node) => (node.id === nodeId ? { ...node, metadata: { ...node.metadata, status: NODE_STATUS_SUCCESS, errorDetails: undefined } } : node)));
                                return true;
                            } catch (error) {
                                if (isGenerationCanceled(error)) return false;
                                const errorDetails = error instanceof Error ? error.message : t("canvas.projectPage.generationFailed");
                                if (!firstError) firstError = errorDetails;
                                hasFailure = true;
                                setNodes((prev) => prev.map((node) => (node.id === rootId ? { ...node, metadata: { ...node.metadata, images: node.metadata?.images?.map((image) => (image.id === imageId ? { ...image, status: NODE_STATUS_ERROR, errorDetails } : image)) } } : node)));
                            }
                            return false;
                        }),
                    );
                    if (rootId !== nodeId) finishGenerationRequest(rootId, controller);
                    if (controller.signal.aborted) {
                        setNodes((prev) => prev.map((node) => (node.id === nodeId && isConfigNode && node.metadata?.status === NODE_STATUS_LOADING ? { ...node, metadata: { ...node.metadata, status: NODE_STATUS_IDLE, errorDetails: undefined } } : node)));
                        return;
                    }
                    if (hasFailure) {
                        message.error(hasSuccess ? t("canvas.projectPage.partialFailed") : firstError || t("canvas.projectPage.generationFailed"));
                    }
                    setNodes((prev) =>
                        prev.map((node) =>
                            node.id === nodeId && isConfigNode
                                ? { ...node, metadata: { ...node.metadata, status: hasSuccess ? NODE_STATUS_SUCCESS : NODE_STATUS_ERROR, errorDetails: hasSuccess ? undefined : t("canvas.projectPage.generationFailed") } }
                                : node.id === rootId
                                  ? { ...node, metadata: { ...node.metadata, status: hasSuccess ? NODE_STATUS_SUCCESS : NODE_STATUS_ERROR, errorDetails: hasSuccess ? undefined : t("canvas.projectPage.allFailed") } }
                                    : node,
                        ),
                    );
                    return;
                }

                if (mode === "video") {
                    const spec = nodeSizeFromRatio(generationConfig.size, NODE_DEFAULT_SIZE[CanvasNodeType.Video].width, NODE_DEFAULT_SIZE[CanvasNodeType.Video].height) || NODE_DEFAULT_SIZE[CanvasNodeType.Video];
                    const isEmptyVideoNode = sourceNode?.type === CanvasNodeType.Video && !sourceNode.metadata?.content;
                    const reuseVideoNode = sourceNode?.type === CanvasNodeType.Video && (overwriteExisting || isEmptyVideoNode);
                    const videoId = reuseVideoNode ? nodeId : nanoid();
                    const parent = sourceNode?.position || { x: 0, y: 0 };
                    const videoNode: CanvasNodeData = {
                        id: videoId,
                        type: CanvasNodeType.Video,
                        title: effectivePrompt.slice(0, 32) || "Generated Video",
                        position: reuseVideoNode ? sourceNode.position : { x: parent.x + (sourceNode?.width || spec.width) + 96, y: parent.y },
                        width: reuseVideoNode ? sourceNode.width : spec.width,
                        height: reuseVideoNode ? sourceNode.height : spec.height,
                        metadata: {
                            prompt: effectivePrompt,
                            status: NODE_STATUS_LOADING,
                            model: generationConfig.model,
                            size: generationConfig.size,
                            seconds: generationConfig.videoSeconds,
                            vquality: generationConfig.vquality,
                            generateAudio: generationConfig.videoGenerateAudio,
                            watermark: generationConfig.videoWatermark,
                            videoMode: generationConfig.videoMode,
                            references: generationReferenceUrls(generationContext),
                        },
                    };
                    pendingChildIds = [videoId];
                    setNodes((prev) => reuseVideoNode
                        ? prev.map((node) => (node.id === nodeId ? { ...node, ...videoNode } : node))
                        : appendPlacedNodes(prev.map((node) => (node.id === nodeId ? { ...node, metadata: { ...node.metadata, status: NODE_STATUS_SUCCESS } } : node)), [videoNode]));
                    if (!reuseVideoNode) setConnections((prev) => [...prev, { id: nanoid(), fromNodeId: nodeId, toNodeId: videoId }]);
                    onCreatedNodes?.([videoId]);
                    const controller = startGenerationRequest(videoId, nodeId, nodeId, runController);
                    try {
                        if (!resolveModelScript(generationConfig, generationConfig.model)) {
                            await canvasTasks.run({ requestId, requestFingerprint, nodeId: videoId, originNodeId: nodeId, kind: "video", config: generationConfig, prompt: effectivePrompt, images: generationContext.referenceImages, videos: generationContext.referenceVideos, audios: generationContext.referenceAudios, signal: controller.signal });
                            return;
                        }
                        await completeVideoNodeTask(videoId, generationConfig, effectivePrompt, generationContext.referenceImages, controller.signal, {
                            size: generationConfig.size,
                            seconds: generationConfig.videoSeconds,
                            vquality: generationConfig.vquality,
                            generateAudio: generationConfig.videoGenerateAudio,
                            watermark: generationConfig.videoWatermark,
                            videoMode: generationConfig.videoMode,
                            references: generationReferenceUrls(generationContext),
                        }, generationContext.referenceVideos, generationContext.referenceAudios);
                    } finally {
                        finishGenerationRequest(videoId, controller);
                    }
                    return;
                }

                if (mode === "audio") {
                    const spec = NODE_DEFAULT_SIZE[CanvasNodeType.Audio];
                    const isEmptyAudioNode = sourceNode?.type === CanvasNodeType.Audio && !sourceNode.metadata?.content;
                    const reuseAudioNode = sourceNode?.type === CanvasNodeType.Audio && (overwriteExisting || isEmptyAudioNode);
                    const audioId = reuseAudioNode ? nodeId : nanoid();
                    const parent = sourceNode?.position || { x: 0, y: 0 };
                    const audioNode: CanvasNodeData = {
                        id: audioId,
                        type: CanvasNodeType.Audio,
                        title: effectivePrompt.slice(0, 32) || "Generated Audio",
                        position: reuseAudioNode ? sourceNode.position : { x: parent.x + (sourceNode?.width || spec.width) + 96, y: parent.y + ((sourceNode?.height || spec.height) - spec.height) / 2 },
                        width: reuseAudioNode ? sourceNode.width : spec.width,
                        height: reuseAudioNode ? sourceNode.height : spec.height,
                        metadata: { prompt: effectivePrompt, status: NODE_STATUS_LOADING, ...buildAudioGenerationMetadata(generationConfig) },
                    };
                    pendingChildIds = [audioId];
                    setNodes((prev) => reuseAudioNode
                        ? prev.map((node) => (node.id === nodeId ? { ...node, ...audioNode } : node))
                        : appendPlacedNodes(prev.map((node) => (node.id === nodeId ? { ...node, metadata: { ...node.metadata, status: NODE_STATUS_SUCCESS } } : node)), [audioNode]));
                    if (!reuseAudioNode) setConnections((prev) => [...prev, { id: nanoid(), fromNodeId: nodeId, toNodeId: audioId }]);
                    onCreatedNodes?.([audioId]);
                    const controller = startGenerationRequest(audioId, nodeId, nodeId, runController);
                    try {
                        if (!resolveModelScript(generationConfig, generationConfig.model)) {
                            await canvasTasks.run({ requestId, requestFingerprint, nodeId: audioId, originNodeId: nodeId, kind: "audio", config: generationConfig, prompt: effectivePrompt, signal: controller.signal });
                            return;
                        }
                        const audio = await storeGeneratedAudio(await requestAudioGeneration(generationConfig, effectivePrompt, { signal: controller.signal }), generationConfig.audioFormat);
                        setNodes((prev) => prev.map((node) => (node.id === audioId ? { ...node, metadata: { ...node.metadata, ...audioMetadata(audio), prompt: effectivePrompt, ...buildAudioGenerationMetadata(generationConfig) } } : node)));
                    } finally {
                        finishGenerationRequest(audioId, controller);
                    }
                    return;
                }

                const isConfigNode = sourceNode?.type === CanvasNodeType.Config;
                const textCount = getGenerationCount(String(sourceNode?.metadata?.textCount || 1));
                const parentConfig = NODE_DEFAULT_SIZE[isConfigNode ? CanvasNodeType.Config : CanvasNodeType.Text];
                const textConfig = NODE_DEFAULT_SIZE[CanvasNodeType.Text];
                const parentPosition = sourceNode?.position || { x: 0, y: 0 };
                const isEmptyTextNode = sourceNode?.type === CanvasNodeType.Text && !sourceTextContent;
                const reuseTextNode = sourceNode?.type === CanvasNodeType.Text && (overwriteExisting || isEmptyTextNode);
                const rootId = reuseTextNode ? nodeId : nanoid();
                const textIds = Array.from({ length: textCount }, () => nanoid());
                const rootNode: CanvasNodeData = {
                    id: rootId,
                    type: CanvasNodeType.Text,
                    title: effectivePrompt.slice(0, 32) || "Generated Text",
                    position: reuseTextNode ? sourceNode.position : { x: parentPosition.x + parentConfig.width + 96, y: parentPosition.y + parentConfig.height / 2 - textConfig.height / 2 },
                    width: reuseTextNode ? sourceNode.width : textConfig.width,
                    height: reuseTextNode ? sourceNode.height : textConfig.height,
                    metadata: {
                        prompt: effectivePrompt,
                        status: NODE_STATUS_LOADING,
                        fontSize: 14,
                        model: generationConfig.model,
                        reasoningEffort: generationConfig.reasoningEffort,
                        textCount,
                        texts: textIds.map((id) => ({ id, status: NODE_STATUS_LOADING, content: "" })),
                        primaryTextId: textIds[0],
                    },
                };
                pendingChildIds = [rootId];
                setNodes((prev) => reuseTextNode
                    ? prev.map((node) => (node.id === nodeId ? { ...node, ...rootNode } : node))
                    : appendPlacedNodes(prev.map((node) => (node.id === nodeId && isConfigNode ? { ...node, metadata: { ...node.metadata, status: NODE_STATUS_LOADING, errorDetails: undefined } } : node)), [rootNode]));
                if (!reuseTextNode) setConnections((prev) => [...prev, { id: nanoid(), fromNodeId: nodeId, toNodeId: rootId }]);
                onCreatedNodes?.([rootId]);
                setSelectedNodeIds(new Set([nodeId]));
                setSelectedConnectionId(null);
                setDialogNodeId(nodeId);

                const controller = rootId === nodeId ? runController : startGenerationRequest(rootId, nodeId, nodeId, runController);
                if (!resolveModelScript(generationConfig, generationConfig.model)) {
                    try {
                        await canvasTasks.run({ requestId, requestFingerprint, nodeId: rootId, originNodeId: nodeId, kind: "text", config: generationConfig, prompt: effectivePrompt, images: generationContext.referenceImages, slotIds: textIds, signal: controller.signal });
                    } finally {
                        if (rootId !== nodeId) finishGenerationRequest(rootId, controller);
                    }
                    return;
                }
                const results = await Promise.all(
                    textIds.map(async (textId): Promise<CanvasNodeText | null> => {
                        let streamed = "";
                        try {
                            const answer = await requestImageQuestion(
                                generationConfig,
                                buildNodeResponseMessages({ ...generationContext, prompt: effectivePrompt }),
                                (text) => {
                                    streamed = text;
                                    setNodes((prev) =>
                                        prev.map((node) =>
                                            node.id === rootId
                                                ? {
                                                      ...node,
                                                      metadata: {
                                                          ...node.metadata,
                                                          ...(node.metadata?.primaryTextId === textId ? { content: text } : {}),
                                                          texts: node.metadata?.texts?.map((item) => (item.id === textId ? { ...item, content: text } : item)),
                                                      },
                                                  }
                                                : node,
                                        ),
                                    );
                                },
                                { signal: controller.signal },
                            );
                            const content = answer || streamed;
                            setNodes((prev) =>
                                prev.map((node) =>
                                    node.id === rootId
                                        ? {
                                              ...node,
                                              metadata: {
                                                  ...node.metadata,
                                                  ...(node.metadata?.primaryTextId === textId ? { content } : {}),
                                                  texts: node.metadata?.texts?.map((item) => (item.id === textId ? { ...item, content, status: NODE_STATUS_SUCCESS } : item)),
                                              },
                                          }
                                        : node,
                                ),
                            );
                            return { id: textId, status: NODE_STATUS_SUCCESS, content } satisfies CanvasNodeText;
                        } catch (error) {
                            if (isGenerationCanceled(error)) return null;
                            const errorDetails = error instanceof Error ? error.message : t("canvas.projectPage.generationFailed");
                            setNodes((prev) => prev.map((node) => (node.id === rootId ? { ...node, metadata: { ...node.metadata, texts: node.metadata?.texts?.map((item) => (item.id === textId ? { ...item, status: NODE_STATUS_ERROR, errorDetails } : item)) } } : node)));
                            return { id: textId, status: NODE_STATUS_ERROR, content: "", errorDetails } satisfies CanvasNodeText;
                        }
                    }),
                );
                if (rootId !== nodeId) finishGenerationRequest(rootId, controller);
                if (controller.signal.aborted) return;
                const completedTexts = results.flatMap((item) => (item?.status === NODE_STATUS_SUCCESS ? [item] : []));
                const failedTexts = results.filter((item) => item?.status === NODE_STATUS_ERROR);
                const firstText = completedTexts[0];
                if (completedTexts.length <= 1) setExpandedBatchNodeIds((current) => new Set([...current].filter((id) => id !== rootId)));
                if (failedTexts.length) message.error(firstText ? t("canvas.projectPage.partialTextFailed") : failedTexts[0]?.errorDetails || t("canvas.projectPage.generationFailed"));
                setNodes((prev) =>
                    prev.map((node) => {
                        if (node.id === rootId) {
                            const primaryText = completedTexts.find((text) => text.id === node.metadata?.primaryTextId) || firstText;
                            return {
                                ...node,
                                metadata: {
                                    ...node.metadata,
                                    content: primaryText?.content || "",
                                    texts: completedTexts,
                                    primaryTextId: primaryText?.id,
                                    status: primaryText ? NODE_STATUS_SUCCESS : NODE_STATUS_ERROR,
                                    errorDetails: primaryText ? undefined : t("canvas.projectPage.generationFailed"),
                                },
                            };
                        }
                        return node.id === nodeId && isConfigNode ? { ...node, metadata: { ...node.metadata, status: firstText ? NODE_STATUS_SUCCESS : NODE_STATUS_ERROR, errorDetails: firstText ? undefined : t("canvas.projectPage.generationFailed") } } : node;
                    }),
                );
            } catch (error) {
                if (isGenerationCanceled(error)) return;
                const errorDetails = error instanceof Error ? error.message : t("canvas.projectPage.generationFailed");
                message.error(errorDetails);
                setNodes((prev) =>
                    prev.map((node) =>
                        node.id === nodeId || pendingChildIds.includes(node.id)
                            ? node.id === nodeId && !markSourceStatus
                                ? node
                                : {
                                      ...node,
                                      metadata: {
                                          ...node.metadata,
                                          status: NODE_STATUS_ERROR,
                                          errorDetails,
                                          ...(isVideoTaskFailed(error) && node.type === CanvasNodeType.Video ? { videoTaskId: undefined } : {}),
                                      },
                                  }
                            : node,
                    ),
                );
            } finally {
                finishGenerationRequest(nodeId, runController);
                setRunningNodeId(null);
            }
        },
        [canvasTasks.run, canvasTasks.recover, completeVideoNodeTask, effectiveConfig, finishGenerationRequest, isAiConfigReady, message, openConfigDialog, startGenerationRequest, t],
    );
    useEffect(() => {
        generateNodeRef.current = handleGenerateNode;
    }, [handleGenerateNode]);

    const handleRetryNode = useCallback(
        async (node: CanvasNodeData, imageId?: string) => {
            const binding = node.metadata?.generationTask;
            if (binding && (!binding.status || ["queued", "submitting", "running", "archiving", "needs_attention"].includes(binding.status))) { await canvasTasks.recover(node); return; }
            if (hasResumableVideoTask(node)) {
                await pollVideoNodeTask(node);
                return;
            }
            const sourceNode = findRetrySourceNode(node.id, nodesRef.current, connectionsRef.current) || node;
            const savedImageMetadata = node.type === CanvasNodeType.Image ? node.metadata : undefined;
            const hasSavedImageMetadata = Boolean(savedImageMetadata?.generationType);
            const baseGenerationConfig =
                hasSavedImageMetadata && savedImageMetadata
                    ? {
                          ...effectiveConfig,
                          model: savedImageMetadata.model || effectiveConfig.imageModel || effectiveConfig.model,
                          quality: savedImageMetadata.quality || effectiveConfig.quality,
                          size: savedImageMetadata.size || effectiveConfig.size,
                          background: savedImageMetadata.background ?? effectiveConfig.background,
                          count: "1",
                      }
                    : { ...buildGenerationConfig(effectiveConfig, node.type === CanvasNodeType.Text || node.type === CanvasNodeType.Audio ? node : sourceNode, node.type === CanvasNodeType.Text ? "text" : node.type === CanvasNodeType.Video ? "video" : node.type === CanvasNodeType.Audio ? "audio" : "image"), count: "1" };
            const generationConfig = canvasTaskRetryConfig(baseGenerationConfig, binding);
            if (!isAiConfigReady(generationConfig, generationConfig.model)) {
                openConfigDialog(true);
                return;
            }

            setRunningNodeId(node.id);
            const controller = startGenerationRequest(node.id, sourceNode.id, node.id);
            try {
                const savedRetry = binding && (node.type === CanvasNodeType.Text || node.type === CanvasNodeType.Audio) && !resolveModelScript(generationConfig, generationConfig.model) ? savedCanvasTaskRetry(binding, node.metadata?.prompt || "") : null;
                if (savedRetry) {
                    const { prompt, images } = savedRetry;
                    if (!prompt) { message.warning(t("canvas.projectPage.retryPromptMissing")); return; }
                    setNodes((prev) => prev.map((item) => item.id === node.id ? { ...item, metadata: { ...item.metadata, status: NODE_STATUS_LOADING, errorDetails: undefined } } : item));
                    await canvasTasks.run({ nodeId: node.id, originNodeId: sourceNode.id, kind: node.type === CanvasNodeType.Text ? "text" : "audio", config: generationConfig, prompt, images, slotIds: node.type === CanvasNodeType.Text && node.metadata?.texts?.length ? node.metadata.texts.map((text) => text.id) : undefined, signal: controller.signal });
                    return;
                }
                const context = hasSavedImageMetadata ? null : await hydrateNodeGenerationContext(buildNodeGenerationContext(sourceNode.id, nodesRef.current, connectionsRef.current, sourceNode.metadata?.composerContent || sourceNode.metadata?.prompt || node.metadata?.prompt || ""));
                const prompt = (savedImageMetadata?.prompt || (binding && (node.type === CanvasNodeType.Text || node.type === CanvasNodeType.Audio) ? node.metadata?.prompt : undefined) || context?.prompt || "").trim();
                if (!prompt) {
                    message.warning(t("canvas.projectPage.retryPromptMissing"));
                    return;
                }
                const generationType = savedImageMetadata?.generationType;
                const useReferenceImages = generationType ? generationType === "edit" : Boolean(context?.referenceImages.length);
                const submittedReferences = node.type === CanvasNodeType.Image ? binding?.references?.filter(({ kind }) => kind === "image") : undefined;
                const retryReferenceImages = submittedReferences?.length ? submittedReferences.map(({ storageKey, name, mimeType }) => ({ id: storageKey, name: name || "reference.png", type: mimeType || "image/png", dataUrl: "", storageKey }))
                    : hasSavedImageMetadata && savedImageMetadata ? await resolveMetadataReferences(savedImageMetadata) : useReferenceImages ? (context?.referenceImages.length ? context.referenceImages : sourceNodeReferenceImages(sourceNode)) : [];
                if (controller.signal.aborted) return;
                if (useReferenceImages && !retryReferenceImages) {
                    message.error(t("canvas.projectPage.referenceMissing"));
                    setNodes((prev) => prev.map((item) => (item.id === node.id ? { ...item, metadata: { ...item.metadata, status: item.metadata?.content ? NODE_STATUS_SUCCESS : NODE_STATUS_ERROR, errorDetails: item.metadata?.content ? undefined : t("canvas.projectPage.referenceMissing"), images: item.metadata?.images?.map((image) => (image.id === imageId ? { ...image, status: NODE_STATUS_ERROR, errorDetails: t("canvas.projectPage.referenceMissing") } : image)) } } : item)));
                    return;
                }
                const retryImages = retryReferenceImages || [];
                setNodes((prev) => prev.map((item) => (item.id === node.id ? { ...item, metadata: { ...item.metadata, status: NODE_STATUS_LOADING, errorDetails: undefined, images: item.metadata?.images?.map((image) => (image.id === imageId ? { ...image, status: NODE_STATUS_LOADING, errorDetails: undefined } : image)) } } : item)));

                if (node.type === CanvasNodeType.Text) {
                    if (!context) return;
                    if (!resolveModelScript(generationConfig, generationConfig.model)) {
                        const images: ReferenceImage[] = binding?.references ? binding.references.filter((reference) => reference.kind === "image").map((reference) => ({ id: reference.storageKey, name: reference.name || "reference.png", type: reference.mimeType || "image/png", dataUrl: "", storageKey: reference.storageKey })) : context.referenceImages;
                        await canvasTasks.run({ nodeId: node.id, originNodeId: sourceNode.id, kind: "text", config: generationConfig, prompt, images, slotIds: node.metadata?.texts?.length ? node.metadata.texts.map((text) => text.id) : [nanoid()], signal: controller.signal });
                        return;
                    }
                    setNodes((items) => items.map((item) => item.id === node.id ? { ...item, metadata: { ...item.metadata, generationTask: undefined } } : item));
                    let streamed = "";
                    const answer = await requestImageQuestion(
                        generationConfig,
                        buildNodeResponseMessages({ ...context, prompt }),
                        (text) => {
                            streamed = text;
                            setNodes((prev) => prev.map((item) => (item.id === node.id ? { ...item, type: CanvasNodeType.Text, metadata: { ...item.metadata, content: text, status: NODE_STATUS_LOADING } } : item)));
                        },
                        { signal: controller.signal },
                    );
                    setNodes((prev) => prev.map((item) => (item.id === node.id ? { ...item, type: CanvasNodeType.Text, metadata: { ...item.metadata, content: answer || streamed, prompt, status: NODE_STATUS_SUCCESS } } : item)));
                    return;
                }
                if (node.type === CanvasNodeType.Video) {
                    await completeVideoNodeTask(node.id, generationConfig, prompt, retryImages, controller.signal, {
                        size: generationConfig.size,
                        seconds: generationConfig.videoSeconds,
                        vquality: generationConfig.vquality,
                        generateAudio: generationConfig.videoGenerateAudio,
                        watermark: generationConfig.videoWatermark,
                        videoMode: generationConfig.videoMode,
                    }, context?.referenceVideos || [], context?.referenceAudios || []);
                    return;
                }
                if (node.type === CanvasNodeType.Audio) {
                    if (!resolveModelScript(generationConfig, generationConfig.model)) {
                        await canvasTasks.run({ nodeId: node.id, originNodeId: sourceNode.id, kind: "audio", config: generationConfig, prompt, signal: controller.signal });
                        return;
                    }
                    setNodes((items) => items.map((item) => item.id === node.id ? { ...item, metadata: { ...item.metadata, generationTask: undefined } } : item));
                    const audio = await storeGeneratedAudio(await requestAudioGeneration(generationConfig, prompt, { signal: controller.signal }), generationConfig.audioFormat);
                    setNodes((prev) => prev.map((item) => (item.id === node.id ? { ...item, metadata: { ...item.metadata, ...audioMetadata(audio), prompt, ...buildAudioGenerationMetadata(generationConfig) } } : item)));
                    return;
                }

                if (!resolveModelScript(generationConfig, generationConfig.model)) {
                    await canvasTasks.run({ nodeId: node.id, originNodeId: sourceNode.id, kind: "image", config: generationConfig, prompt, images: retryImages, slotIds: [imageId || node.metadata?.primaryImageId || node.metadata?.images?.[0]?.id || nanoid()], preservePrimary: Boolean(imageId), signal: controller.signal });
                    return;
                }
                setNodes((items) => items.map((item) => item.id === node.id ? { ...item, metadata: { ...item.metadata, generationTask: undefined } } : item));
                const image = useReferenceImages
                    ? await requestEdit({ ...generationConfig, count: "1" }, prompt, retryImages, { signal: controller.signal }).then((items) => items[0])
                    : await requestGeneration({ ...generationConfig, count: "1" }, prompt, { signal: controller.signal }).then((items) => items[0]);
                const uploadedImage = await uploadImage(image.dataUrl, { signal: controller.signal });
                const imageConfig = NODE_DEFAULT_SIZE[CanvasNodeType.Image];
                const retryImage: CanvasNodeImage = {
                    id: imageId || node.metadata?.primaryImageId || nanoid(),
                    status: NODE_STATUS_SUCCESS,
                    content: uploadedImage.url,
                    storageKey: uploadedImage.storageKey,
                    naturalWidth: uploadedImage.width,
                    naturalHeight: uploadedImage.height,
                    bytes: uploadedImage.bytes,
                    mimeType: uploadedImage.mimeType,
                };
                const generationMetadata = savedImageMetadata?.generationType
                    ? {
                          generationType: savedImageMetadata.generationType,
                          model: generationConfig.model,
                          size: generationConfig.size,
                          quality: generationConfig.quality,
                          ...(generationConfig.background ? { background: generationConfig.background } : {}),
                          count: savedImageMetadata.count || 1,
                          references: savedImageMetadata.references,
                      }
                    : buildImageGenerationMetadata(useReferenceImages ? "edit" : "generation", generationConfig, 1, retryImages);
                setNodes((prev) =>
                    updatePlacedMediaNode(prev, node.id, (item) => {
                        const makePrimary = !imageId || !item.metadata?.content;
                        const edge = imageId ? Math.max(item.width, item.height) : 0;
                        const imageSize = imageId && item.metadata?.freeResize ? { width: item.width, height: item.height } : imageId ? fitNodeSize(uploadedImage.width, uploadedImage.height, edge, edge) : fitNodeSize(uploadedImage.width, uploadedImage.height, imageConfig.width, imageConfig.height);
                        return {
                            ...item,
                            type: CanvasNodeType.Image,
                            ...(makePrimary ? { width: imageSize.width, height: imageSize.height, ...(imageId ? { position: { x: item.position.x + item.width / 2 - imageSize.width / 2, y: item.position.y + item.height / 2 - imageSize.height / 2 } } : {}) } : {}),
                            metadata: {
                                ...item.metadata,
                                ...(makePrimary ? imageMetadata(uploadedImage) : { status: NODE_STATUS_SUCCESS }),
                                images: item.metadata?.images?.map((current) => (current.id === retryImage.id ? retryImage : current)),
                                primaryImageId: makePrimary ? retryImage.id : item.metadata?.primaryImageId,
                                prompt,
                                ...generationMetadata,
                            },
                        };
                    }),
                );
            } catch (error) {
                if (isGenerationCanceled(error)) return;
                const errorDetails = error instanceof Error ? error.message : t("canvas.projectPage.generationFailed");
                message.error(errorDetails);
                setNodes((prev) =>
                    prev.map((item) =>
                        item.id === node.id
                            ? {
                                  ...item,
                                  metadata: {
                                      ...item.metadata,
                                      status: item.metadata?.content ? NODE_STATUS_SUCCESS : NODE_STATUS_ERROR,
                                      errorDetails: item.metadata?.content ? undefined : errorDetails,
                                      images: item.metadata?.images?.map((image) => (image.id === imageId ? { ...image, status: NODE_STATUS_ERROR, errorDetails } : image)),
                                      ...(isVideoTaskFailed(error) && item.type === CanvasNodeType.Video ? { videoTaskId: undefined } : {}),
                                  },
                              }
                            : item,
                    ),
                );
            } finally {
                finishGenerationRequest(node.id, controller);
                setRunningNodeId(null);
            }
        },
        [canvasTasks.run, canvasTasks.recover, completeVideoNodeTask, effectiveConfig, finishGenerationRequest, isAiConfigReady, message, openConfigDialog, pollVideoNodeTask, startGenerationRequest, t],
    );

    const deleteBatchImage = useCallback((nodeId: string, imageId: string) => {
        const node = nodesRef.current.find((item) => item.id === nodeId);
        if ((node?.metadata?.images?.length || 0) <= 2) setExpandedBatchNodeIds((current) => new Set([...current].filter((id) => id !== nodeId)));
        setNodes((prev) =>
            prev.map((item) => {
                if (item.id !== nodeId) return item;
                const images = item.metadata?.images?.filter((image) => image.id !== imageId) || [];
                return { ...item, metadata: { ...item.metadata, images, count: images.length, primaryImageId: item.metadata?.primaryImageId === imageId ? images[0]?.id : item.metadata?.primaryImageId } };
            }),
        );
    }, []);

    const retryBatchImage = useCallback((node: CanvasNodeData, imageId: string) => void handleRetryNode(node, imageId), [handleRetryNode]);

    const generateImageFromResource = useCallback(
        (node: CanvasNodeData) => {
            const isText = node.type === CanvasNodeType.Text;
            const prompt = isText ? (node.metadata?.content || node.metadata?.prompt || "").trim() : "";
            if (isText && !prompt) {
                message.warning(t("canvas.projectPage.emptyTextImage"));
                return;
            }
            const sourceNode = nodesRef.current.find((item) => item.id === node.id);
            if (!sourceNode) return;
            const nodeSize = getNodeSpec(CanvasNodeType.Config);
            const configNode = createCanvasNode(
                CanvasNodeType.Config,
                {
                    x: sourceNode.position.x + sourceNode.width + 96 + nodeSize.width / 2,
                    y: sourceNode.position.y + sourceNode.height / 2,
                },
                {
                    prompt: "",
                    composerContent: isText ? undefined : `@[node:${sourceNode.id}] `,
                    model: effectiveConfig.imageModel || effectiveConfig.model,
                    size: effectiveConfig.size,
                    count: getGenerationCount(effectiveConfig.canvasImageCount || effectiveConfig.count),
                },
            );
            const connection = { id: nanoid(), fromNodeId: sourceNode.id, toNodeId: configNode.id };
            const nextNodes = appendPlacedNodes(isText ? nodesRef.current.map((item) => (item.id === sourceNode.id ? { ...item, metadata: { ...item.metadata, content: prompt, prompt, status: NODE_STATUS_SUCCESS } } : item)) : nodesRef.current, [configNode]);
            const nextConnections = [...connectionsRef.current, connection];
            nodesRef.current = nextNodes;
            connectionsRef.current = nextConnections;
            setNodes(nextNodes);
            setConnections(nextConnections);
            setSelectedNodeIds(new Set([configNode.id]));
            setSelectedConnectionId(null);
            setDialogNodeId(configNode.id);
        },
        [effectiveConfig.canvasImageCount, effectiveConfig.count, effectiveConfig.imageModel, effectiveConfig.model, effectiveConfig.size, message, t],
    );

    const insertAssistantImage = useCallback(
        async (image: CanvasAssistantImage) => {
            const storedImage = image.storageKey ? { url: image.dataUrl, storageKey: image.storageKey, width: 1, height: 1, bytes: 0, mimeType: "image/png" } : await uploadImage(image.dataUrl);
            await ensureImagePreview(storedImage.storageKey);
            const meta = storedImage.width === 1 && storedImage.height === 1 ? await readImageMeta(storedImage.url) : storedImage;
            const config = fitNodeSize(meta.width, meta.height);
            const center = getCanvasCenter();
            const id = `image-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
            const node: CanvasNodeData = {
                id,
                type: CanvasNodeType.Image,
                title: image.prompt.slice(0, 32) || "Generated Image",
                position: { x: center.x - config.width / 2, y: center.y - config.height / 2 },
                width: config.width,
                height: config.height,
                metadata: { ...imageMetadata({ ...storedImage, width: meta.width, height: meta.height }), prompt: image.prompt },
            };

            setNodes((prev) => [...prev, node]);
            setSelectedNodeIds(new Set([id]));
            setSelectedConnectionId(null);
            setDialogNodeId(id);
        },
        [getCanvasCenter],
    );

    const insertAssistantText = useCallback(
        (text: string, title?: string) => {
            const center = getCanvasCenter();
            const node = {
                ...createCanvasNode(CanvasNodeType.Text, center, { content: text, status: NODE_STATUS_SUCCESS }),
                title: title || text.slice(0, 32) || "Assistant Text",
            };

            setNodes((prev) => [...prev, node]);
            setSelectedNodeIds(new Set([node.id]));
            setSelectedConnectionId(null);
        },
        [getCanvasCenter],
    );

    const handleAssetInsert = useCallback(
        (payload: InsertAssetPayload) => {
            if (payload.kind === "text") {
                insertAssistantText(payload.content, payload.title);
            } else if (payload.kind === "video") {
                const spec = NODE_DEFAULT_SIZE[CanvasNodeType.Video];
                const center = getCanvasCenter();
                const id = `video-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
                const nextSize = fitNodeSize(payload.width || spec.width, payload.height || spec.height, VIDEO_NODE_MAX_WIDTH, VIDEO_NODE_MAX_HEIGHT);
                setNodes((prev) => [
                    ...prev,
                    {
                        id,
                        type: CanvasNodeType.Video,
                        title: payload.title,
                        position: { x: center.x - nextSize.width / 2, y: center.y - nextSize.height / 2 },
                        width: nextSize.width,
                        height: nextSize.height,
                        metadata: { content: payload.url, storageKey: payload.storageKey, status: NODE_STATUS_SUCCESS, naturalWidth: payload.width, naturalHeight: payload.height },
                    },
                ]);
                setSelectedNodeIds(new Set([id]));
            } else if (payload.kind === "palette" || payload.kind === "material") {
                const node = payload.kind === "palette" ? createCanvasNode(CanvasNodeType.Palette, getCanvasCenter(), { palette: payload.data })
                    : createCanvasNode(CanvasNodeType.Material, getCanvasCenter(), { content: payload.data.dataUrl, storageKey: payload.data.storageKey, naturalWidth: payload.data.width, naturalHeight: payload.data.height, bytes: payload.data.bytes, mimeType: payload.data.mimeType, status: "success", material: { ...payload.data.material, sourceAssetId: payload.assetId } });
                setNodes((previous) => appendPlacedNodes(previous, [{ ...node, title: payload.title }]));
                setSelectedNodeIds(new Set([node.id]));
                setSelectedConnectionId(null);
                setDialogNodeId(node.id);
            } else {
                insertAssistantImage({ id: `asset-${Date.now()}`, prompt: payload.title, dataUrl: payload.dataUrl, storageKey: payload.storageKey });
            }
            setAssetPickerOpen(false);
        },
        [getCanvasCenter, insertAssistantImage, insertAssistantText],
    );

    // Memoize every callback and render function passed to CanvasNode.
    // CanvasNode uses React.memo, but new prop references would invalidate it on every render and rerender every node
    // during click, hover, or viewport changes, which is especially expensive for Markdown. These useCallback values
    // and their memoized map/handler dependencies remain stable during interaction, so unchanged nodes do not rerender.
    const handleNodeHoverStart = useCallback((nodeId: string) => {
        if (nodeDraggingRef.current) return;
        setHoveredNodeId(nodeId);
    }, []);
    const handleNodeHoverEnd = useCallback((nodeId: string) => {
        setHoveredNodeId((current) => (current === nodeId ? null : current));
    }, []);
    const handleNodeViewImage = useCallback((node: CanvasNodeData, imageId?: string) => {
        setPreviewNodeId(node.id);
        setPreviewImageId(imageId || null);
    }, []);
    const handleNodeRetry = useCallback(
        (node: CanvasNodeData) => {
            if (node.type === CanvasNodeType.Text && (node.metadata?.textCount || 1) > 1) {
                void generateNodeRef.current?.(node.id, "text", node.metadata?.prompt || "");
                return;
            }
            void handleRetryNode(node);
        },
        [handleRetryNode],
    );
    const handleNodeContextMenu = useCallback((event: ReactMouseEvent, nodeId: string) => {
        event.preventDefault();
        event.stopPropagation();
        setSelectedNodeIds((current) => (current.has(nodeId) ? current : new Set([nodeId])));
        setSelectedConnectionId(null);
        setContextMenu({ type: "node", x: event.clientX, y: event.clientY, nodeId });
    }, []);

    const handleConnectionSelect = useCallback((connectionId: string) => {
        setSelectedConnectionId(connectionId);
        setSelectedNodeIds(new Set());
        setContextMenu(null);
    }, []);
    const handleConnectionContextMenu = useCallback((event: ReactMouseEvent, connectionId: string) => {
        setSelectedConnectionId(connectionId);
        setSelectedNodeIds(new Set());
        setContextMenu({ type: "connection", x: event.clientX, y: event.clientY, connectionId });
    }, []);
    const handleViewportChange = useCallback((next: ViewportTransform) => {
        setViewport(next);
        setContextMenu(null);
    }, []);
    const handlePanStart = useCallback(() => {
        if (focusAnimRef.current !== null) {
            cancelAnimationFrame(focusAnimRef.current);
            focusAnimRef.current = null;
        }
        setContextMenu(null);
    }, []);
    const toggleMiniMap = useCallback(() => setIsMiniMapOpen((value) => !value), []);

    const materialTints = useMemo(() => new Map(resourceNodes.flatMap((node) => {
        if (node.type !== CanvasNodeType.Material) return [];
        const tint = resolveEffectiveMaterialTint(node, resourceNodes, connections);
        return tint ? [[node.id, tint] as const] : [];
    })), [resourceNodes, connections]);

    const renderNodePanel = useCallback(
        (panelNode: CanvasNodeData) =>
            getNodeDefinition(panelNode.type)?.Panel ? (
                renderPluginPanel(panelNode)
            ) : panelNode.type === CanvasNodeType.Palette && panelNode.metadata?.palette ? (
                <CanvasPalettePanel key={panelNode.id} palette={panelNode.metadata.palette} onChange={(palette) => handleConfigNodeChange(panelNode.id, { palette })} onClose={() => setDialogNodeId(null)} />
            ) : panelNode.type === CanvasNodeType.Material && panelNode.metadata?.material ? (
                <CanvasMaterialPanel key={panelNode.id} material={panelNode.metadata.material} effectiveTint={materialTints.get(panelNode.id)} hasTexture={Boolean(panelNode.metadata.content || panelNode.metadata.storageKey)} onChange={(material) => handleConfigNodeChange(panelNode.id, { material })} onTextureChange={(patch, sourceId, material) => handleMaterialTextureChange(panelNode.id, patch, sourceId, material)} onClose={() => setDialogNodeId(null)} />
            ) : panelNode.type === CanvasNodeType.Config ? (
                <CanvasConfigComposer
                    nodeId={panelNode.id}
                    nodes={nodes}
                    value={panelNode.metadata?.composerContent ?? panelNode.metadata?.prompt ?? ""}
                    inputs={configInputsById.get(panelNode.id) || []}
                    connectedNodes={connectedNodesByNodeId.get(panelNode.id) || []}
                    materialTints={materialTints}
                    onChange={(composerContent) => handleConfigNodeChange(panelNode.id, { composerContent })}
                    onClose={() => setDialogNodeId(null)}
                    onDisconnectReference={disconnectNodeReference}
                    onStartReferenceSelection={startNodeReferenceSelection}
                />
            ) : (
                <CanvasNodePromptPanel
                    node={panelNode}
                    nodes={nodes}
                    isRunning={runningNodeId === panelNode.id}
                    mentionReferences={mentionReferencesByNodeId.get(panelNode.id) || EMPTY_REFERENCES}
                    connectedNodes={connectedNodesByNodeId.get(panelNode.id) || []}
                    materialTints={materialTints}
                    onPromptChange={handleNodePromptChange}
                    onConfigChange={handleConfigNodeChange}
                    onGenerate={handleGenerateNode}
                    onStop={confirmStopGeneration}
                    onDisconnectReference={disconnectNodeReference}
                    onStartReferenceSelection={startNodeReferenceSelection}
                    modeOverride={getNodeDefinition(panelNode.type)?.useBuiltinPanel?.mode}
                    onImageSettingsOpenChange={(open) => {
                        setNodeImageSettingsOpen(open);
                        if (open) setToolbarNodeId(null);
                    }}
                />
            ),
        [configInputsById, confirmStopGeneration, connectedNodesByNodeId, disconnectNodeReference, handleConfigNodeChange, handleGenerateNode, handleMaterialTextureChange, handleNodePromptChange, materialTints, mentionReferencesByNodeId, nodes, renderPluginPanel, runningNodeId, startNodeReferenceSelection],
    );

    const renderNodeContentPanel = useCallback(
        (contentNode: CanvasNodeData) => (
            <CanvasConfigNodePanel
                node={contentNode}
                isRunning={runningNodeId === contentNode.id}
                inputSummary={getInputSummary(configInputsById.get(contentNode.id) || [])}
                onConfigChange={handleConfigNodeChange}
                onComposerToggle={() => setDialogNodeId((current) => (current === contentNode.id ? null : contentNode.id))}
                onStop={confirmStopGeneration}
                onGenerate={(nodeId) => {
                    const target = nodesRef.current.find((item) => item.id === nodeId);
                    void handleGenerateNode(nodeId, target?.metadata?.generationMode || "image", target?.metadata?.composerContent ?? target?.metadata?.prompt ?? "");
                }}
            />
        ),
        [configInputsById, confirmStopGeneration, handleConfigNodeChange, handleGenerateNode, runningNodeId],
    );

    const topBar = useMemo(() => (
        <CanvasTopBar
            title={currentProject?.title || t("canvas.projectPage.untitledCanvas")}
            titleDraft={titleDraft}
            isTitleEditing={titleEditing}
            onTitleDraftChange={setTitleDraft}
            onStartTitleEditing={startTitleEditing}
            onFinishTitleEditing={finishTitleEditing}
            onCancelTitleEditing={() => setTitleEditing(false)}
            canUndo={historyState.canUndo}
            canRedo={historyState.canRedo}
            onHome={() => navigate("/")}
            onProjects={() => navigate(currentProject?.folderId ? `/canvas?folder=${encodeURIComponent(currentProject.folderId)}` : "/canvas")}
            onCreateProject={createAndOpenProject}
            onDeleteProject={deleteCurrentProject}
            onExportProject={exportCurrentProject}
            onSaveTemplate={() => saveTemplateSnapshot()}
            onSaveSelectionTemplate={selectedNodeIds.size ? () => saveTemplateSnapshot([...selectedNodeIdsRef.current]) : undefined}
            onUpdateTemplate={() => saveTemplateSnapshot(undefined, true)}
            onInsertTemplate={() => setInsertTemplateOpen(true)}
            onImportImage={() => handleUploadRequest()}
            onOpenPlugins={() => setPluginManagerOpen(true)}
            onUndo={undoCanvas}
            onRedo={redoCanvas}
            onAutoLayout={() => arrangeCanvas()}
            canAutoLayout={nodes.length > 1 && !isNodeDragging && !isNodeResizing}
            agentOpen={agentPanelOpen}
            compactAgentStatus={{ connected: localAgentConnected, enabled: localAgentEnabled, activity: localAgentActivity, engine: localAgentEngine }}
            onToggleAgent={toggleAgentPanel}
            onOpenChannelAssistant={() => setChannelAssistantOpen(true)}
        />
    ), [currentProject, t, titleDraft, titleEditing, startTitleEditing, finishTitleEditing, historyState.canUndo, historyState.canRedo, navigate, createAndOpenProject, deleteCurrentProject, exportCurrentProject, saveTemplateSnapshot, selectedNodeIds.size, handleUploadRequest, undoCanvas, redoCanvas, arrangeCanvas, nodes.length, isNodeDragging, isNodeResizing, agentPanelOpen, localAgentConnected, localAgentEnabled, localAgentActivity, localAgentEngine, toggleAgentPanel]);

    const bottomToolbar = useMemo(() => (
        <CanvasToolbar
            selectedCount={selectedNodeIds.size}
            compact={size.width < 768}
            canvasTool={canvasTool}
            onFocusSelected={focusSelectedNode}
            canUndo={historyState.canUndo}
            canRedo={historyState.canRedo}
            backgroundMode={backgroundMode}
            showImageInfo={showImageInfo}
            onAddImage={() => createNode(CanvasNodeType.Image)}
            onAddVideo={() => createNode(CanvasNodeType.Video)}
            onAddAudio={() => createNode(CanvasNodeType.Audio)}
            onAddText={() => createNode(CanvasNodeType.Text)}
            onAddConfig={() => createNode(CanvasNodeType.Config)}
            onAddGroup={() => createNode(CanvasNodeType.Group)}
            onAddExtensionNode={(type) => createNode(type)}
            onUndo={undoCanvas}
            onRedo={redoCanvas}
            onUpload={() => handleUploadRequest()}
            onDelete={() => deleteNodes(new Set(selectedNodeIdsRef.current))}
            onClear={() => setClearConfirmOpen(true)}
            onCanvasToolChange={setCanvasTool}
            onBackgroundModeChange={setBackgroundMode}
            onShowImageInfoChange={setShowImageInfo}
            onReversePrompt={openSelectedImageReversePrompt}
        />
    ), [selectedNodeIds.size, size.width, canvasTool, focusSelectedNode, historyState.canUndo, historyState.canRedo, backgroundMode, showImageInfo, createNode, undoCanvas, redoCanvas, handleUploadRequest, deleteNodes, openSelectedImageReversePrompt]);

    const visibleToolbarNode = showSelectionToolbar || isNodeDragging || isNodeResizing || nodeImageSettingsOpen || Boolean(referencePickerNodeId) || expandedBatchNodeIds.has(toolbarNode?.id || "") ? null : toolbarNode;
    const toolbarScale = visibleToolbarNode && getNodeDefinition(visibleToolbarNode.type)?.toolbar ? viewport.k : 1;
    const nodeHoverToolbar = useMemo(() => (
        <CanvasNodeHoverToolbar
            node={visibleToolbarNode}
            extraTools={visibleToolbarNode ? buildNodeToolbarItems(visibleToolbarNode, toolbarScale) : undefined}
            onKeep={keepNodeToolbar}
            onLeave={hideNodeToolbar}
            onInfo={(node) => setInfoNodeId(node.id)}
            onDecreaseFont={(node) => handleFontSizeChange(node.id, Math.max(10, (node.metadata?.fontSize || 14) - 2))}
            onIncreaseFont={(node) => handleFontSizeChange(node.id, Math.min(32, (node.metadata?.fontSize || 14) + 2))}
            onToggleDialog={(node) => setDialogNodeId((current) => (current === node.id ? null : node.id))}
            onGenerateImage={generateImageFromResource}
            onExtractPalette={(node) => void extractNodePalette(node)}
            onUpload={(node) => handleUploadRequest(node.id)}
            onDownload={downloadNodeImage}
            onSaveAsset={(node) => void saveNodeAsset(node)}
            onSavePrompt={(node) => {
                const prompt = node.metadata?.composerContent?.trim() || node.metadata?.prompt?.trim() || (node.type === CanvasNodeType.Text ? node.metadata?.content?.trim() : "") || "";
                setSavePromptDraft({ title: prompt.split(/\r?\n/)[0].slice(0, 32), prompt });
            }}
            onMaskEdit={(node) => setMaskEditNodeId(node.id)}
            onCrop={(node) => setCropNodeId(node.id)}
            onSplit={(node) => setSplitNodeId(node.id)}
            onUpscale={(node) => setUpscaleNodeId(node.id)}
            onSuperResolve={(node) => setSuperResolveNodeId(node.id)}
            onAngle={(node) => setAngleNodeId(node.id)}
            onViewImage={handleNodeViewImage}
            onReversePrompt={openImageReversePrompt}
            onRetry={(node) => void handleRetryNode(node)}
            onToggleFreeResize={(node) => toggleNodeFreeResize(node.id)}
            onDelete={(node) => deleteNodes(new Set([node.id]))}
            onUngroup={(node) => ungroupSelection(new Set([node.id]))}
        />
    ), [visibleToolbarNode, toolbarScale, nodeRegistryVersion, buildNodeToolbarItems, keepNodeToolbar, hideNodeToolbar, handleFontSizeChange, generateImageFromResource, extractNodePalette, handleUploadRequest, downloadNodeImage, saveNodeAsset, handleNodeViewImage, openImageReversePrompt, handleRetryNode, toggleNodeFreeResize, deleteNodes, ungroupSelection]);

    const dialogNode = dialogNodeId ? nodeById.get(dialogNodeId) : undefined;
    const fullscreenPluginNode = dialogNode && getNodeDefinition(dialogNode.type)?.panelPresentation === "fullscreen" ? dialogNode : undefined;
    const activeRenderNodePanel = dialogNodeId && !fullscreenPluginNode ? renderNodePanel : undefined;
    const activeSelectNodeReference = referencePickerNodeId ? selectNodeReference : undefined;
    const draggedNodeIds = dragRef.current.movedIds;
    // Preserve unchanged JSX as well as component renders during single-node movement.
    const renderCanvasNode = useMemo(() => {
        const elements = new WeakMap<CanvasNodeData, ReactNode>();
        return (node: CanvasNodeData) => {
            let element = elements.get(node);
            if (!element) {
                element = (
                    <CanvasNode
                        key={node.id}
                        data={node}
                        tint={materialTints.get(node.id)}
                        onMaterialTextureChange={node.type === CanvasNodeType.Material ? handleMaterialTextureChange : undefined}
                        scale={viewport.k}
                        isSelected={selectedNodeIds.has(node.id)}
                        isDragging={isNodeDragging && draggedNodeIds.has(node.id)}
                        isRelated={relatedHighlight.nodeIds.has(node.id)}
                        isFocusRelated={activeNodeId === node.id}
                        isConnectionTarget={connectionTargetNodeId === node.id}
                        isConnecting={Boolean(connectingParams)}
                        referenceSelectionState={!referencePickerNodeId ? undefined : node.id === referencePickerNodeId ? "target" : referenceConnectedNodeIds.has(node.id) || !isCanvasReferenceNode(node, resourceNodes) ? "disabled" : "available"}
                        showPanel={!showSelectionToolbar && !isNodeResizing && dialogNodeId === node.id && !selectionBox && !getNodeDefinition(node.type)?.hidePanel && getNodeDefinition(node.type)?.panelPresentation !== "fullscreen"}
                        groupChildCount={resourceNodesByGroup.get(node.id)?.length || 0}
                        isGroupDropTarget={dropTargetGroupId === node.id}
                        batchExpanded={expandedBatchNodeIds.has(node.id)}
                        showImageInfo={showImageInfo}
                        mentionReferences={mentionReferencesByNodeId.get(node.id) || EMPTY_REFERENCES}
                        pluginHost={pluginHost}
                        registryVersion={nodeRegistryVersion}
                        renderPanel={dialogNodeId === node.id ? activeRenderNodePanel : undefined}
                        renderNodeContent={node.type === CanvasNodeType.Config ? renderNodeContentPanel : undefined}
                        onMouseDown={handleNodeMouseDown}
                        onSelectCapture={handleNodeSelectCapture}
                        onHoverStart={handleNodeHoverStart}
                        onHoverEnd={handleNodeHoverEnd}
                        onConnectStart={handleConnectStart}
                        onResizeStart={handleNodeResizeStart}
                        onResize={handleNodeResize}
                        onResizeEnd={handleNodeResizeEnd}
                        onContentChange={handleNodeContentChange}
                        onTitleChange={handleNodeTitleChange}
                        onToggleBatch={toggleBatchExpanded}
                        onSetBatchPrimary={setBatchPrimary}
                        onDuplicateBatchImage={duplicateBatchImage}
                        onDownloadBatchImage={downloadBatchImage}
                        onRetryBatchImage={retryBatchImage}
                        onDeleteBatchImage={deleteBatchImage}
                        onRetry={handleNodeRetry}
                        onViewImage={handleNodeViewImage}
                        onSelectReference={activeSelectNodeReference}
                        onContextMenu={handleNodeContextMenu}
                    />
                );
                elements.set(node, element);
            }
            return element;
        };
    }, [viewport.k, selectedNodeIds, showSelectionToolbar, isNodeDragging, draggedNodeIds, relatedHighlight, activeNodeId, connectionTargetNodeId, connectingParams, referencePickerNodeId, referenceConnectedNodeIds, resourceNodes, isNodeResizing, dialogNodeId, selectionBox, resourceNodesByGroup, dropTargetGroupId, expandedBatchNodeIds, showImageInfo, mentionReferencesByNodeId, pluginHost, nodeRegistryVersion, activeRenderNodePanel, renderNodeContentPanel, materialTints, handleMaterialTextureChange, handleNodeMouseDown, handleNodeSelectCapture, handleNodeHoverStart, handleNodeHoverEnd, handleConnectStart, handleNodeResizeStart, handleNodeResize, handleNodeResizeEnd, handleNodeContentChange, handleNodeTitleChange, toggleBatchExpanded, setBatchPrimary, duplicateBatchImage, downloadBatchImage, retryBatchImage, deleteBatchImage, handleNodeRetry, handleNodeViewImage, activeSelectNodeReference, handleNodeContextMenu]);

    const activeConnection = useMemo(() => connectingParams ? (
        <ActiveConnectionPath node={nodeById.get(connectingParams.nodeId)} handle={connectingParams} mouseWorld={mouseWorld} target={connectionTargetNodeId ? nodeById.get(connectionTargetNodeId) : undefined} />
    ) : null, [connectingParams, nodeById, mouseWorld, connectionTargetNodeId]);
    const pinnedNodeIds = isNodeDragging || isNodeResizing ? selectedNodeIds : undefined;
    const isSceneCovered = useCallback((next: ViewportTransform) => sceneCoverageRef.current?.(next) ?? false, []);
    const renderScene = useCallback((sceneViewport: ViewportTransform, isPanning: boolean, visibleOnly: boolean) => (
        <CanvasScene
            viewport={sceneViewport}
            isPanning={isPanning}
            visibleOnly={visibleOnly}
            size={size}
            nodes={nodes}
            connections={connections}
            nodeById={nodeById}
            dialogNodeId={dialogNodeId}
            pinnedNodeIds={pinnedNodeIds}
            coverageRef={sceneCoverageRef}
            selectedConnectionId={selectedConnectionId}
            highlightedConnectionIds={relatedHighlight.connectionIds}
            activeConnection={activeConnection}
            renderNode={renderCanvasNode}
            onConnectionSelect={handleConnectionSelect}
            onConnectionContextMenu={handleConnectionContextMenu}
        />
    ), [size, nodes, connections, nodeById, dialogNodeId, pinnedNodeIds, selectedConnectionId, relatedHighlight.connectionIds, activeConnection, renderCanvasNode, handleConnectionSelect, handleConnectionContextMenu]);

    // Viewport frames must not rerender closed dialogs or their form/portal trees.
    const dialogs = useMemo(() => (<>
        <CanvasNodeInfoModal node={infoNode} open={Boolean(infoNode)} onClose={() => setInfoNodeId(null)} />
        <CanvasSavePromptDialog draft={savePromptDraft} onClose={() => setSavePromptDraft(null)} />
        <CanvasPluginManagerModal open={pluginManagerOpen} onClose={() => setPluginManagerOpen(false)} />
        <CanvasCreateProjectDialog open={createProjectOpen} initialTemplateId={createTemplateId} onCancel={() => setCreateProjectOpen(false)} onCreated={(id) => { setCreateProjectOpen(false); navigate(`/canvas/${id}`); }} />
        {insertTemplateOpen ? <CanvasTemplateInsertDialog onClose={() => setInsertTemplateOpen(false)} onInsert={insertTemplate} onCreate={(id) => { setInsertTemplateOpen(false); setCreateTemplateId(id); setCreateProjectOpen(true); }} /> : null}
        <CanvasTemplateEditorDialog source={templateSource} onClose={() => setTemplateSource(null)} />
        {reversePromptNodeIds ? <CanvasReversePromptDialog nodes={resourceNodes} initialNodeIds={reversePromptNodeIds} onClose={() => setReversePromptNodeIds(null)} onConfirm={createImageReversePromptNodes} /> : null}

        {cropNode?.metadata?.content ? <CanvasNodeCropDialog dataUrl={cropNode.metadata.content} open={Boolean(cropNode)} onClose={() => setCropNodeId(null)} onConfirm={(crop) => void cropImageNode(cropNode!, crop)} /> : null}

        {maskEditNode?.metadata?.content ? (
            <CanvasNodeMaskEditDialog dataUrl={maskEditNode.metadata.content} open={Boolean(maskEditNode)} onClose={() => setMaskEditNodeId(null)} onConfirm={(payload) => void maskEditImageNode(maskEditNode!, payload)} />
        ) : null}

        {splitNode?.metadata?.content ? <CanvasNodeSplitDialog dataUrl={splitNode.metadata.content} open={Boolean(splitNode)} onClose={() => setSplitNodeId(null)} onConfirm={(params) => void splitImageNode(splitNode!, params)} /> : null}

        {upscaleNode?.metadata?.content ? (
            <CanvasNodeUpscaleDialog dataUrl={upscaleNode.metadata.content} open={Boolean(upscaleNode)} onClose={() => setUpscaleNodeId(null)} onConfirm={(params) => void upscaleImageNode(upscaleNode!, params)} />
        ) : null}

        <Modal title={t("canvas.projectPage.superResolve")} open={Boolean(superResolveNode?.metadata?.content)} centered footer={null} onCancel={() => setSuperResolveNodeId(null)}>
            <div className="py-8 text-center text-base font-medium">{t("canvas.projectPage.notImplemented")}</div>
        </Modal>

        {angleNode?.metadata?.content ? <CanvasNodeAngleDialog dataUrl={angleNode.metadata.content} open={Boolean(angleNode)} onClose={() => setAngleNodeId(null)} onConfirm={(params) => void generateAngleNode(angleNode!, params)} /> : null}

        {previewContent ? <CanvasImageLightbox open={Boolean(previewContent)} src={previewContent} alt={previewNode?.title || t("assets.kinds.image")} onClose={() => { setPreviewNodeId(null); setPreviewImageId(null); }} /> : null}

        <Modal
            title={t("canvas.projectPage.clearTitle")}
            open={clearConfirmOpen}
            centered
            onCancel={() => setClearConfirmOpen(false)}
            footer={
                <>
                    <Button onClick={() => setClearConfirmOpen(false)}>{t("common.cancel")}</Button>
                    <Button danger type="primary" onClick={clearCanvas}>
                        {t("canvas.projectPage.clear")}
                    </Button>
                </>
            }
        >
            <p className="text-sm opacity-60">{t("canvas.projectPage.clearDescription")}</p>
        </Modal>

        <AssetPickerModal open={assetPickerOpen} onInsert={handleAssetInsert} onClose={() => setAssetPickerOpen(false)} />
    </>), [infoNode, savePromptDraft, pluginManagerOpen, createProjectOpen, createTemplateId, navigate, insertTemplateOpen, insertTemplate, templateSource, reversePromptNodeIds, resourceNodes, createImageReversePromptNodes, cropNode, cropImageNode, maskEditNode, maskEditImageNode, splitNode, splitImageNode, upscaleNode, upscaleImageNode, superResolveNode, angleNode, generateAngleNode, previewContent, previewNode?.title, clearConfirmOpen, clearCanvas, assetPickerOpen, handleAssetInsert, t]);

    if (projectLoadError) return <div className="flex h-full flex-col items-center justify-center gap-4 bg-background p-6 text-foreground">
        <div role="alert" className="max-w-lg text-center"><p>{t("canvas.projectPage.loadFailed")}</p><p className="mt-2 text-sm text-muted-foreground">{projectLoadError.message}</p></div>
        <div className="flex gap-2"><Button onClick={() => setRestoreAttempt((attempt) => attempt + 1)}>{t("common.retry")}</Button><Button type="text" onClick={() => navigate("/canvas")}>{t("canvas.backToLibrary")}</Button></div>
    </div>;
    if (!projectLoaded) return <CanvasRefreshShell />;

    return (
        <main data-canvas-project className="flex h-full min-h-0 overflow-hidden [--canvas-dock-height:3.5rem] [--canvas-mobile-dock-bottom:5.5rem]" style={{ background: theme.canvas.background, color: theme.node.text }}>
            <CanvasSidePanel nodes={nodes} connections={connections} selectedNodeIds={selectedNodeIds} onFocusNode={focusNode} onPreviewNode={setPreviewNodeId} onHoverPreview={setHoverPreviewTarget} onInsertAsset={handleAssetInsert} />
            <section ref={viewportOverlayRef} className="relative min-w-0 flex-1 overflow-hidden">
                {topBar}

                <InfiniteCanvas
                    containerRef={containerRef}
                    overlayRef={viewportOverlayRef}
                    viewport={viewport}
                    liveViewportRef={viewportRef}
                    tool={canvasTool}
                    backgroundMode={backgroundMode}
                    onViewportChange={handleViewportChange}
                    onPanStart={handlePanStart}
                    onCanvasMouseDown={(event) => {
                        if (!referencePickerNodeId) handleCanvasMouseDown(event);
                    }}
                    onCanvasDeselect={referencePickerNodeId ? undefined : deselectCanvas}
                    onCanvasDoubleClick={(event) => {
                        if (referencePickerNodeId) return;
                        setContextMenu(null);
                        setNodeCreatePosition(screenToCanvas(event.clientX, event.clientY));
                    }}
                    onContextMenu={preventCanvasContextMenu}
                    onDrop={handleDrop}
                    renderScene={renderScene}
                    isSceneCovered={isSceneCovered}
                >
                    {referencePickerNodeId ? <button type="button" className="absolute left-1/2 top-4 z-[90] -translate-x-1/2 rounded-full border px-4 py-2 text-sm font-medium shadow-lg backdrop-blur" style={{ background: theme.toolbar.panel, borderColor: theme.toolbar.border }} onClick={exitNodeReferenceSelection}>{t("canvas.references.selectingHint")}</button> : null}

                    {selectionBox ? (
                        <svg
                            className="pointer-events-none absolute z-[100] overflow-visible"
                            style={{
                                left: Math.min(selectionBox.startWorldX, selectionBox.currentWorldX),
                                top: Math.min(selectionBox.startWorldY, selectionBox.currentWorldY),
                                width: Math.abs(selectionBox.currentWorldX - selectionBox.startWorldX),
                                height: Math.abs(selectionBox.currentWorldY - selectionBox.startWorldY),
                            }}
                        >
                            <rect width="100%" height="100%" fill={theme.canvas.selectionFill} stroke={theme.canvas.selectionStroke} strokeOpacity={0.55} strokeWidth={1 / viewport.k} strokeDasharray={`${6 / viewport.k} ${4 / viewport.k}`} />
                        </svg>
                    ) : null}
                    {pendingConnectionCreate ? <ConnectionCreateMenu pending={pendingConnectionCreate} scale={viewport.k} onCreate={(type) => createConnectedNode(type, pendingConnectionCreate)} onClose={cancelPendingConnectionCreate} /> : null}
                    {nodeCreatePosition ? (
                        <NodeCreateMenu
                            position={nodeCreatePosition}
                            scale={viewport.k}
                            onCreate={(type) => {
                                createNode(type, nodeCreatePosition);
                                setNodeCreatePosition(null);
                            }}
                            onClose={() => setNodeCreatePosition(null)}
                            onOpenAssets={() => { setNodeCreatePosition(null); setAssetPickerOpen(true); }}
                        />
                    ) : null}
                </InfiniteCanvas>

                {referencePickerNodeId ? <button type="button" className="absolute left-1/2 top-4 z-[90] -translate-x-1/2 rounded-full border px-4 py-2 text-sm font-medium shadow-lg backdrop-blur" style={{ background: theme.toolbar.panel, borderColor: theme.toolbar.border }} onClick={exitNodeReferenceSelection}>{t("canvas.references.selectingHint")}</button> : null}

                <CanvasHoverPreviewOverlay target={hoverPreviewTarget} nodes={nodes} connections={connections} containerSize={size} theme={theme} />

                <div className="absolute left-0 top-0 z-[70]" data-canvas-pan-overlay={visibleToolbarNode ? "" : undefined} style={visibleToolbarNode ? { transform: `translate(${viewport.x + (visibleToolbarNode.position.x + visibleToolbarNode.width / 2) * viewport.k}px, ${Math.max(60, viewport.y + visibleToolbarNode.position.y * viewport.k - 14)}px)`, translate: "var(--canvas-pan-x, 0px) var(--canvas-pan-y, 0px)" } : undefined}>
                    {nodeHoverToolbar}
                </div>

                {showSelectionToolbar && !selectionBox ? (
                    <CanvasSelectionToolbar
                        nodes={selectedNodes}
                        viewport={viewport}
                        showToolbar={size.width >= 320 && !isNodeDragging && !isNodeResizing}
                        canGroup={canGroupSelection}
                        canUngroup={canUngroupSelection}
                        onGroup={groupSelection}
                        onUngroup={ungroupSelection}
                        onReversePrompt={openSelectedImageReversePrompt}
                        onAutoLayout={() => arrangeCanvas(true)}
                    />
                ) : null}

                {bottomToolbar}

                {isMiniMapOpen ? <Minimap nodes={nodes} viewport={viewport} viewportSize={size} onViewportChange={setViewport} /> : null}

                <CanvasZoomControls scale={viewport.k} onScaleChange={setZoomScale} onReset={resetViewport} isMiniMapOpen={isMiniMapOpen} onToggleMiniMap={toggleMiniMap} />

                {contextMenu ? (
                    <CanvasNodeContextMenu
                        menu={contextMenu}
                        canCaptureVideoFrame={contextMenuNode?.type === CanvasNodeType.Video && Boolean(contextMenuNode.metadata?.content)}
                        canGroup={contextMenu.type === "node" && canGroupSelection}
                        canUngroup={contextMenu.type === "node" && canUngroupSelection}
                        onClose={() => setContextMenu(null)}
                        onCaptureVideoFrame={(position) => {
                            if (contextMenu.type !== "node") return;
                            void captureVideoNodeFrame(contextMenu.nodeId, position);
                        }}
                        onDuplicate={() => {
                            if (contextMenu.type !== "node") return;
                            duplicateNode(contextMenu.nodeId);
                            setContextMenu(null);
                        }}
                        onGroup={groupSelection}
                        onUngroup={ungroupSelection}
                        onDelete={() => {
                            if (contextMenu.type === "node") {
                                deleteNodes(new Set([contextMenu.nodeId]));
                            } else {
                                deleteConnection(contextMenu.connectionId);
                            }
                            setContextMenu(null);
                        }}
                    />
                ) : null}

                <input ref={imageInputRef} type="file" multiple accept="image/*,video/*,audio/mpeg,audio/wav,audio/x-wav,.mp3,.wav" className="hidden" onChange={handleImageInputChange} />

                {dialogs}
                {fullscreenPluginNode && <FullscreenPluginPanel key={fullscreenPluginNode.id} node={fullscreenPluginNode} host={pluginHost} projectHost={pluginProjectHost} theme={theme} onClose={closePanel} />}
                <Modal centered footer={null} open={channelAssistantOpen} onCancel={() => setChannelAssistantOpen(false)} title={t("channelAssistant.title")}>
                    <CanvasChannelAssistant projectId={projectId} sessions={chatSessions} setSessions={setChatSessions} getCanvasCenter={getCanvasCenter} />
                </Modal>
            </section>
        </main>
    );
}
