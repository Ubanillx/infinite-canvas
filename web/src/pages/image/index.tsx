import { BookOpen, CheckSquare, ClipboardPaste, Download, FolderPlus, History, ImagePlus, LoaderCircle, PenLine, Plus, SlidersHorizontal, Sparkles, Trash2, Upload } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { App, Button, Checkbox, ConfigProvider, Drawer, Image, Input, Modal, Tag, Tooltip, Typography } from "antd";
import localforage from "localforage";
import { useMediaDownload } from "@/hooks/use-media-download";
import { useImagePreview } from "@/hooks/use-image-preview";
import { useTranslation } from "react-i18next";

import { ReferenceOrderButtons } from "@/components/workbench/reference-order-buttons";
import { moveListItem } from "@/lib/utils";
import { ImageSettingsPanel, imageQualityLabel, imageSizeLabel } from "@/components/image-settings-panel";
import { ModelPicker } from "@/components/model-picker";
import { PromptSelectDialog } from "@/components/prompts/prompt-select-dialog";
import { AssetPickerModal, type InsertAssetPayload } from "@/components/canvas/asset-picker-modal";
import { appendWorkbenchAssetPrompt, prepareWorkbenchAssetInsertion } from "@/lib/assets/asset-helpers";
import { syncBackgroundPrompt } from "@/lib/assets/backgrounds";
import { canvasThemes } from "@/lib/canvas-theme";
import { imageReferenceLabel } from "@/lib/image-reference-prompt";
import { modelOptionLabel, resolveModelRequestConfig, resolveModelScript, useConfigStore, useEffectiveConfig, type AiConfig } from "@/stores/use-config-store";
import { atlasInputError, atlasModelName, atlasParams } from "@/lib/atlas-image";
import { useThemeStore } from "@/stores/use-theme-store";
import { nanoid } from "nanoid";
import { formatDuration } from "@/lib/image-utils";
import { deleteStoredImages, getImageBlob, ensureImagePreview, resolveImageUrl, uploadImage } from "@/services/image-storage";
import { requestEdit, requestGeneration } from "@/services/api/image";
import { useAssetStore } from "@/stores/use-asset-store";
import { useWorkbenchAgentStore } from "@/stores/use-workbench-agent-store";
import type { ReferenceImage } from "@/types/image";
import i18n from "@/i18n";
import { workspaceStoreName } from "@/lib/workspace";
import { saveWorkspaceData } from "@/services/workspace-data";
import { readWorkspaceLogs } from "@/services/workspace-logs";
import { getActiveWorkspace } from "@/lib/workspace";
import { hideGenerationTask, listGenerationTasks, resumeGenerationTask, submitWorkbenchGenerationTask } from "@/services/api/generation-tasks";
import { isGenerationTaskActive, type GenerationTask } from "@/types/generation-task";
import { notifyImageTaskRetry } from "@/lib/image-retry-notice";
import { generationTaskErrorText } from "@/lib/generation-task-error";
import { taskReferencesToWorkbench } from "@/pages/generation-task-references";
import { useAdaptivePolling } from "@/hooks/use-adaptive-polling";

type GeneratedImage = {
    id: string;
    dataUrl: string;
    storageKey?: string;
    durationMs: number;
    width: number;
    height: number;
    bytes: number;
    mimeType?: string;
};

type GenerationResult = {
    id: string;
    status: "pending" | "success" | "failed";
    image?: GeneratedImage;
    error?: string;
};

type GenerationLog = {
    id: string;
    taskId?: string;
    taskStatus?: GenerationTask["status"];
    errorCode?: string;
    error?: string;
    createdAt: number;
    title: string;
    prompt: string;
    time: string;
    model: string;
    config: GenerationLogConfig;
    references: ReferenceImage[];
    durationMs: number;
    successCount: number;
    failCount: number;
    imageCount: number;
    size: string;
    quality: string;
    status: "success" | "failed";
    images: GeneratedImage[];
    taskResults?: GenerationResult[];
};

type GenerationLogConfig = Pick<AiConfig, "model" | "imageModel" | "quality" | "size" | "count">;

type UpdateAiConfig = <K extends keyof AiConfig>(key: K, value: AiConfig[K]) => void;

type HistorySource = { logs: GenerationLog[]; status: "loading" | "ready" | "error" };
const initialHistory: HistorySource = { logs: [], status: "loading" };

export default function ImagePage() {
    const { message } = App.useApp();
    const { t } = useTranslation();
    const downloadMedia = useMediaDownload();
    const fileInputRef = useRef<HTMLInputElement>(null);
    const dragDepthRef = useRef(0);
    const composerRef = useRef<HTMLElement>(null);
    const composerDragRef = useRef<{ y: number; height: number } | null>(null);
    const composerMinHeightRef = useRef<number | null>(null);
    const config = useConfigStore((state) => state.config);
    const effectiveConfig = useEffectiveConfig();
    const updateConfig = useConfigStore((state) => state.updateConfig);
    const isAiConfigReady = useConfigStore((state) => state.isAiConfigReady);
    const openConfigDialog = useConfigStore((state) => state.openConfigDialog);
    const addAsset = useAssetStore((state) => state.addAsset);
    const [{ prompt, references }, setDraft] = useState({ prompt: "", references: [] as ReferenceImage[] });
    const setPrompt = (prompt: string) => setDraft((draft) => ({ ...draft, prompt }));
    const setReferences = (next: ReferenceImage[] | ((value: ReferenceImage[]) => ReferenceImage[])) =>
        setDraft((draft) => {
            if (typeof next !== "function") return { ...draft, references: next };
            const references = next(draft.references);
            const prompt = syncBackgroundPrompt(draft.prompt, draft.references, references, imageReferenceLabel);
            return { prompt, references };
        });
    const [results, setResults] = useState<GenerationResult[]>([]);
    const [legacyHistory, setLegacyHistory] = useState(initialHistory);
    const [taskHistory, setTaskHistory] = useState(initialHistory);
    const [logStore] = useState(() => localforage.createInstance({ name: "infinite-canvas", storeName: workspaceStoreName("image_generation_logs") }));
    const [running, setRunning] = useState(false);
    const [logsOpen, setLogsOpen] = useState(false);
    const [settingsOpen, setSettingsOpen] = useState(false);
    const [selectedResultIndex, setSelectedResultIndex] = useState(0);
    const [promptDialogOpen, setPromptDialogOpen] = useState(false);
    const [assetPickerOpen, setAssetPickerOpen] = useState(false);
    const [startedAt, setStartedAt] = useState(0);
    const [elapsedMs, setElapsedMs] = useState(0);
    const [selectedLogIds, setSelectedLogIds] = useState<string[]>([]);
    const [previewLog, setPreviewLog] = useState<GenerationLog | null>(null);
    const [deleteConfirmOpen, setDeleteConfirmOpen] = useState(false);
    const [isReferenceDragActive, setIsReferenceDragActive] = useState(false);
    const [composerHeight, setComposerHeight] = useState<number | null>(null);
    const [autoRunToken, setAutoRunToken] = useState(0);
    const imageCommand = useWorkbenchAgentStore((state) => state.imageCommand);
    const clearImageCommand = useWorkbenchAgentStore((state) => state.clearImageCommand);
    const updateAgentTask = useWorkbenchAgentStore((state) => state.updateTask);
    const processedCommandRef = useRef(0);
    const agentTaskIdRef = useRef<string | undefined>(undefined);
    const submittingRef = useRef(false);
    const selectedTaskIdRef = useRef<string | null>(null);
    const historyMountedRef = useRef(false);
    const taskHistoryRequestRef = useRef<Promise<void> | null>(null);
    const taskSyncCursorRef = useRef<string | null>(null);
    const legacyHistoryRequestRef = useRef<Promise<void> | null>(null);
    const taskRetryCountsRef = useRef(new Map<string, number>());
    const taskRetryCountsSeededRef = useRef(false);
    const pageWorkspaceIdRef = useRef(getActiveWorkspace()?.id);
    const workspaceChangedRef = useRef(false);
    const pageWorkspaceIsCurrent = () => getActiveWorkspace()?.id === pageWorkspaceIdRef.current;
    const canApplyHistory = () => historyMountedRef.current && pageWorkspaceIsCurrent();
    const logs = useMemo(() => [...taskHistory.logs, ...legacyHistory.logs].sort((a, b) => b.createdAt - a.createdAt), [taskHistory.logs, legacyHistory.logs]);
    const historyLoading = taskHistory.status === "loading" || legacyHistory.status === "loading";
    const historyFailed = taskHistory.status === "error" || legacyHistory.status === "error";
    const hasActiveTask = taskHistory.logs.some((log) => ["queued", "submitting", "running", "archiving"].includes(log.taskStatus || ""));

    const model = effectiveConfig.imageModel || effectiveConfig.model;
    const canGenerate = Boolean(prompt.trim());
    const generationCount = Math.max(1, Math.min(10, Number(config.count) || 1));
    const configSummary = `${modelOptionLabel(effectiveConfig, model)} · ${imageSizeLabel(effectiveConfig.size)} · ${imageQualityLabel(effectiveConfig.quality)} · ${generationCount}`;

    useEffect(() => {
        if (!running || !startedAt) return;
        const timer = window.setInterval(() => setElapsedMs(performance.now() - startedAt), 1000);
        return () => window.clearInterval(timer);
    }, [running, startedAt]);

    useEffect(() => {
        historyMountedRef.current = true;
        refreshHistory();
        return () => { historyMountedRef.current = false; };
    }, []);

    // 仅在存在进行中的任务时按 2.5 秒增量刷新；空闲时不轮询，重新聚焦页面时补一次。
    useAdaptivePolling(() => {
        if (!pageWorkspaceIsCurrent()) { refreshHistory(); return; }
        void refreshTaskHistory(true).catch(() => undefined);
    }, { active: hasActiveTask });

    const addReferences = async (files?: FileList | null) => {
        try {
            const imageFiles = Array.from(files || []).filter((file) => file.type.startsWith("image/"));
            const nextReferences = await Promise.all(
                imageFiles.map(async (file) => {
                    const image = await uploadImage(file);
                    return { id: nanoid(), name: file.name, type: image.mimeType, dataUrl: image.url, storageKey: image.storageKey };
                }),
            );
            setReferences((value) => [...value, ...nextReferences]);
        } catch (error) {
            message.error(error instanceof Error ? error.message : t("common.mediaSaveFailed"));
        }
    };

    const addReferencesFromClipboard = async () => {
        try {
            const items = await navigator.clipboard.read();
            const blobs = await Promise.all(items.flatMap((item) => item.types.filter((type) => type.startsWith("image/")).map((type) => item.getType(type))));
            if (!blobs.length) {
                message.error(t("imageWorkbench.clipboardEmpty"));
                return;
            }
            const nextReferences = await Promise.all(
                blobs.map(async (blob, index) => {
                    const image = await uploadImage(blob);
                    return { id: nanoid(), name: `clipboard-${index + 1}.png`, type: image.mimeType, dataUrl: image.url, storageKey: image.storageKey };
                }),
            );
            setReferences((value) => [...value, ...nextReferences]);
            message.success(t("imageWorkbench.clipboardAdded", { count: nextReferences.length }));
        } catch (error) {
            message.error(error instanceof Error ? error.message : t("imageWorkbench.clipboardEmpty"));
        }
    };

    const generate = async () => {
        if (submittingRef.current) return;
        if (!pageWorkspaceIsCurrent()) return message.error("工作区已切换，请刷新工作台后再生成");
        const agentTaskId = agentTaskIdRef.current;
        agentTaskIdRef.current = undefined;
        const text = prompt.trim();
        if (!text) {
            message.error(t("imageWorkbench.promptRequired"));
            if (agentTaskId) updateAgentTask(agentTaskId, { status: "failed", error: t("imageWorkbench.promptRequired") });
            return;
        }
        if (!isAiConfigReady(effectiveConfig, model)) {
            message.warning(t("workbench.configFirst"));
            openConfigDialog(true);
            if (agentTaskId) updateAgentTask(agentTaskId, { status: "failed", error: t("imageWorkbench.configIncomplete") });
            return;
        }

        const snapshot = buildRequestSnapshot();
        if (!snapshot) {
            if (agentTaskId) updateAgentTask(agentTaskId, { status: "failed", error: t("imageWorkbench.invalidParams") });
            return;
        }

        const workspaceId = getActiveWorkspace()?.id;
        if (!workspaceId) return message.error("请先选择工作区");
        // 用与服务端相同的规则预先判断端点与参考图数量是否匹配：明知会被拦下的请求不必先显示「生成中」再失败，也不该给出「重试」。
        const atlasConfig = resolveModelRequestConfig(snapshot.config, model);
        const atlasModel = atlasModelName(atlasConfig.model, snapshot.references.length);
        const atlasError = atlasConfig.apiFormat === "atlas" ? atlasInputError(atlasModel, atlasParams(atlasModel), snapshot.references.length) : undefined;
        if (atlasError) {
            if (agentTaskId) updateAgentTask(agentTaskId, { status: "failed", error: atlasError });
            return message.error(atlasError);
        }
        submittingRef.current = true;
        setRunning(true);
        try {
            if (snapshot.references.some((item) => !item.storageKey) || (await Promise.all(snapshot.references.map((item) => getImageBlob(item.storageKey!)))).some((blob) => !blob)) throw new Error("参考图片已丢失，请重新上传后再生成");
        } catch (error) {
            const detail = error instanceof Error ? error.message : "参考图片读取失败";
            if (agentTaskId) updateAgentTask(agentTaskId, { status: "failed", error: detail });
            message.error(detail);
            submittingRef.current = false;
            setRunning(false);
            return;
        }
        if (resolveModelScript(effectiveConfig, model)) {
            selectedTaskIdRef.current = null;
            setPreviewLog(null);
            setResults(Array.from({ length: generationCount }, () => ({ id: nanoid(), status: "pending" })));
            setSelectedResultIndex(0);
            const started = performance.now();
            setStartedAt(started);
            if (agentTaskId) updateAgentTask(agentTaskId, { status: "running", error: undefined });
            try {
                const settled = await Promise.allSettled(Array.from({ length: generationCount }, async (_, index) => {
                    const itemStarted = performance.now();
                    try {
                        const generated = snapshot.references.length ? await requestEdit(snapshot.config, text, snapshot.references) : await requestGeneration(snapshot.config, text);
                        if (!generated[0]) throw new Error(t("imageWorkbench.missingResult"));
                        const stored = await uploadImage(generated[0].dataUrl);
                        const image: GeneratedImage = { id: generated[0].id, dataUrl: stored.url, storageKey: stored.storageKey, durationMs: performance.now() - itemStarted, width: stored.width, height: stored.height, bytes: stored.bytes, mimeType: stored.mimeType };
                        setResults((value) => value.map((item, slot) => slot === index ? { ...item, status: "success", image } : item));
                        return image;
                    } catch (error) {
                        setResults((value) => value.map((item, slot) => slot === index ? { ...item, status: "failed", error: error instanceof Error ? error.message : t("workbench.generationFailed") } : item));
                        throw error;
                    }
                }));
                const images = settled.flatMap((item) => item.status === "fulfilled" ? [item.value] : []);
                const failCount = settled.length - images.length;
                const failure = settled.find((item): item is PromiseRejectedResult => item.status === "rejected");
                const error = failure?.reason instanceof Error ? failure.reason.message : failCount ? t("workbench.generationFailed") : undefined;
                if (agentTaskId) updateAgentTask(agentTaskId, { status: images.length ? "succeeded" : "failed", successCount: images.length, failCount, error });
                await saveLegacyLog({ id: nanoid(), createdAt: Date.now(), title: text.slice(0, 12) || model, prompt: text, time: new Date().toLocaleString(i18n.resolvedLanguage, { hour12: false }), model, config: { model, imageModel: model, quality: snapshot.config.quality, size: snapshot.config.size, count: String(generationCount) }, references: snapshot.references, durationMs: performance.now() - started, successCount: images.length, failCount, imageCount: images.length, size: snapshot.config.size, quality: snapshot.config.quality, status: images.length ? "success" : "failed", images, error });
                images.length ? message.success(t("imageWorkbench.generated")) : message.error(error || t("workbench.generationFailed"));
            } finally {
                submittingRef.current = false;
                setRunning(false);
            }
            return;
        }
        const requestId = nanoid();
        let submitted = false;
        setStartedAt(performance.now());
        setResults(Array.from({ length: generationCount }, () => ({ id: nanoid(), status: "pending" })));
        try {
            const task = await submitWorkbenchGenerationTask(workspaceId, { requestId, kind: "image", prompt: text, model, settings: { quality: snapshot.config.quality, size: snapshot.config.size, count: generationCount, background: snapshot.config.background, systemPrompt: snapshot.config.systemPrompt }, references: snapshot.references.map((item) => ({ kind: "image" as const, storageKey: item.storageKey || "", name: item.name, mimeType: item.type })) });
            submitted = true;
            if (getActiveWorkspace()?.id !== workspaceId) { setRunning(false); return; }
            selectedTaskIdRef.current = task.id;
            const log = imageTaskLog(task);
            setPreviewLog(log);
            setResults(log.taskResults || []);
            setRunning(isGenerationTaskActive(task));
            void refreshTasksAfterChange().catch(() => undefined);
            if (agentTaskId) updateAgentTask(agentTaskId, { status: "running", error: undefined });
        } catch (error) {
            const detail = error instanceof Error ? error.message : t("workbench.generationFailed");
            setResults([{ id: requestId, status: "failed", error: detail }]);
            if (agentTaskId) updateAgentTask(agentTaskId, { status: "failed", error: detail });
            message.error(detail);
        } finally {
            submittingRef.current = false;
            if (!submitted) setRunning(false);
        }
    };

    // Handle image-generation commands from the Agent panel by setting the prompt and optionally starting generation.
    useEffect(() => {
        if (!imageCommand || imageCommand.nonce === processedCommandRef.current) return;
        processedCommandRef.current = imageCommand.nonce;
        clearImageCommand();
        if (typeof imageCommand.prompt === "string") setPrompt(imageCommand.prompt);
        if (imageCommand.references) setReferences(taskReferencesToWorkbench(pageWorkspaceIdRef.current || "", imageCommand.references).images);
        if (imageCommand.run && running) {
            if (imageCommand.taskId) updateAgentTask(imageCommand.taskId, { status: "failed", error: t("imageWorkbench.busy") });
            return;
        }
        if (imageCommand.run) {
            agentTaskIdRef.current = imageCommand.taskId;
            setAutoRunToken((value) => value + 1);
        }
    }, [imageCommand, clearImageCommand, running, updateAgentTask]);

    useEffect(() => {
        if (!autoRunToken) return;
        void generate();
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [autoRunToken]);

    const downloadImage = (image: GeneratedImage, index: number) => {
        void downloadMedia({ url: image.dataUrl, storageKey: image.storageKey, kind: "image" }, `image-${index + 1}.png`);
    };

    const addResultToReferences = async (image: GeneratedImage, index: number) => {
        try {
            if (!pageWorkspaceIsCurrent()) throw new Error(t("common.imageReadFailed"));
            const input = image.storageKey ? await resolveImageUrl(image.storageKey, image.dataUrl) : image.dataUrl;
            if (!input || !pageWorkspaceIsCurrent()) throw new Error(t("common.imageReadFailed"));
            const stored = await uploadImage(input);
            setReferences((value) => [...value, { id: nanoid(), name: `result-${index + 1}.png`, type: stored.mimeType, dataUrl: stored.url, storageKey: stored.storageKey }]);
            message.success(t("imageWorkbench.addedReference"));
        } catch (error) {
            message.error(error instanceof Error ? error.message : t("common.imageReadFailed"));
        }
    };

    const saveResultToAssets = async (image: GeneratedImage, index: number) => {
        try {
            if (!pageWorkspaceIsCurrent()) throw new Error("工作区已切换，请刷新工作台后再操作");
            const blob = image.storageKey ? await getImageBlob(image.storageKey) : null;
            const stored = blob && image.storageKey
                ? { url: await resolveImageUrl(image.storageKey, image.dataUrl), storageKey: image.storageKey, width: image.width, height: image.height, bytes: blob.size, mimeType: image.mimeType || blob.type || "image/png" }
                : await uploadImage(image.dataUrl);
            if (!pageWorkspaceIsCurrent()) throw new Error("工作区已切换，请刷新工作台后再操作");
            addAsset({
                kind: "image",
                title: t("imageWorkbench.resultTitle", { count: index + 1 }),
                coverUrl: stored.url,
                tags: [],
                source: t("imageWorkbench.source"),
                data: { dataUrl: stored.url, storageKey: stored.storageKey, width: stored.width, height: stored.height, bytes: stored.bytes, mimeType: stored.mimeType },
                metadata: { source: "image-page", prompt },
            });
            message.success(t("common.addedToAssets"));
        } catch (error) {
            message.error(error instanceof Error ? error.message : t("assets.addFailed"));
        }
    };

    const insertPickedAsset = async (payload: InsertAssetPayload) => {
        try {
            const result = await prepareWorkbenchAssetInsertion(payload, pageWorkspaceIdRef.current || "");
            if (!pageWorkspaceIsCurrent()) throw new Error("工作区已切换，请刷新工作台后再操作");
            if ("text" in result) setPrompt(result.text);
            else {
                const { reference, promptBlock } = result;
                const image = { id: nanoid(), name: reference.name, type: reference.mimeType, dataUrl: reference.url, storageKey: reference.storageKey };
                setDraft((draft) => ({
                    references: [...draft.references, image],
                    prompt: promptBlock ? appendWorkbenchAssetPrompt(draft.prompt, promptBlock(imageReferenceLabel(draft.references.length)), payload.kind !== "background") : draft.prompt,
                }));
            }
            setAssetPickerOpen(false);
        } catch (error) {
            message.error(error instanceof Error ? error.message : t("assets.addFailed"));
        }
    };

    const createSession = () => {
        setLogsOpen(false);
        setPrompt("");
        setReferences([]);
        setResults([]);
        setSelectedResultIndex(0);
        setElapsedMs(0);
        setStartedAt(0);
        setSelectedLogIds([]);
        setPreviewLog(null);
        selectedTaskIdRef.current = null;
        if (!submittingRef.current) setRunning(false);
    };

    const changeLegacyLogs = async (update: (logs: GenerationLog[]) => GenerationLog[], updateCache: () => Promise<unknown>) => {
        const previous = legacyHistoryRequestRef.current;
        const request = (async () => {
            await previous?.catch(() => undefined);
            if (!pageWorkspaceIsCurrent()) return;
            const current = await readStoredLogs(logStore);
            if (!pageWorkspaceIsCurrent()) return;
            const logs = update(current);
            await saveWorkspaceData("image-workbench", { logs: logs.map(serializeLog) });
            if (canApplyHistory()) setLegacyHistory({ logs, status: "ready" });
            await updateCache().catch(() => undefined);
        })();
        legacyHistoryRequestRef.current = request;
        try { await request; }
        finally { if (legacyHistoryRequestRef.current === request) legacyHistoryRequestRef.current = null; }
    };

    const saveLegacyLog = (log: GenerationLog) => changeLegacyLogs(
        (current) => [log, ...current],
        () => logStore.setItem(log.id, serializeLog(log)),
    ).catch(() => message.error(t("imageWorkbench.saveLogFailed")));

    const deleteSelectedLogs = () => {
        if (!pageWorkspaceIsCurrent()) return message.error("工作区已切换，请刷新工作台后再操作");
        const selected = logs.filter((log) => selectedLogIds.includes(log.id));
        const legacy = selected.filter((log) => !log.taskId);
        const imageKeys = legacy.flatMap((log) => log.images.map((image) => image.storageKey).filter((key): key is string => Boolean(key)));
        void (async () => {
            const workspaceId = getActiveWorkspace()?.id;
            const taskIds = selected.flatMap((log) => log.taskId ? [log.taskId] : []);
            if (workspaceId && taskIds.length) {
                await Promise.all(taskIds.map((id) => hideGenerationTask(workspaceId, id)));
                void refreshTasksAfterChange().catch(() => undefined);
            }
            if (legacy.length) {
                await changeLegacyLogs(
                    (current) => current.filter((log) => !selectedLogIds.includes(log.id)),
                    () => Promise.all(legacy.map((log) => logStore.removeItem(log.id))),
                );
                if (pageWorkspaceIsCurrent()) await deleteStoredImages(imageKeys);
            }
        })().catch((error) => message.error(error instanceof Error ? error.message : t("workbench.generationFailed")));
        if (previewLog && selectedLogIds.includes(previewLog.id)) {
            selectedTaskIdRef.current = null;
            setPreviewLog(null);
            setResults([]);
            if (!submittingRef.current) setRunning(false);
        }
        setSelectedLogIds([]);
        setDeleteConfirmOpen(false);
    };

    const refreshHistory = (retryOnly = false) => {
        if (!pageWorkspaceIsCurrent()) {
            if (!workspaceChangedRef.current) {
                workspaceChangedRef.current = true;
                selectedTaskIdRef.current = null;
                taskRetryCountsRef.current.clear();
                taskRetryCountsSeededRef.current = false;
                taskSyncCursorRef.current = null;
                setPrompt(""); setReferences([]); setResults([]); setPreviewLog(null);
                setTaskHistory({ logs: [], status: "ready" }); setLegacyHistory({ logs: [], status: "ready" });
                setRunning(false); setSelectedLogIds([]); setSelectedResultIndex(0);
            }
            return;
        }
        if (!retryOnly || taskHistory.status === "error") void refreshTaskHistory().catch(() => undefined);
        if ((!retryOnly || legacyHistory.status === "error") && !legacyHistoryRequestRef.current) {
            const request = readStoredLogs(logStore).then((logs) => {
                if (canApplyHistory()) setLegacyHistory({ logs, status: "ready" });
            }).catch(() => {
                if (canApplyHistory()) setLegacyHistory((value) => value.status === "error" ? value : { ...value, status: "error" });
            }).finally(() => {
                if (legacyHistoryRequestRef.current === request) legacyHistoryRequestRef.current = null;
            });
            legacyHistoryRequestRef.current = request;
        }
    };

    const refreshTaskHistory = (delta = false) => {
        if (taskHistoryRequestRef.current) return taskHistoryRequestRef.current;
        const workspaceId = pageWorkspaceIdRef.current;
        if (!workspaceId || !canApplyHistory()) return Promise.resolve();
        const cursor = delta ? taskSyncCursorRef.current : null;
        const request = listGenerationTasks(workspaceId, "image", cursor ? { source: "workbench", updatedAfter: cursor } : { source: "workbench" }).then((tasks) => {
            if (!canApplyHistory()) return;
            if (cursor && !tasks.length) return;
            for (const task of tasks) {
                if (taskRetryCountsSeededRef.current) notifyImageTaskRetry(taskRetryCountsRef.current, task);
                else taskRetryCountsRef.current.set(task.id, task.retryCount || 0);
            }
            taskRetryCountsSeededRef.current = true;
            const newest = tasks.reduce((max, task) => task.updatedAt > max ? task.updatedAt : max, cursor || "");
            if (newest) taskSyncCursorRef.current = newest;
            if (cursor) {
                setTaskHistory((current) => {
                    const byId = new Map(current.logs.map((log) => [log.id, log]));
                    for (const task of tasks) byId.set(task.id, imageTaskLog(task));
                    return { logs: [...byId.values()].sort((a, b) => b.createdAt - a.createdAt), status: "ready" as const };
                });
                const selectedTask = tasks.find((task) => task.id === selectedTaskIdRef.current);
                if (selectedTask && !submittingRef.current) {
                    const selected = imageTaskLog(selectedTask);
                    setPreviewLog(selected);
                    setResults(selected.taskResults || []);
                    setRunning(Boolean(selected.taskResults?.some((result) => result.status === "pending")));
                }
                return;
            }
            const logs = tasks.map(imageTaskLog);
            setTaskHistory({ logs, status: "ready" });
            const selected = logs.find((log) => log.taskId === selectedTaskIdRef.current);
            if (selected && !submittingRef.current) {
                setPreviewLog(selected);
                setResults(selected.taskResults || []);
                setRunning(Boolean(selected.taskResults?.some((result) => result.status === "pending")));
            }
        }).catch((error) => {
            if (canApplyHistory()) setTaskHistory((value) => value.status === "error" ? value : { ...value, status: "error" });
            throw error;
        }).finally(() => { taskHistoryRequestRef.current = null; });
        taskHistoryRequestRef.current = request;
        return request;
    };

    const refreshTasksAfterChange = async () => {
        await taskHistoryRequestRef.current?.catch(() => undefined);
        await refreshTaskHistory();
    };

    const retryHistory = () => {
        setTaskHistory((value) => value.status === "error" ? { ...value, status: "loading" } : value);
        setLegacyHistory((value) => value.status === "error" ? { ...value, status: "loading" } : value);
        refreshHistory(true);
    };

    const previewGenerationLog = (log: GenerationLog) => {
        if (!pageWorkspaceIsCurrent()) return message.error("工作区已切换，请刷新工作台后再操作");
        selectedTaskIdRef.current = log.taskId || null;
        setPreviewLog(log);
        setLogsOpen(false);
        setPrompt(log.prompt);
        setReferences(log.references || []);
        if (log.config.imageModel || log.model) updateConfig("imageModel", log.config.imageModel || log.model);
        if (log.config.quality) updateConfig("quality", log.config.quality);
        if (log.config.size) updateConfig("size", log.config.size);
        if (log.config.count) updateConfig("count", log.config.count);
        setResults(log.taskResults || log.images.map((image) => ({ id: image.id, status: "success", image })));
        if (!submittingRef.current) setRunning(Boolean(log.taskResults?.some((result) => result.status === "pending")));
        setSelectedResultIndex(0);
        if (log.taskId) return;
        const workspaceId = pageWorkspaceIdRef.current;
        for (const item of log.references) {
            if (!item.storageKey) continue;
            void resolveHistoryImage(item, workspaceId).then((dataUrl) => {
                if (canApplyHistory()) setReferences((value) => value.map((entry) => entry === item ? { ...entry, dataUrl } : entry));
            });
        }
        for (const image of log.images) {
            if (!image.storageKey) continue;
            void resolveHistoryImage(image, workspaceId).then((dataUrl) => {
                if (canApplyHistory()) setResults((value) => value.map((entry) => entry.image === image ? { ...entry, image: { ...image, dataUrl } } : entry));
            });
        }
    };

    const buildRequestSnapshot = () => {
        const text = prompt.trim();
        if (!text) {
            message.error(t("imageWorkbench.promptRequired"));
            return null;
        }
        if (!isAiConfigReady(effectiveConfig, model)) {
            message.warning(t("workbench.configFirst"));
            openConfigDialog(true);
            return null;
        }
        return { text, config: { ...effectiveConfig, model, count: "1" }, references: [...references] };
    };

    const retryResult = async () => {
        if (!pageWorkspaceIsCurrent()) return message.error("工作区已切换，请刷新工作台后再操作");
        if (previewLog?.taskId) {
            if (previewLog.taskStatus === "needs_attention" && ["archive_failed", "poll_error", "poll_exhausted", "configuration_changed"].includes(previewLog.errorCode || "")) {
                try { await resumeGenerationTask(getActiveWorkspace()!.id, previewLog.taskId); await refreshTasksAfterChange(); }
                catch (error) { message.error(error instanceof Error ? error.message : t("workbench.generationFailed")); }
                return;
            }
            if (previewLog.taskStatus === "needs_attention") { message.warning(previewLog.error || "任务提交状态不明，请核对后处理"); return; }
            void generate();
            return;
        }
        void generate();
    };

    const selectedResult = results[selectedResultIndex] || results[0];
    const selectedImageSrc = useImagePreview(selectedResult?.image?.storageKey) || selectedResult?.image?.dataUrl;

    const resizeComposer = (height: number) => {
        const minimum = composerMinHeightRef.current ?? composerRef.current?.getBoundingClientRect().height ?? 0;
        const maximum = composerRef.current?.parentElement?.clientHeight ?? window.innerHeight;
        setComposerHeight(Math.max(minimum, Math.min(maximum, height)));
    };

    return (
        <ConfigProvider wave={{ disabled: true }} theme={{ components: { Button: { defaultShadow: "none", primaryShadow: "none", dangerShadow: "none" } } }}>
            <div className={`flex h-full min-h-0 flex-col overflow-hidden bg-background text-foreground transition-[margin-right] duration-300 [&_.ant-btn]:!shadow-none ${settingsOpen || logsOpen ? "lg:mr-[420px]" : ""}`}>
                <main className="thin-scrollbar min-h-0 flex-1 overflow-y-auto px-4 py-3 lg:px-6">
                    <div className="flex min-h-full w-full flex-col gap-3">
                        <header>
                            <h1 className="text-2xl font-semibold">{t("imageWorkbench.title")}</h1>
                            <p className="mt-1 text-sm text-muted-foreground">{t("imageWorkbench.galleryHint")}</p>
                        </header>

                        <section aria-label={t("workbench.logs")}>
                            <div className="mb-1 flex items-center justify-between gap-3">
                                <h2 className="flex items-center gap-2 text-base font-semibold">
                                    {t("workbench.logs")}
                                    {historyLoading && logs.length > 0 ? <LoaderCircle aria-hidden="true" className="size-3.5 text-muted-foreground motion-safe:animate-spin" /> : null}
                                    {!historyLoading && !historyFailed ? <span className="font-normal text-muted-foreground">{logs.length}</span> : null}
                                </h2>
                                <Button type="text" icon={<History className="size-4" />} onClick={() => { setSettingsOpen(false); setLogsOpen(true); }}>{t("imageWorkbench.manageLogs")}</Button>
                            </div>
                            <div className="thin-scrollbar flex min-h-[68px] gap-2.5 overflow-x-auto pb-1">
                                <Button icon={<Plus className="size-4" />} onClick={createSession} className="!h-9 !shrink-0 !gap-2 !rounded-lg !border-border !px-3 !text-sm !font-medium !text-foreground hover:!border-input hover:!bg-muted/40">{t("imageWorkbench.newCreation")}</Button>
                                {logs.map((log) => (
                                    <button key={log.id} type="button" aria-pressed={previewLog?.id === log.id} onClick={() => previewGenerationLog(log)} className={`flex h-16 w-56 shrink-0 items-center gap-2.5 rounded-lg border p-2 text-left transition-colors focus-visible:outline-2 focus-visible:outline-ring ${previewLog?.id === log.id ? "border-border bg-muted/70" : "border-border bg-card hover:bg-muted/40"}`}>
                                        <span className="relative h-full w-16 shrink-0">
                                            <HistoryThumbnail image={log.images[0]} className="size-full" />
                                            <span className="absolute bottom-0.5 right-0.5 whitespace-nowrap rounded border border-border bg-card px-1 text-[11px] font-medium leading-[15px] tabular-nums text-card-foreground">{t("workbench.itemCount", { count: log.imageCount })}</span>
                                        </span>
                                        <span className="min-w-0"><span className="line-clamp-2 block text-sm font-medium">{log.title}</span><span className="mt-1 block truncate text-xs text-muted-foreground">{log.time}</span></span>
                                    </button>
                                ))}
                                {historyLoading ? <HistorySkeleton count={logs.length ? 1 : 3} /> : null}
                                {!logs.length && !historyLoading && !historyFailed ? <div className="flex h-9 items-center px-2 text-sm text-muted-foreground">{t("workbench.noLogs")}</div> : null}
                            </div>
                            {historyFailed ? <HistoryLoadError onRetry={retryHistory} /> : null}
                        </section>

                        <div className={`grid min-h-[280px] min-w-0 flex-1 gap-4 ${settingsOpen || logsOpen ? "lg:grid-cols-[280px_minmax(0,1fr)]" : "lg:grid-cols-[340px_minmax(0,1fr)]"}`}>
                        <section className="flex min-w-0 flex-col" aria-label={t("imageWorkbench.references")}>
                            <div className="mb-2 flex h-8 items-center justify-between gap-1"><h2 className="text-base font-semibold">{t("imageWorkbench.references")}</h2><Tooltip title={t("workbench.clipboard")}><Button type="text" icon={<ClipboardPaste className="size-4" />} aria-label={t("workbench.clipboard")} onClick={() => void addReferencesFromClipboard()} /></Tooltip></div>
                            <div className={`flex min-h-[280px] flex-1 flex-wrap content-start gap-2 rounded-lg border p-2 transition-colors ${isReferenceDragActive ? "border-input bg-muted/40" : "border-border bg-card"}`} onDragEnter={(event) => { event.preventDefault(); dragDepthRef.current += 1; if (event.dataTransfer.types.includes("Files")) setIsReferenceDragActive(true); }} onDragOver={(event) => { event.preventDefault(); event.dataTransfer.dropEffect = "copy"; }} onDragLeave={(event) => { event.preventDefault(); dragDepthRef.current = Math.max(0, dragDepthRef.current - 1); if (!dragDepthRef.current) setIsReferenceDragActive(false); }} onDrop={(event) => { event.preventDefault(); dragDepthRef.current = 0; setIsReferenceDragActive(false); void addReferences(event.dataTransfer.files); }}>
                                <button type="button" onClick={() => fileInputRef.current?.click()} className="flex h-10 w-full items-center justify-center gap-2 rounded-md border border-border bg-muted/30 text-sm transition-colors hover:bg-muted/60 focus-visible:outline-2 focus-visible:outline-ring">
                                    <Upload className="size-4" />{t(references.length === 1 && prompt.includes("【背景参考图｜") ? "assets.uploadProduct" : "workbench.upload")}
                                </button>
                                {!references.length ? <div className="flex min-h-16 w-full items-center justify-center px-2 text-center text-xs text-muted-foreground">{t("imageWorkbench.noReferences")}</div> : null}
                                {references.map((item, index) => <div key={item.id} className="group relative size-20 shrink-0 overflow-hidden rounded-md"><ReferencePreview image={item} /><span className="pointer-events-none absolute left-1 top-1 rounded border border-border bg-card/90 px-1 text-[10px] text-foreground">{imageReferenceLabel(index)}</span><ReferenceOrderButtons index={index} total={references.length} flat onMove={(offset) => setReferences((value) => moveListItem(value, index, offset))} /><button type="button" aria-label={t("imageWorkbench.removeReference")} onClick={() => setReferences((value) => value.filter((ref) => ref.id !== item.id))} className="absolute right-1 top-1 flex size-6 items-center justify-center rounded border border-border bg-card/90 text-foreground opacity-0 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100"><Trash2 className="size-3.5" /></button></div>)}
                                {isReferenceDragActive ? <span className="w-full text-center text-xs text-muted-foreground">{t("imageWorkbench.dropReferences")}</span> : null}
                            </div>
                        </section>
                        <section className="flex min-w-0 flex-col" aria-label={t("workbench.results")}>
                            <div className="mb-2 flex h-8 items-center justify-between gap-3">
                                <h2 className="text-base font-semibold">{t("workbench.results")}</h2>
                                {running ? <Tag className="m-0">{t("workbench.waiting", { time: formatDuration(elapsedMs) })}</Tag> : null}
                            </div>
                            {selectedResult ? (
                                <>
                                    <div className={`grid min-h-[280px] flex-1 gap-3 ${results.length > 1 && !settingsOpen && !logsOpen ? "lg:grid-cols-[minmax(0,1fr)_180px] xl:grid-cols-[minmax(0,1fr)_220px]" : ""}`}>
                                        <div className="flex h-full min-h-[280px] items-center justify-center overflow-hidden rounded-lg border border-border bg-card">
                                            {selectedResult.status === "success" && selectedResult.image ? (
                                                selectedImageSrc ? <Image src={selectedImageSrc} preview={selectedResult.image.dataUrl ? { src: selectedResult.image.dataUrl } : false} alt={t("imageWorkbench.resultAlt", { count: selectedResultIndex + 1 })} style={{ width: "100%", height: "100%", objectFit: "contain" }} /> : <ImagePlus aria-hidden="true" className="size-8 text-muted-foreground" />
                                            ) : selectedResult.status === "failed" ? (
                                                <div className="flex max-w-sm flex-col items-center gap-3 px-5 text-center"><span className="font-medium">{t("workbench.failed")}</span><Typography.Paragraph ellipsis={{ rows: 4 }} className="!mb-0 !text-muted-foreground">{selectedResult.error}</Typography.Paragraph><Button onClick={() => void retryResult()}>{t("workbench.retry")}</Button></div>
                                            ) : (
                                                <div className="flex flex-col items-center gap-3 text-muted-foreground"><LoaderCircle className="size-8 animate-spin" />{t("workbench.generating")}</div>
                                            )}
                                        </div>
                                        {results.length > 1 ? <div className={`thin-scrollbar flex gap-2 overflow-x-auto ${settingsOpen || logsOpen ? "" : "lg:max-h-[min(40vh,480px)] lg:flex-col lg:overflow-y-auto lg:overflow-x-hidden"}`}>
                                            {results.map((result, index) => index === selectedResultIndex ? null : <button key={result.id} type="button" onClick={() => setSelectedResultIndex(index)} className={`flex h-28 w-36 shrink-0 items-center justify-center overflow-hidden rounded-lg border border-border bg-card transition-colors hover:border-input focus-visible:outline-2 focus-visible:outline-ring ${settingsOpen || logsOpen ? "" : "lg:h-36 lg:w-full"}`} aria-label={t("imageWorkbench.resultAlt", { count: index + 1 })}>
                                                {result.status === "success" && result.image ? <HistoryThumbnail image={result.image} className="size-full" /> : result.status === "failed" ? <span className="px-3 text-sm text-muted-foreground">{t("workbench.failed")}</span> : <LoaderCircle className="size-5 animate-spin text-muted-foreground" />}
                                            </button>)}
                                        </div> : null}
                                    </div>
                                    {selectedResult.status === "success" && selectedResult.image ? <div className="mt-3 flex flex-wrap gap-2">
                                        <Button size="large" icon={<Download className="size-4" />} onClick={() => downloadImage(selectedResult.image!, selectedResultIndex)}>{t("imageWorkbench.downloadOriginal")}</Button>
                                        <Button size="large" icon={<FolderPlus className="size-4" />} onClick={() => void saveResultToAssets(selectedResult.image!, selectedResultIndex)}>{t("common.addToAssets")}</Button>
                                        <Button size="large" icon={<PenLine className="size-4" />} onClick={() => void addResultToReferences(selectedResult.image!, selectedResultIndex)}>{t("imageWorkbench.addReference")}</Button>
                                        <Button size="large" type="primary" icon={<Sparkles className="size-4" />} loading={running} disabled={!canGenerate || running} onClick={() => void generate()}>{t("imageWorkbench.regenerate")}</Button>
                                    </div> : null}
                                </>
                            ) : (
                                <div className="flex min-h-[280px] flex-1 flex-col items-center justify-center rounded-lg border border-border bg-card px-6 text-center">
                                    <ImagePlus className="mb-3 size-10 text-muted-foreground" />
                                    <h3 className="text-base font-medium">{t("imageWorkbench.empty")}</h3>
                                    <p className="mt-1 text-sm text-muted-foreground">{t("imageWorkbench.emptyHint")}</p>
                                </div>
                            )}
                        </section>
                        </div>
                    </div>
                </main>
                <section ref={composerRef} style={{ height: composerHeight ?? undefined }} className="thin-scrollbar relative shrink-0 overflow-y-auto border-t border-border bg-card px-4 py-3 lg:px-6" aria-label={t("imageWorkbench.creationArea")}>
                    <div role="separator" tabIndex={0} aria-orientation="horizontal" aria-label={t("imageWorkbench.resizePrompt")} title={t("imageWorkbench.resizePrompt")} className="absolute inset-x-0 top-0 z-10 h-2 cursor-ns-resize touch-none focus-visible:outline-2 focus-visible:outline-ring" onPointerDown={(event) => { const height = composerRef.current?.getBoundingClientRect().height ?? 0; composerMinHeightRef.current ??= height; composerDragRef.current = { y: event.clientY, height }; event.currentTarget.setPointerCapture(event.pointerId); }} onPointerMove={(event) => { if (composerDragRef.current) resizeComposer(composerDragRef.current.height + composerDragRef.current.y - event.clientY); }} onPointerUp={(event) => { composerDragRef.current = null; event.currentTarget.releasePointerCapture(event.pointerId); }} onPointerCancel={() => { composerDragRef.current = null; }} onKeyDown={(event) => { if (event.key === "ArrowUp" || event.key === "ArrowDown") { event.preventDefault(); composerMinHeightRef.current ??= composerRef.current?.getBoundingClientRect().height ?? 0; resizeComposer((composerRef.current?.getBoundingClientRect().height ?? 0) + (event.key === "ArrowUp" ? 24 : -24)); } }} />
                    <div className="flex h-full min-h-[128px] w-full flex-col">
                        <div className="mb-2 flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
                            <div className="flex min-w-0 items-center gap-3">
                                <label htmlFor="image-prompt" className="text-sm font-semibold">{t("imageWorkbench.describe")}</label>
                                <div className="flex items-center gap-1 border-l border-border pl-2">
                                    <Tooltip title={t("workbench.viewPrompts")}><Button type="text" className="!size-8 !rounded-md !text-muted-foreground hover:!bg-muted/50 hover:!text-foreground" icon={<BookOpen className="size-4" />} aria-label={t("workbench.viewPrompts")} onClick={() => setPromptDialogOpen(true)} /></Tooltip>
                                    <Tooltip title={t("workbench.viewAssets")}><Button type="text" className="!size-8 !rounded-md !text-muted-foreground hover:!bg-muted/50 hover:!text-foreground" icon={<FolderPlus className="size-4" />} aria-label={t("workbench.viewAssets")} onClick={() => setAssetPickerOpen(true)} /></Tooltip>
                                </div>
                            </div>
                            <div className="flex min-w-0 items-center gap-2">
                                <span className="mr-1 hidden min-w-0 max-w-80 truncate text-xs text-muted-foreground sm:block">{configSummary}</span>
                                <Button type="text" aria-pressed={settingsOpen} className={`!h-9 !gap-2 !rounded-lg !px-3 !text-sm !text-muted-foreground hover:!bg-muted/50 hover:!text-foreground ${settingsOpen ? "!bg-muted/50" : ""}`} icon={<SlidersHorizontal className="size-4" />} onClick={() => { setLogsOpen(false); setSettingsOpen(true); }}>{t("workbench.settings")}</Button>
                                <Button type="primary" className="!h-9 !min-w-28 !gap-2 !rounded-lg !px-4 !text-sm !font-medium disabled:!border-transparent disabled:!bg-muted/60 disabled:!text-muted-foreground/50" icon={<Sparkles className="size-4" />} loading={running} disabled={!canGenerate || running} onClick={() => void generate()}>{t("workbench.generate")}{generationCount > 1 ? ` (${generationCount})` : ""}</Button>
                            </div>
                        </div>
                        <Input.TextArea id="image-prompt" value={prompt} onChange={(event) => setPrompt(event.target.value)} rows={4} placeholder={t("imageWorkbench.promptPlaceholder")} className="app-prompt-input !min-h-[96px] !flex-1" />
                    </div>
                </section>
                <input
                    ref={fileInputRef}
                    type="file"
                    accept="image/*"
                    multiple
                    className="hidden"
                    onChange={(event) => {
                        void addReferences(event.target.files);
                        event.target.value = "";
                    }}
                />
                <Drawer title={t("workbench.logs")} closable={{ placement: "end" }} extra={!historyLoading && !historyFailed ? <span className="text-sm text-muted-foreground">{logs.length}</span> : null} placement="right" size="min(420px, 100vw)" mask={false} open={logsOpen} onClose={() => setLogsOpen(false)} classNames={{ body: "thin-scrollbar !p-0 [&_.ant-btn]:!shadow-none" }} styles={{ wrapper: { boxShadow: "none" }, section: { borderLeft: "1px solid var(--border)" } }}>
                    <LogPanel
                        logs={logs}
                        historyLoading={historyLoading}
                        historyFailed={historyFailed}
                        onRetryHistory={retryHistory}
                        selectedLogIds={selectedLogIds}
                        activeLogId={previewLog?.id}
                        onSelectedLogIdsChange={setSelectedLogIds}
                        onCreateSession={createSession}
                        onDeleteSelected={() => setDeleteConfirmOpen(true)}
                        onPreviewLog={previewGenerationLog}
                    />
                </Drawer>
                <Drawer title={t("imageWorkbench.generationSettings")} closable={{ placement: "end" }} placement="right" size="min(420px, 100vw)" mask={false} open={settingsOpen} onClose={() => setSettingsOpen(false)} classNames={{ body: "[&_.ant-btn]:!shadow-none" }} styles={{ wrapper: { boxShadow: "none" }, section: { borderLeft: "1px solid var(--border)" } }}>
                    <GenerationSettings config={effectiveConfig} model={model} updateConfig={updateConfig} openConfigDialog={openConfigDialog} onClose={() => setSettingsOpen(false)} />
                </Drawer>
                <PromptSelectDialog open={promptDialogOpen} onOpenChange={setPromptDialogOpen} onSelect={setPrompt} flat />
                <AssetPickerModal open={assetPickerOpen} onInsert={insertPickedAsset} onClose={() => setAssetPickerOpen(false)} flat />
                <Modal title={t("workbench.deleteLogs")} open={deleteConfirmOpen} onCancel={() => setDeleteConfirmOpen(false)} onOk={deleteSelectedLogs} okText={t("common.delete")} okButtonProps={{ danger: true }} cancelText={t("common.cancel")} classNames={{ footer: "[&_.ant-btn]:!shadow-none" }} styles={{ container: { boxShadow: "none", border: "1px solid var(--border)" } }}>
                    {t("workbench.deleteLogsConfirm", { count: selectedLogIds.length })}
                </Modal>
            </div>
        </ConfigProvider>
    );
}

function GenerationSettings({ config, model, updateConfig, openConfigDialog, onClose }: { config: AiConfig; model: string; updateConfig: UpdateAiConfig; openConfigDialog: (shouldPromptContinue?: boolean) => void; onClose: () => void }) {
    const theme = canvasThemes[useThemeStore((state) => state.theme)];
    const { t } = useTranslation();

    return (
        <div className="space-y-6 pb-4">
            <div>
                <div className="mb-2 text-sm font-semibold">{t("workbench.model")}</div>
                <ModelPicker config={config} value={model} onChange={(value) => updateConfig("imageModel", value)} capability="image" fullWidth flat onMissingConfig={() => openConfigDialog(false)} />
            </div>
            <ImageSettingsPanel config={config} onConfigChange={(key, value) => updateConfig(key, value)} theme={theme} showTitle={false} className="space-y-4" maxCount={10} subtleSelection />
            <Button block size="large" onClick={onClose}>{t("imageWorkbench.finishSettings")}</Button>
        </div>
    );
}

function LogPanel({
    logs,
    historyLoading,
    historyFailed,
    onRetryHistory,
    selectedLogIds,
    activeLogId,
    onSelectedLogIdsChange,
    onCreateSession,
    onDeleteSelected,
    onPreviewLog,
}: {
    logs: GenerationLog[];
    historyLoading: boolean;
    historyFailed: boolean;
    onRetryHistory: () => void;
    selectedLogIds: string[];
    activeLogId?: string;
    onSelectedLogIdsChange: (ids: string[]) => void;
    onCreateSession: () => void;
    onDeleteSelected: () => void;
    onPreviewLog: (log: GenerationLog) => void;
}) {
    const { t } = useTranslation();
    const allSelected = Boolean(logs.length) && selectedLogIds.length === logs.length;
    const toggleAll = () => onSelectedLogIdsChange(allSelected ? [] : logs.map((log) => log.id));

    return (
        <>
            <div className="sticky top-0 z-10 flex items-center gap-1 border-b border-border bg-[var(--ant-color-bg-elevated)] px-4 py-2">
                <Button type="text" className="!h-8 !px-2" icon={<Plus className="size-4" />} onClick={onCreateSession}>
                    {t("workbench.new")}
                </Button>
                <Button type="text" className="!h-8 !px-2" icon={<CheckSquare className="size-4" />} disabled={!logs.length} onClick={toggleAll}>
                    {allSelected ? t("common.cancel") : t("workbench.selectAll")}
                </Button>
                <Button type="text" className="!ml-auto !h-8 !px-2" danger icon={<Trash2 className="size-4" />} disabled={!selectedLogIds.length} onClick={onDeleteSelected}>
                    {selectedLogIds.length ? `${t("common.delete")} (${selectedLogIds.length})` : t("common.delete")}
                </Button>
            </div>
            <div className="divide-y divide-border">
                {historyFailed ? <div className="px-6"><HistoryLoadError onRetry={onRetryHistory} /></div> : null}
                {logs.map((log) => (
                    <LogCard
                        key={log.id}
                        log={log}
                        selected={selectedLogIds.includes(log.id)}
                        active={activeLogId === log.id}
                        onSelectedChange={(checked) => onSelectedLogIdsChange(checked ? [...selectedLogIds, log.id] : selectedLogIds.filter((id) => id !== log.id))}
                        onClick={() => onPreviewLog(log)}
                    />
                ))}
                {historyLoading ? <HistorySkeleton count={logs.length ? 1 : 2} vertical /> : null}
                {!logs.length && !historyLoading && !historyFailed ? <div className="flex min-h-48 items-center justify-center px-6 text-center text-sm text-muted-foreground">{t("workbench.noLogs")}</div> : null}
            </div>
        </>
    );
}

function LogCard({ log, selected, active, onSelectedChange, onClick }: { log: GenerationLog; selected: boolean; active: boolean; onSelectedChange: (checked: boolean) => void; onClick: () => void }) {
    const { t } = useTranslation();
    const thumbnails = log.images.slice(0, 4);

    return (
        <div className={`flex items-start gap-3 px-6 py-3 transition-colors ${active ? "bg-muted" : "hover:bg-muted/50"}`}>
            <Checkbox className="mt-0.5" checked={selected} onChange={(event) => onSelectedChange(event.target.checked)} />
            <button type="button" className="min-w-0 flex-1 cursor-pointer text-left focus-visible:rounded-sm focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring" onClick={onClick}>
                <span className="block truncate text-sm font-medium">{log.title}</span>
                {thumbnails.length ? (
                    <span className="mt-2 flex gap-1 overflow-hidden">
                        {thumbnails.map((image) => (
                            <HistoryThumbnail key={image.id} image={image} className="size-9 shrink-0" />
                        ))}
                    </span>
                ) : null}
                <span className="mt-2 flex flex-wrap gap-x-2 gap-y-1 text-xs tabular-nums text-muted-foreground">
                    <span>{log.time}</span>
                    <span>{t("workbench.itemCount", { count: log.imageCount })}</span>
                    <span>{t("workbench.successCount", { count: log.successCount ?? log.imageCount })}</span>
                    {log.failCount > 0 ? <span className="text-destructive/80">{t("workbench.failCount", { count: log.failCount })}</span> : null}
                    <span>{formatDuration(log.durationMs)}</span>
                </span>
            </button>
        </div>
    );
}

function HistorySkeleton({ count, vertical = false }: { count: number; vertical?: boolean }) {
    const { t } = useTranslation();
    return (
        <div role="status" className={vertical ? "divide-y divide-border" : "flex shrink-0 gap-2.5"}>
            <span className="sr-only">{t("imageWorkbench.loadingLogs")}</span>
            {Array.from({ length: count }, (_, index) => (
                <div key={index} aria-hidden="true" className={vertical ? "flex items-start gap-3 px-6 py-3 motion-safe:animate-pulse" : "flex h-16 w-56 items-center gap-2.5 rounded-lg border border-border bg-card p-2 motion-safe:animate-pulse"}>
                    <div className={vertical ? "mt-0.5 size-4 shrink-0 rounded-sm bg-muted" : "h-full w-16 shrink-0 rounded-md bg-muted"} />
                    <div className="flex min-w-0 flex-1 flex-col gap-2">
                        <div className="h-3 w-4/5 rounded bg-muted" />
                        <div className="h-2.5 w-3/5 rounded bg-muted/70" />
                    </div>
                </div>
            ))}
        </div>
    );
}

function HistoryLoadError({ onRetry }: { onRetry: () => void }) {
    const { t } = useTranslation();
    return (
        <div className="flex h-9 shrink-0 items-center gap-1 text-xs text-muted-foreground">
            <span role="status">{t("imageWorkbench.loadLogsFailed")}</span>
            <Button type="text" size="small" onClick={onRetry}>{t("common.retry")}</Button>
        </div>
    );
}

function HistoryThumbnail({ image, className }: { image?: GeneratedImage; className: string }) {
    const containerRef = useRef<HTMLSpanElement>(null);
    const storageKey = image?.storageKey;
    const fallback = image?.dataUrl;
    const preview = useImagePreview(storageKey);
    const [resolved, setResolved] = useState<{ key: string; url: string }>();
    const [failedSrc, setFailedSrc] = useState<string>();
    useEffect(() => {
        const container = containerRef.current;
        if (!storageKey || !container || preview || resolved?.key === storageKey) return;
        const workspaceId = getActiveWorkspace()?.id;
        let active = true;
        const observer = new IntersectionObserver(([entry]) => {
            if (!entry.isIntersecting) return;
            observer.disconnect();
            void ensureImagePreview(storageKey, { cachedOnly: true }).then(async (cached) => {
                if (cached || !active || getActiveWorkspace()?.id !== workspaceId) return;
                const url = await resolveImageUrl(storageKey, fallback).catch(() => fallback || "");
                if (!active || getActiveWorkspace()?.id !== workspaceId) return;
                setResolved({ key: storageKey, url });
                if (url) void ensureImagePreview(storageKey);
            });
        });
        observer.observe(container);
        return () => { active = false; observer.disconnect(); };
    }, [storageKey, fallback, preview, resolved?.key]);
    const src = preview || (storageKey ? resolved?.key === storageKey && resolved.url : fallback);
    return (
        <span ref={containerRef} className={`flex items-center justify-center overflow-hidden rounded-md bg-muted ${className}`}>
            {src && src !== failedSrc ? <img src={src} alt="" loading="lazy" decoding="async" onError={() => setFailedSrc(src)} className="size-full object-cover" /> : <ImagePlus aria-hidden="true" className="size-4 text-muted-foreground" />}
        </span>
    );
}

function ReferencePreview({ image }: { image: ReferenceImage }) {
    const thumbnail = useImagePreview(image.storageKey) || image.dataUrl;
    return thumbnail
        ? <Image src={thumbnail} preview={image.dataUrl ? { src: image.dataUrl } : false} alt={image.name} width={80} height={80} style={{ objectFit: "cover" }} />
        : <span className="flex size-full items-center justify-center bg-muted"><ImagePlus aria-hidden="true" className="size-4 text-muted-foreground" /></span>;
}

async function readStoredLogs(store: ReturnType<typeof localforage.createInstance>) {
    const values = await readWorkspaceLogs<GenerationLog>("image-workbench", store, { reportError: false });
    return values.filter((log) => !log.taskId).map(normalizeLog);
}

async function resolveHistoryImage(image: { storageKey?: string; dataUrl: string }, workspaceId?: string) {
    const url = await resolveImageUrl(image.storageKey, image.dataUrl).catch(() => image.dataUrl);
    if (image.storageKey && getActiveWorkspace()?.id === workspaceId) void ensureImagePreview(image.storageKey);
    return url;
}

function imageTaskResults(task: GenerationTask): GenerationResult[] {
    const images = task.outputs.map((output): GeneratedImage => ({
        id: output.id, storageKey: output.storageKey,
        dataUrl: `/api/media/blob/${encodeURIComponent(output.storageKey)}?workspaceId=${encodeURIComponent(task.workspaceId)}`,
        durationMs: output.durationMs || 0, width: output.width || 0, height: output.height || 0,
        bytes: output.bytes, mimeType: output.mimeType,
    }));
    const results: GenerationResult[] = images.map((image) => ({ id: image.id, status: "success", image }));
    if (isGenerationTaskActive(task)) results.push({ id: task.id, status: "pending" });
    else if (task.status === "failed" || task.status === "needs_attention" || task.status === "partial" && task.failCount) {
        const error = generationTaskErrorText(task, task.status === "partial" ? i18n.t("canvas.projectPage.partialFailed") : i18n.t("workbench.generationFailed"));
        results.push({ id: task.id, status: "failed", error });
    }
    return results;
}

function imageTaskLog(task: GenerationTask): GenerationLog {
    const taskResults = imageTaskResults(task);
    const images = taskResults.flatMap((result) => result.image ? [result.image] : []);
    const createdAt = Date.parse(task.createdAt);
    const settings = task.settings;
    return {
        id: task.id, taskId: task.id, taskStatus: task.status, errorCode: task.errorCode,
        createdAt: Number.isFinite(createdAt) ? createdAt : Date.now(),
        title: task.prompt.slice(0, 12) || task.model, prompt: task.prompt,
        time: new Date(task.createdAt).toLocaleString(i18n.resolvedLanguage, { hour12: false }),
        model: task.model,
        config: { model: task.model, imageModel: task.model, quality: String(settings.quality || ""), size: String(settings.size || ""), count: String(settings.count || 1) },
        references: taskReferencesToWorkbench(task.workspaceId, task.references || []).images, durationMs: 0, successCount: task.successCount, failCount: task.failCount,
        imageCount: images.length, size: String(settings.size || ""), quality: String(settings.quality || ""),
        status: task.successCount ? "success" : "failed", images, taskResults, error: generationTaskErrorText(task),
    };
}

function normalizeLog(log: Partial<GenerationLog>): GenerationLog {
    const images = log.images || [];
    const config = normalizeLogConfig(log);
    return {
        id: log.id || nanoid(),
        createdAt: log.createdAt || Date.now(),
        title: log.title || log.model || i18n.t("workbench.untitled"),
        prompt: log.prompt || log.title || "",
        time: log.time || new Date().toLocaleString(i18n.resolvedLanguage, { hour12: false }),
        model: log.model || config.imageModel || "",
        config,
        references: log.references || [],
        durationMs: log.durationMs || 0,
        successCount: log.successCount ?? log.imageCount ?? images.length,
        failCount: log.failCount || 0,
        imageCount: log.imageCount ?? log.successCount ?? images.length,
        size: log.size || config.size || "",
        quality: log.quality || config.quality || "",
        status: log.status || "success",
        error: log.error,
        images,
    };
}

function serializeLog(log: GenerationLog): GenerationLog {
    return {
        ...log,
        references: log.references.map((item) => ({ ...item, dataUrl: item.storageKey ? "" : item.dataUrl })),
        images: log.images.map((image) => ({ ...image, dataUrl: image.storageKey ? "" : image.dataUrl })),
    };
}

function normalizeLogConfig(log: Partial<GenerationLog>): GenerationLogConfig {
    return {
        model: log.config?.model || log.model || "",
        imageModel: log.config?.imageModel || log.model || "",
        quality: log.config?.quality || log.quality || "",
        size: log.config?.size || log.size || "",
        count: log.config?.count || String(log.imageCount || log.successCount || 1),
    };
}
