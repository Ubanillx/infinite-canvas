import { useEffect, useRef, useState } from "react";
import { App, Button, Drawer, Dropdown, Grid, Input, Modal, Tooltip } from "antd";
import { ArrowDown, ArrowUp, AudioLines, Check, ChevronDown, Download, Ellipsis, FolderPlus, History, ImageIcon, ImagePlus, MessageSquarePlus, PanelRight, Paperclip, Pencil, SlidersHorizontal, Sparkles, Square, Trash2, Video, X } from "lucide-react";
import { nanoid } from "nanoid";
import { useTranslation } from "react-i18next";
import { useNavigate, useParams } from "react-router-dom";

import { AssetPickerModal, type InsertAssetPayload } from "@/components/canvas/asset-picker-modal";
import { ModelPicker } from "@/components/model-picker";
import { ImageSettingsPanel, imageQualityLabel } from "@/components/image-settings-panel";
import { AudioSettingsPanel } from "@/components/audio-settings-panel";
import { VideoSettingsPanel, videoResolutionLabel, videoSecondsLabel, videoSizeLabel } from "@/components/video-settings-panel";
import { useMediaDownload } from "@/hooks/use-media-download";
import { appendWorkbenchAssetPrompt, prepareWorkbenchAssetInsertion } from "@/lib/assets/asset-helpers";
import { syncBackgroundPrompt } from "@/lib/assets/backgrounds";
import { canvasThemes } from "@/lib/canvas-theme";
import { audioFormatLabel, audioSpeedLabel, audioVoiceLabel } from "@/lib/audio-generation";
import { imageReferenceLabel } from "@/lib/image-reference-prompt";
import { computeMediaSize, inferMediaRatio, inferMediaScale, parseAspectRatio, parsePixelSize } from "@/lib/media-size";
import { isSeedanceVideoConfig, normalizeSeedanceDuration, normalizeSeedanceRatio, normalizeSeedanceResolution } from "@/lib/seedance-video";
import { getActiveWorkspace } from "@/lib/workspace";
import { getGenerationTaskByRequestId, listGenerationTasks, resumeGenerationTask, submitGenerationTask } from "@/services/api/generation-tasks";
import { generationTaskErrorText } from "@/lib/generation-task-error";
import { requestImageQuestion, requestTextTools, type AiTextMessage } from "@/services/api/image";
import { imageToDataUrl, resolveImageUrl, uploadImage } from "@/services/image-storage";
import { resolveMediaUrl, uploadMediaFile } from "@/services/file-storage";
import { loadWorkspaceData, saveWorkspaceData } from "@/services/workspace-data";
import { useConfigStore, useEffectiveConfig, modelMatchesCapability, modelOptionLabel, resolveModelScript, type AiConfig } from "@/stores/use-config-store";
import { useThemeStore } from "@/stores/use-theme-store";
import { useAssetStore } from "@/stores/use-asset-store";
import { isGenerationTaskActive, SCRIPT_CONFIRMATION_CHANGED, type CreateGenerationTask, type GenerationTask, type GenerationTaskOutput, type GenerationTaskReference } from "@/types/generation-task";
import { acceptsReference, creationAgentTools, getNextStep, getStepState, imageCountLimit, mediaKinds, mediaLabels, parseToolArguments, readCreationPlan, readGenerationProposal, suggestedModel, suggestedSettings, type CreationPlan, type GenerationProposal, type MediaKind } from "./create-agent";
import { digestScript, finishSavedCreationScript, hasSavedScriptResult, startCreationScript } from "./creation-script";
import { ReplyMarkdown } from "./reply-markdown";
import { StreamingReply, type ReplyBuffer, type StreamingReplyHandle } from "./streaming-reply";

type Entry = { id: string; role: "user" | "assistant"; text: string; languageModel?: string; kind?: MediaKind; requestId?: string; references?: GenerationTaskReference[]; request?: CreateGenerationTask; draft?: boolean; cancelled?: boolean; suggestion?: GenerationProposal["suggestion"]; draftSettings?: Record<string, unknown>; scriptDigest?: string; submissionError?: string; replacementId?: string };
type Session = { id: string; title: string; createdAt: number; updatedAt: number; items: Entry[]; plans?: CreationPlan[]; languageModel?: string };
type Reference = GenerationTaskReference & { url: string };
type ComposerDraft = { prompt: string; references: Reference[]; languageModel?: string; sentEntryId?: string };
type Reply = { sessionId: string; userId: string; languageModel: string; buffer: ReplyBuffer; draft: ComposerDraft; status: "streaming" | "saving" | "stopped" | "failed"; error?: string; result?: Session };
type WorkbenchCache = { sessions: Session[]; tasks: GenerationTask[]; savedScriptResults: Set<string>; verifiedRejections: Set<string> };
const workbenchCache = new Map<string, WorkbenchCache>();

const newSession = (): Session => ({ id: nanoid(), title: "新创作", createdAt: Date.now(), updatedAt: Date.now(), items: [] });
const emptyComposer: ComposerDraft = { prompt: "", references: [] };
const planStatus = { pending: "待准备", confirm: "待确认", receipt: "待核对任务", running: "生成中", done: "已完成", halted: "已暂停" };
const historyPanelId = "create-history-panel";
const systemPrompt = "你是创作助手。用户讨论创意或询问能力时，直接简洁回答；生成所需的关键信息不明确时，先向用户确认。用户明确要生成单项图片、视频或音频时，调用对应工具准备确认卡，按用户要求提供模型和参数建议。需要按顺序执行多项生成时，只调用 create_plan 提供完整计划；需要使用前面步骤的结果时，用 referenceStep 指向该步骤。用户确认卡片后才提交生成。不要声称未确认的操作已执行。";

function generationSettings(kind: MediaKind, config: AiConfig) {
    if (kind === "image") return { quality: config.quality, size: config.size, count: Math.max(1, Math.min(imageCountLimit, Math.floor(Math.abs(Number(config.count)) || 1))), background: config.background, systemPrompt: config.systemPrompt };
    if (kind === "audio") return { voice: config.audioVoice, format: config.audioFormat, speed: config.audioSpeed, instructions: config.audioInstructions };
    return { size: config.size, resolution: config.vquality, seconds: config.videoSeconds, generateAudio: config.videoGenerateAudio === "true", watermark: config.videoWatermark === "true", mode: config.videoMode, systemPrompt: config.systemPrompt };
}

function imageDimensionLabel(size: string) {
    const pixels = parsePixelSize(size);
    if (!pixels) return parseAspectRatio(size) ? size : "自动尺寸";
    const ratio = inferMediaRatio(size);
    const scale = inferMediaScale(size);
    return computeMediaSize(scale, ratio) === `${pixels.width}x${pixels.height}`
        ? `${ratio} · ${scale.toUpperCase()}`
        : `${pixels.width} × ${pixels.height}`;
}

function videoSettingsDetails(config: AiConfig) {
    if (isSeedanceVideoConfig(config)) {
        const ratio = normalizeSeedanceRatio(config.size);
        return [ratio === "adaptive" ? "自适应" : ratio, normalizeSeedanceResolution(config.vquality), videoSecondsLabel(String(normalizeSeedanceDuration(config.videoSeconds)))];
    }
    return [videoSizeLabel(config.size), videoResolutionLabel(config.vquality), videoSecondsLabel(config.videoSeconds)];
}

function settingsConfig(kind: MediaKind, settings: Record<string, unknown> = {}): Partial<AiConfig> {
    const fields = kind === "image" ? { quality: "quality", size: "size", count: "count", background: "background", systemPrompt: "systemPrompt" }
        : kind === "audio" ? { voice: "audioVoice", format: "audioFormat", speed: "audioSpeed", instructions: "audioInstructions" }
            : { size: "size", resolution: "vquality", seconds: "videoSeconds", generateAudio: "videoGenerateAudio", watermark: "videoWatermark", mode: "videoMode", systemPrompt: "systemPrompt" };
    return Object.fromEntries(Object.entries(fields).flatMap(([source, target]) => settings[source] === undefined ? [] : [[target, String(settings[source])]]));
}

function resultReference(kind: MediaKind, output: GenerationTaskOutput): GenerationTaskReference {
    return { kind, storageKey: output.storageKey, name: "生成结果", mimeType: output.mimeType, width: output.width, height: output.height, durationMs: output.durationMs };
}

export default function CreatePage() {
    const { message, modal } = App.useApp();
    const { t } = useTranslation();
    const { sessionId } = useParams();
    const navigate = useNavigate();
    const { lg: dockHistory } = Grid.useBreakpoint();
    const config = useEffectiveConfig();
    const isAiConfigReady = useConfigStore((state) => state.isAiConfigReady);
    const openConfigDialog = useConfigStore((state) => state.openConfigDialog);
    const addAsset = useAssetStore((state) => state.addAsset);
    const download = useMediaDownload();
    const workspaceId = useRef(getActiveWorkspace()?.id || "").current;
    const initialCache = useRef(getActiveWorkspace()?.id === workspaceId ? workbenchCache.get(workspaceId) : undefined).current;
    const [workbench, setWorkbench] = useState<WorkbenchCache>(() => initialCache || { sessions: [], tasks: [], savedScriptResults: new Set(), verifiedRejections: new Set() });
    const { sessions, tasks, savedScriptResults, verifiedRejections } = workbench;
    const sessionsRef = useRef(sessions);
    const mountedRef = useRef(true);
    const workspaceLoadRef = useRef<Promise<{ sessions: Session[] } | null> | null>(null);
    const checkedRequestsRef = useRef(new Set<string>());
    const checkedScriptResultsRef = useRef(new Set<string>());
    const submitting = useRef(false);
    const persisting = useRef(false);
    const turn = useRef<AbortController | null>(null);
    const inputRef = useRef<HTMLInputElement>(null);
    const historyButtonRef = useRef<HTMLButtonElement>(null);
    const threadRef = useRef<HTMLDivElement>(null);
    const threadContentsRef = useRef<HTMLDivElement>(null);
    const streamingReplyRef = useRef<StreamingReplyHandle>(null);
    const followLatest = useRef(true);
    const displayedThread = useRef("");
    const [activeId, setActiveId] = useState(sessionId || "");
    const [ready, setReady] = useState(Boolean(initialCache));
    const [historyOpen, setHistoryOpen] = useState(false);
    const [saving, setSaving] = useState(false);
    const [busy, setBusy] = useState(false);
    const [replies, setReplies] = useState<Record<string, Reply>>({});
    const [showLatest, setShowLatest] = useState(false);
    const [composers, setComposers] = useState<Record<string, ComposerDraft>>({});
    const [loadError, setLoadError] = useState("");
    const [uploading, setUploading] = useState(false);
    const [assetPickerOpen, setAssetPickerOpen] = useState(false);
    const [renaming, setRenaming] = useState<Session | null>(null);
    const [renameValue, setRenameValue] = useState("");
    const [advanceFailed, setAdvanceFailed] = useState("");
    const active = sessions.find((session) => session.id === activeId);
    const activeReply = replies[activeId];
    const emptyConversation = !active?.items.length;
    const unresolved = active?.items.some((entry) => entry.requestId && !verifiedRejections.has(entry.requestId) && !tasks.some((task) => task.requestId === entry.requestId));
    const pendingPlan = active?.plans?.find((plan) => !plan.stopped && plan.steps.some((_, index) => getStepState(plan.entryIds[index], active.items, tasks) !== "done"));
    const nextStep = pendingPlan && active ? getNextStep(pendingPlan, active.items, tasks) : null;
    const advanceKey = nextStep && pendingPlan ? `${pendingPlan.sourceId}:${nextStep.index}` : "";
    const composer = composers[activeId] || emptyComposer;
    const { prompt, references } = composer;
    const languageModel = composer.languageModel || active?.languageModel || config.textModel;
    const hasLanguageModel = modelMatchesCapability(config, languageModel, "text");
    const canChooseLanguageModel = config.channels.some((channel) => channel.models.some((model) => model.capability === "text"));
    const languageScript = resolveModelScript(config, languageModel);
    const latestEntry = active?.items.at(-1);
    const latestEntryId = latestEntry?.id;
    const latestRequestId = latestEntry?.requestId;
    const latestTaskStatus = latestRequestId && tasks.find((task) => task.requestId === latestRequestId)?.status;
    const readOnly = getActiveWorkspace()?.role === "viewer";
    const composerDisabled = !ready || busy || saving || readOnly || !!activeReply?.result;

    function updateWorkbench(update: (current: WorkbenchCache) => WorkbenchCache) {
        if (getActiveWorkspace()?.id !== workspaceId) return;
        const next = update(workbenchCache.get(workspaceId) || workbench);
        workbenchCache.set(workspaceId, next);
        sessionsRef.current = next.sessions;
        if (mountedRef.current) setWorkbench(next);
    }

    function mergeTasks(current: GenerationTask[], incoming: GenerationTask[]) {
        const latest = new Map(current.map((task) => [task.id, task]));
        for (const task of incoming) {
            if (task.workspaceId === workspaceId && (!latest.has(task.id) || task.revision > latest.get(task.id)!.revision)) latest.set(task.id, task);
        }
        const next = [...latest.values()];
        return next.length === current.length && next.every((task, index) => task === current[index]) ? current : next;
    }

    function editComposer(update: (current: ComposerDraft) => Partial<ComposerDraft>) {
        setComposers((current) => {
            const draft = current[activeId] || emptyComposer;
            return { ...current, [activeId]: { ...draft, ...update(draft), sentEntryId: undefined } };
        });
    }

    function assertWritable() {
        const workspace = getActiveWorkspace();
        if (!workspace || workspace.id !== workspaceId) throw new Error("工作区已切换，请重新打开创作页");
        if (workspace.role === "viewer") throw new Error("当前工作区为只读，无法修改");
        if (!ready) throw new Error("正在读取创作记录，请稍后再试");
    }

    useEffect(() => {
        mountedRef.current = true;
        return () => { mountedRef.current = false; turn.current?.abort(); };
    }, []);

    useEffect(() => {
        const scroller = threadRef.current;
        if (!scroller) return;
        if (displayedThread.current !== activeId || followLatest.current) {
            scroller.scrollTop = scroller.scrollHeight;
            followLatest.current = true;
            setShowLatest(false);
        }
        displayedThread.current = activeId;
    }, [activeId, dockHistory, historyOpen, latestEntryId, latestRequestId, latestTaskStatus, ready]);

    useEffect(() => {
        const scroller = threadRef.current;
        const contents = threadContentsRef.current;
        if (!scroller || !contents) return;
        const observer = new ResizeObserver(() => {
            if (followLatest.current) scroller.scrollTop = scroller.scrollHeight;
            else setShowLatest(scroller.scrollHeight > scroller.scrollTop + scroller.clientHeight + 16);
        });
        observer.observe(contents);
        return () => observer.disconnect();
    }, [ready, activeId]);

    useEffect(() => {
        let mounted = true;
        const sessionsAtLoad = sessionsRef.current;
        workspaceLoadRef.current = loadWorkspaceData<{ sessions: Session[] }>("create-workbench", { reportError: !initialCache });
        Promise.all([
            workspaceLoadRef.current,
            listGenerationTasks(workspaceId),
        ]).then(([data, listed]) => {
            if (!mounted || getActiveWorkspace()?.id !== workspaceId) return;
            updateWorkbench((current) => ({ ...current,
                sessions: persisting.current || sessionsRef.current !== sessionsAtLoad ? current.sessions : data?.sessions || [],
                tasks: mergeTasks(current.tasks, listed),
            }));
            setReady(true);
        }).catch((error) => {
            if (mounted && getActiveWorkspace()?.id === workspaceId && !initialCache) setLoadError(error instanceof Error ? error.message : "读取创作记录失败");
        });
        return () => { mounted = false; };
    }, [workspaceId]);

    useEffect(() => {
        if (ready) setActiveId(sessionId && sessionsRef.current.some((session) => session.id === sessionId) ? sessionId : "");
    }, [sessionId, ready, sessions]);

    useEffect(() => {
        if (!ready || !active || getActiveWorkspace()?.id !== workspaceId) return;
        for (const entry of active.items) {
            const id = entry.requestId;
            if (!id) continue;
            const key = `${workspaceId}:${id}`;
            if (!tasks.some((task) => task.requestId === id) && !verifiedRejections.has(id) && !checkedRequestsRef.current.has(key)) {
                checkedRequestsRef.current.add(key);
                void getGenerationTaskByRequestId(workspaceId, id).then((task) => {
                    if (task) rememberTask(task);
                    else if (entry.submissionError) updateWorkbench((current) => ({ ...current, verifiedRejections: new Set([...current.verifiedRejections, id]) }));
                }).catch(() => { checkedRequestsRef.current.delete(key); });
            }
            if (entry.scriptDigest && !checkedScriptResultsRef.current.has(key)) {
                checkedScriptResultsRef.current.add(key);
                void hasSavedScriptResult(workspaceId, id).then((saved) => {
                    if (saved) updateWorkbench((current) => ({ ...current, savedScriptResults: new Set([...current.savedScriptResults, id]) }));
                }).catch(() => { checkedScriptResultsRef.current.delete(key); });
            }
        }
    }, [active, ready, tasks, verifiedRejections, workspaceId]);

    useEffect(() => {
        const requestIds = new Set(sessions.flatMap((session) => session.items.map((item) => item.requestId)));
        const activeIds = tasks.filter((task) => requestIds.has(task.requestId) && isGenerationTaskActive(task)).map((task) => task.requestId);
        if (!ready || !activeIds.length) return;
        let active = true;
        const timer = window.setInterval(() => {
            void Promise.allSettled(activeIds.map((id) => getGenerationTaskByRequestId(workspaceId, id)))
                .then((receipts) => {
                    if (!active || getActiveWorkspace()?.id !== workspaceId) return;
                    updateWorkbench((current) => ({ ...current, tasks: mergeTasks(current.tasks, receipts.flatMap((receipt) => receipt.status === "fulfilled" && receipt.value ? [receipt.value] : [])) }));
                });
        }, 2500);
        return () => { active = false; window.clearInterval(timer); };
    }, [ready, sessions, tasks, workspaceId]);

    async function persist(next: Session[]) {
        assertWritable();
        if (persisting.current) throw new Error("创作记录正在保存，请稍后再试");
        persisting.current = true;
        setSaving(true);
        try {
            await workspaceLoadRef.current;
            assertWritable();
            await saveWorkspaceData("create-workbench", { sessions: next }, { retryable: false, reconcileLostResponse: true });
            assertWritable();
            updateWorkbench((current) => ({ ...current, sessions: next }));
        } finally {
            persisting.current = false;
            setSaving(false);
        }
    }

    function saveSession(session: Session) {
        return persist([{ ...session, updatedAt: Date.now() }, ...sessionsRef.current.filter((item) => item.id !== session.id)]);
    }

    function clearReply(id: string) {
        setReplies((current) => {
            const next = { ...current };
            delete next[id];
            return next;
        });
    }

    async function saveReply(reply: Reply) {
        if (!reply.result) return;
        setReplies((current) => ({ ...current, [reply.sessionId]: { ...reply, status: "saving", error: undefined } }));
        try {
            const saved = sessionsRef.current.find((item) => item.id === reply.sessionId);
            if (!saved) throw new Error("创作记录已删除，无法保存回复");
            await saveSession({ ...reply.result, title: saved.title });
            clearReply(reply.sessionId);
            setComposers((current) => {
                const draft = current[reply.sessionId] || emptyComposer;
                return { ...current, [reply.sessionId]: {
                    ...draft,
                    sentEntryId: undefined,
                    prompt: draft.prompt === reply.draft.prompt ? "" : draft.prompt,
                    references: draft.references.filter((reference) => !reply.draft.references.includes(reference)),
                } };
            });
        } catch (error) {
            setReplies((current) => ({ ...current, [reply.sessionId]: { ...reply, status: "failed", error: error instanceof Error ? error.message : "保存回复失败" } }));
        }
    }

    function rememberTask(task: GenerationTask) {
        updateWorkbench((current) => ({ ...current, tasks: mergeTasks(current.tasks, [task]) }));
    }

    async function verifyRejectedRequest(requestId: string) {
        const task = await getGenerationTaskByRequestId(workspaceId, requestId);
        assertWritable();
        if (task) rememberTask(task);
        else updateWorkbench((current) => ({ ...current, verifiedRejections: new Set([...current.verifiedRejections, requestId]) }));
    }

    async function submitConfirmedRequest(sessionId: string, entry: Entry, lookupFirst = false, scriptConfig?: AiConfig) {
        const request = entry.request;
        if (!request) return;
        assertWritable();
        let submitted = false;
        try {
            const existing = lookupFirst ? await getGenerationTaskByRequestId(workspaceId, request.requestId) : null;
            assertWritable();
            submitted = !existing;
            const task = existing || (entry.scriptDigest
                ? await startCreationScript(workspaceId, request, sessionId, entry.scriptDigest, scriptConfig || structuredClone({ ...config, ...settingsConfig(request.kind as MediaKind, request.settings), model: request.model }), rememberTask, turn.current?.signal)
                : await submitGenerationTask(workspaceId, request, sessionId));
            assertWritable();
            rememberTask(task);
        } catch (error) {
            if (entry.scriptDigest && await hasSavedScriptResult(workspaceId, request.requestId)) updateWorkbench((current) => ({ ...current, savedScriptResults: new Set([...current.savedScriptResults, request.requestId]) }));
            assertWritable();
            const existing = await getGenerationTaskByRequestId(workspaceId, request.requestId).catch(() => undefined);
            assertWritable();
            if (existing) { rememberTask(existing); return; }
            const { status, code } = error as { status?: number; code?: string };
            // A validation response plus a successful lookup with no task is a known rejection.
            if (submitted && existing === null && (status === 400 || status === 413 || status === 422 || entry.scriptDigest && code === SCRIPT_CONFIRMATION_CHANGED)) {
                const saved = sessionsRef.current.find((session) => session.id === sessionId);
                const submissionError = error instanceof Error ? error.message : "生成请求未通过校验";
                if (saved) {
                    await saveSession({ ...saved, items: saved.items.map((item) => item.id === entry.id ? { ...item, submissionError } : item) });
                    // Once the rejected intent is saved, stale clients cannot start it. Check for a task that raced with that save.
                    await verifyRejectedRequest(request.requestId);
                }
            }
            throw error;
        }
    }

    async function saveEntry(session: Session, entry: Entry) {
        const next = { ...session, title: session.items.length ? session.title : entry.text.slice(0, 30), updatedAt: Date.now(), items: [...session.items, entry] };
        await saveSession(next);
        setActiveId(next.id);
        navigate(`/create/history/${encodeURIComponent(next.id)}`, { replace: true });
        return next;
    }

    async function openPlanStep(session: Session, plan: CreationPlan, output?: GenerationTaskOutput) {
        if (submitting.current || persisting.current) return;
        const saved = sessionsRef.current.find((item) => item.id === session.id);
        const currentPlan = saved?.plans?.find((item) => item.sourceId === plan.sourceId);
        if (!saved || !currentPlan) return;
        const next = getNextStep(currentPlan, saved.items, tasks);
        if (!next || next.step.referenceStep && !output) return;
        if (output && !next.outputs.some((item) => item.storageKey === output.storageKey)) return;
        const source = saved.items.find((entry) => entry.id === plan.sourceId);
        const refs = (source?.references || []).filter((reference) => acceptsReference(next.step.kind, reference.kind));
        if (output && next.step.referenceStep) {
            const reference = resultReference(plan.steps[next.step.referenceStep - 1].kind, output);
            if (!refs.some((item) => item.storageKey === reference.storageKey)) refs.push(reference);
        }
        const key = `${plan.sourceId}:${next.index}`;
        const entry: Entry = { id: key, role: "assistant", kind: next.step.kind, text: next.step.prompt, suggestion: next.step.suggestion, references: refs, draft: true };
        const plans = saved.plans!.map((item) => item === currentPlan ? { ...item, entryIds: [...item.entryIds, entry.id] } : item);
        try {
            await saveSession({ ...saved, plans, items: [...saved.items, entry] });
            setAdvanceFailed("");
        } catch (error) {
            setAdvanceFailed(key);
            message.error(error instanceof Error ? error.message : "下一步准备失败");
        }
    }

    useEffect(() => {
        if (!active || !pendingPlan || !nextStep || !ready || busy || saving || readOnly || advanceFailed === advanceKey) return;
        if (!nextStep.step.referenceStep || nextStep.outputs.length === 1) void openPlanStep(active, pendingPlan, nextStep.outputs[0]);
    }, [active, advanceFailed, advanceKey, busy, nextStep, pendingPlan, readOnly, ready, saving]);

    async function stopPlan(plan: CreationPlan) {
        if (!active || submitting.current || persisting.current) return;
        const saved = sessionsRef.current.find((item) => item.id === active.id);
        if (!saved) return;
        const entries = new Set(plan.entryIds);
        try {
            await saveSession({ ...saved,
                plans: saved.plans?.map((item) => item.sourceId === plan.sourceId ? { ...item, stopped: true } : item),
                items: saved.items.map((entry) => entries.has(entry.id) && entry.draft ? { ...entry, draft: false, cancelled: true } : entry),
            });
        } catch (error) { message.error(error instanceof Error ? error.message : "结束计划失败"); }
    }

    async function addFiles(files: FileList | null) {
        if (!files?.length || submitting.current || uploading || readOnly) return;
        setUploading(true);
        try {
            assertWritable();
            const uploaded = await Promise.all(Array.from(files).map(async (file) => {
                assertWritable();
                if (file.type.startsWith("image/")) {
                    const image = await uploadImage(file);
                    assertWritable();
                    if (!image.storageKey) throw new Error("图片保存失败");
                    return { kind: "image" as const, storageKey: image.storageKey, name: file.name, mimeType: image.mimeType, width: image.width, height: image.height, url: image.url };
                }
                const kind = file.type.startsWith("video/") ? "video" : file.type.startsWith("audio/") ? "audio" : null;
                if (!kind) throw new Error("仅支持图片、视频和音频参考素材");
                const media = await uploadMediaFile(file, `${kind}-reference`);
                assertWritable();
                return { kind, storageKey: media.storageKey, name: file.name, mimeType: media.mimeType, width: media.width, height: media.height, durationMs: media.durationMs, url: media.url };
            }));
            editComposer((current) => ({ references: [...current.references, ...uploaded] }));
        } catch (error) { message.error(error instanceof Error ? error.message : "参考素材上传失败"); }
        finally { setUploading(false); if (inputRef.current) inputRef.current.value = ""; }
    }

    async function insertPickedAsset(payload: InsertAssetPayload) {
        if (composerDisabled || uploading || submitting.current) return;
        setUploading(true);
        try {
            assertWritable();
            const result = await prepareWorkbenchAssetInsertion(payload, workspaceId);
            assertWritable();
            editComposer((draft) => {
                if ("text" in result) return { prompt: appendWorkbenchAssetPrompt(draft.prompt, result.text) };
                const label = imageReferenceLabel(draft.references.filter((reference) => reference.kind === "image").length);
                return {
                    references: [...draft.references, result.reference],
                    prompt: result.promptBlock ? appendWorkbenchAssetPrompt(draft.prompt, result.promptBlock(label)) : draft.prompt,
                };
            });
            setAssetPickerOpen(false);
            message.success(t("canvas.assetPicker.inserted"));
        } catch (error) { message.error(error instanceof Error ? error.message : t("assets.addFailed")); }
        finally { setUploading(false); }
    }

    async function send() {
        const text = prompt.trim();
        if (!text || submitting.current || persisting.current || uploading || !ready) return;
        if (activeReply?.result) return void message.warning("请先保存已收到的回复");
        if (unresolved) return void message.warning("请先核对上一条生成任务，再继续提交");
        if (pendingPlan) return void message.warning("请先完成或结束当前创作计划");
        try { assertWritable(); } catch (error) { return void message.error(error instanceof Error ? error.message : "工作区不可写"); }
        if (!hasLanguageModel || !isAiConfigReady(config, languageModel)) { openConfigDialog(true); return; }
        followLatest.current = true;
        submitting.current = true;
        setBusy(true);
        const session = active || newSession();
        const capturedReferences = references.map(({ url: _url, ...reference }) => reference);
        const last = session.items.at(-1);
        const retryEntry = last && last.id === composer.sentEntryId && last.languageModel === languageModel ? last : undefined;
        const entry: Entry = retryEntry || { id: nanoid(), role: "user", text, languageModel, references: capturedReferences };
        const controller = new AbortController();
        turn.current = controller;
        const reply: Reply = { sessionId: session.id, userId: entry.id, languageModel, buffer: { current: "" }, draft: composer, status: "streaming" };
        const onDelta = (value: string) => {
            if (turn.current !== controller || controller.signal.aborted || getActiveWorkspace()?.id !== workspaceId) return;
            reply.buffer.current = value;
            streamingReplyRef.current?.refresh();
        };
        try {
            const updated = retryEntry ? session : await saveEntry({ ...session, languageModel }, entry);
            controller.signal.throwIfAborted();
            setReplies((current) => ({ ...current, [updated.id]: reply }));
            if (!retryEntry) setComposers((current) => {
                const draft = current[activeId] || emptyComposer;
                const next = { ...current, [updated.id]: draft === composer ? { ...draft, sentEntryId: entry.id } : draft };
                if (activeId !== updated.id) delete next[activeId];
                return next;
            });
            const messages: AiTextMessage[] = await Promise.all(updated.items.filter((item) => !item.kind || item.role === "user").map(async (item) => {
                if (item.kind || !item.references?.length) return { role: item.role, content: item.text };
                const otherMedia = item.references.filter((reference) => reference.kind !== "image");
                const content = otherMedia.length ? `${item.text}\n附带参考素材：${otherMedia.map((reference) => `${reference.kind === "video" ? "视频" : "音频"} ${reference.name || "未命名"}`).join("、")}。仅提供名称，无法直接读取其内容。` : item.text;
                const images = await Promise.all(item.references.filter((reference) => reference.kind === "image").map((reference) => imageToDataUrl({ storageKey: reference.storageKey }, { signal: controller.signal })));
                if (images.some((image) => !image)) throw new Error("参考图片无法读取，请重新上传");
                return { role: item.role, content: [{ type: "text" as const, text: content }, ...images.map((url) => ({ type: "image_url" as const, image_url: { url } }))] };
            }));
            assertWritable();
            controller.signal.throwIfAborted();
            let resultSession: Session;
            if (languageScript) {
                const answer = await requestImageQuestion({ ...config, model: languageModel }, messages, onDelta, { signal: controller.signal });
                controller.signal.throwIfAborted();
                reply.buffer.current = answer;
                resultSession = { ...updated, items: [...updated.items, { id: nanoid(), role: "assistant", text: answer }] };
            } else {
                const result = await requestTextTools({ ...config, model: languageModel }, [{ role: "system", content: systemPrompt }, ...messages], creationAgentTools, { signal: controller.signal, onDelta });
                controller.signal.throwIfAborted();
                const response: Entry[] = [];
                if (result.content) response.push({ id: nanoid(), role: "assistant", text: result.content });
                const plan = result.toolCalls.filter((call) => call.function.name === "create_plan").map((call) => readCreationPlan(parseToolArguments(call.function.arguments))).find((steps) => steps !== null);
                for (const call of plan ? [] : result.toolCalls) {
                    const kind = mediaKinds.find((item) => call.function.name === `generate_${item}`);
                    const draft = kind && readGenerationProposal(kind, parseToolArguments(call.function.arguments));
                    if (draft) response.push({ id: nanoid(), role: "assistant", text: draft.prompt, kind: draft.kind, suggestion: draft.suggestion, references: capturedReferences.filter((reference) => acceptsReference(draft.kind, reference.kind)), draft: true });
                }
                if (!response.length && !plan) response.push({ id: nanoid(), role: "assistant", text: "模型没有返回可用内容，请重试。" });
                reply.buffer.current = result.content;
                resultSession = { ...updated, items: [...updated.items, ...response], plans: plan ? [...(updated.plans || []), { sourceId: entry.id, steps: plan, entryIds: [] }] : updated.plans };
            }
            await saveReply({ ...reply, result: resultSession });
        } catch (error) {
            const stopped = controller.signal.aborted;
            const reason = error instanceof Error ? error.message : "请求未完成，请重试";
            if (getActiveWorkspace()?.id === workspaceId && sessionsRef.current.some((item) => item.id === reply.sessionId && item.items.some((saved) => saved.id === reply.userId))) {
                setReplies((current) => ({ ...current, [reply.sessionId]: { ...reply, status: stopped ? "stopped" : "failed", error: stopped ? undefined : reason } }));
            } else if (!stopped) message.error(reason);
        }
        finally { turn.current = null; submitting.current = false; setBusy(false); }
    }

    async function confirmDraft(entry: Entry, text: string, selected: string, draftConfig: AiConfig, draftReferences: GenerationTaskReference[]) {
        if (!active || !entry.kind || !text.trim() || submitting.current || persisting.current || unresolved) return;
        const saved = sessionsRef.current.find((item) => item.id === active.id);
        if (!saved?.items.some((item) => item.id === entry.id && item.draft)) return;
        try { assertWritable(); } catch (error) { return void message.error(error instanceof Error ? error.message : "工作区不可写"); }
        if (!modelMatchesCapability(config, selected, entry.kind) || !isAiConfigReady(config, selected)) { openConfigDialog(true); return; }
        submitting.current = true;
        setBusy(true);
        const controller = new AbortController();
        turn.current = controller;
        try {
            const confirmedConfig = structuredClone({ ...draftConfig, model: selected });
            const request: CreateGenerationTask = { requestId: nanoid(), kind: entry.kind, prompt: text.trim(), model: selected, settings: generationSettings(entry.kind, confirmedConfig), references: draftReferences };
            const script = resolveModelScript(confirmedConfig, selected);
            const digest = script ? await digestScript(script) : undefined;
            const confirmed = { ...entry, text: request.prompt, references: draftReferences, draft: false, requestId: request.requestId, request, scriptDigest: digest };
            await saveSession({ ...saved, items: saved.items.map((item) => item.id === entry.id ? confirmed : item) });
            await submitConfirmedRequest(saved.id, confirmed, false, confirmedConfig);
        } catch (error) { message.error(error instanceof Error ? error.message : "请求未完成，请核对记录后重试"); }
        finally { turn.current = null; submitting.current = false; setBusy(false); }
    }

    async function recoverRequest(entry: Entry) {
        if (!active || !entry.request || submitting.current || persisting.current) return;
        submitting.current = true;
        setBusy(true);
        const controller = new AbortController();
        turn.current = controller;
        try {
            if (entry.scriptDigest && savedScriptResults.has(entry.request.requestId)) {
                const task = await finishSavedCreationScript(workspaceId, entry.request.requestId, controller.signal);
                assertWritable();
                rememberTask(task);
                updateWorkbench((current) => {
                    const savedScriptResults = new Set(current.savedScriptResults);
                    savedScriptResults.delete(entry.request!.requestId);
                    return { ...current, savedScriptResults };
                });
            } else if (entry.submissionError) await verifyRejectedRequest(entry.request.requestId);
            else await submitConfirmedRequest(active.id, entry, true);
        } catch (error) { message.error(error instanceof Error ? error.message : "任务核对失败"); }
        finally { turn.current = null; submitting.current = false; setBusy(false); }
    }

    async function cancelDraft(entry: Entry) {
        if (!active || submitting.current || persisting.current) return;
        const saved = sessionsRef.current.find((item) => item.id === active.id);
        if (!saved?.items.some((item) => item.id === entry.id && item.draft)) return;
        try {
            await saveSession({ ...saved, items: saved.items.map((item) => item.id === entry.id ? { ...item, draft: false, cancelled: true } : item) });
        } catch (error) { message.error(error instanceof Error ? error.message : "取消失败"); }
    }

    async function retryDraft(entry: Entry, task: GenerationTask | undefined, plan?: CreationPlan) {
        if (!active || submitting.current || persisting.current) return;
        const saved = sessionsRef.current.find((item) => item.id === active.id);
        const index = plan?.entryIds.indexOf(entry.id) ?? -1;
        if (!saved || !entry.kind || !saved.items.some((item) => item.id === entry.id && !item.replacementId) || plan && (index < 0 || !saved.plans?.some((item) => item.sourceId === plan.sourceId && !item.stopped && item.entryIds[index] === entry.id))) return;
        try {
            if (task?.status === "needs_attention") {
                assertWritable();
                submitting.current = true;
                setBusy(true);
                try {
                    const resumed = await resumeGenerationTask(workspaceId, task.id);
                    assertWritable();
                    rememberTask(resumed);
                } finally { submitting.current = false; setBusy(false); }
            } else if (entry.cancelled || entry.requestId && verifiedRejections.has(entry.requestId) || task?.status === "failed") {
                const draft: Entry = { id: nanoid(), role: "assistant", text: entry.text, kind: entry.kind, suggestion: entry.request ? { model: entry.request.model } : entry.suggestion, draftSettings: entry.request?.settings || entry.draftSettings, references: entry.references, draft: true };
                const plans = saved.plans?.map((item) => item.sourceId === plan?.sourceId ? { ...item, entryIds: item.entryIds.map((id, current) => current === index ? draft.id : id) } : item);
                const items = saved.items.map((item) => item.id === entry.id ? { ...item, replacementId: draft.id } : item);
                await saveSession({ ...saved, plans, items: [...items, draft] });
            }
        } catch (error) { message.error(error instanceof Error ? error.message : "无法恢复此步骤"); }
    }

    async function useResultAsReference(output: GenerationTask["outputs"][number], kind: MediaKind) {
        try {
            assertWritable();
            const url = kind === "image" ? await resolveImageUrl(output.storageKey) : await resolveMediaUrl(output.storageKey);
            assertWritable();
            if (!url) throw new Error("无法读取生成结果");
            editComposer((current) => ({ references: [...current.references, { ...resultReference(kind, output), url }] }));
            message.success("已添加参考素材");
        } catch (error) { message.error(error instanceof Error ? error.message : "添加参考素材失败"); }
    }

    function startNewCreation() {
        if (!ready) return;
        setHistoryOpen(false);
        navigate("/create");
        setComposers((current) => ({ ...current, "": emptyComposer }));
    }

    const deleteSession = (session: Session) => modal.confirm({
        title: "删除创作记录？", content: session.title, okText: "删除", cancelText: "取消", okButtonProps: { danger: true },
        onOk: async () => {
            const next = sessionsRef.current.filter((item) => item.id !== session.id);
            await persist(next);
            clearReply(session.id);
            if (activeId === session.id) navigate("/create");
        },
    });

    async function saveAsset(output: GenerationTask["outputs"][number], title: string) {
        try {
            assertWritable();
            const url = await resolveImageUrl(output.storageKey);
            assertWritable();
            if (!url) throw new Error("无法读取生成结果");
            const metadata = { source: "create-page", prompt: title };
            const common = { title: title.slice(0, 30), tags: [], source: "创作", metadata };
            addAsset({ ...common, kind: "image", coverUrl: url, data: { dataUrl: url, storageKey: output.storageKey, width: output.width || 0, height: output.height || 0, bytes: output.bytes, mimeType: output.mimeType } });
            message.success("已加入资产");
        } catch (error) { message.error(error instanceof Error ? error.message : "保存资产失败"); }
    }

    if (loadError) return <div className="flex h-full items-center justify-center gap-3 p-6"><span role="alert">{loadError}</span><Button onClick={() => window.location.reload()}>重新加载</Button></div>;
    if (!ready && sessionId) return <div role="status" className="flex h-full items-center justify-center text-sm text-muted-foreground">正在读取创作记录…</div>;

    const closeHistory = () => {
        setHistoryOpen(false);
        if (dockHistory) historyButtonRef.current?.focus();
    };
    const historyContents = !ready ? <div role="status" className="py-6 text-center text-sm text-muted-foreground">正在读取创作记录…</div> : !sessions.length ? <div className="mx-auto max-w-56 px-2 pt-[min(14vh,7rem)] text-center">
        <span className="mx-auto mb-3 grid size-10 place-items-center rounded-xl bg-muted text-muted-foreground" aria-hidden><History size={18} /></span>
        <p className="text-sm font-medium">暂无创作记录</p>
        <p className="mt-1.5 text-sm leading-relaxed text-muted-foreground">开始创作后即可查看记录。</p>
    </div> : <ul className="m-0 list-none space-y-1 p-0">
        {sessions.map((session) => <li key={session.id} className={`flex min-w-0 items-center gap-1 rounded-lg p-1 ${activeId === session.id ? "bg-muted" : "hover:bg-muted/50"}`}>
            <button type="button" aria-current={activeId === session.id ? "page" : undefined} className="min-w-0 flex-1 truncate rounded-md px-2 py-2 text-left text-sm disabled:opacity-50" disabled={busy || saving || uploading} onClick={() => { closeHistory(); navigate(`/create/history/${encodeURIComponent(session.id)}`); }}>{session.title}</button>
            {!readOnly && <>
                <Tooltip title="重命名"><Button type="text" size="small" icon={<Pencil size={14} />} aria-label="重命名创作记录" disabled={busy || saving} onClick={() => { setRenaming(session); setRenameValue(session.title); }} /></Tooltip>
                <Tooltip title="删除"><Button type="text" size="small" icon={<Trash2 size={14} />} aria-label="删除创作记录" disabled={busy || saving} onClick={() => deleteSession(session)} /></Tooltip>
            </>}
        </li>)}
    </ul>;

    return <main className="flex h-full min-h-0 flex-col bg-background text-foreground">
        <header className="flex h-14 shrink-0 items-center justify-between gap-2 border-b border-border bg-card px-2 sm:gap-4 sm:px-5">
            <h1 title={active?.title} className="!mb-0 min-w-0 truncate text-sm font-semibold sm:text-base">{active?.title || "对话创作"}</h1>
            <div className="flex shrink-0 items-center gap-1 sm:gap-2">
                <Button aria-label="新建创作" icon={<MessageSquarePlus size={16} />} onClick={startNewCreation} disabled={composerDisabled || uploading}>
                    <span className="hidden sm:inline">新建创作</span>
                </Button>
                <Button ref={historyButtonRef} type="text" aria-label="创作记录" aria-expanded={historyOpen} aria-controls={historyOpen ? historyPanelId : undefined} icon={<PanelRight size={16} />} className={historyOpen ? "!bg-muted" : undefined} onClick={() => setHistoryOpen((open) => !open)} onKeyDown={(event) => { if (event.key === "Escape" && dockHistory && historyOpen) closeHistory(); }}>
                    <span className="hidden sm:inline">创作记录</span>
                </Button>
            </div>
        </header>
        {!dockHistory && <Drawer title="创作记录" placement="right" size="min(360px, 100vw)" open={historyOpen} onClose={closeHistory} classNames={{ body: "thin-scrollbar" }}>
            <div id={historyPanelId}>{historyContents}</div>
        </Drawer>}
        <div className="flex min-h-0 flex-1">
        <div className={`flex min-h-0 min-w-0 flex-1 flex-col ${emptyConversation ? "thin-scrollbar overflow-y-auto pb-[min(10vh,7rem)]" : ""}`}>
        <div ref={threadRef} className={emptyConversation ? "mt-auto shrink-0 px-3 pt-5 sm:px-5" : "thin-scrollbar min-h-0 flex-1 overflow-y-auto px-3 sm:px-5"} onScroll={(event) => {
            const element = event.currentTarget;
            followLatest.current = element.scrollHeight - element.scrollTop - element.clientHeight <= 16;
            setShowLatest(!followLatest.current);
        }}>
            <div ref={threadContentsRef} className="mx-auto max-w-3xl space-y-4 py-5 sm:py-6">
                {emptyConversation ? <div className="text-center">
                    <div className="mx-auto mb-4 grid size-10 place-items-center rounded-xl border border-border bg-card"><Sparkles size={19} aria-hidden /></div>
                    <h2 className="text-2xl font-semibold sm:text-[28px]">开始创作</h2>
                    <p className="mt-2 text-sm text-muted-foreground">和助手聊聊你想做什么，准备好后再确认生成。</p>
                </div> : active && active.items.map((entry, index) => {
                    const task = tasks.find((item) => item.requestId === entry.requestId);
                    const plan = active.plans?.find((item) => item.sourceId === entry.id);
                    const stepStates = plan?.steps.map((_, step) => getStepState(plan.entryIds[step], active.items, tasks));
                    const entryPlan = active.plans?.find((item) => item.entryIds.includes(entry.id));
                    const stepTitle = entryPlan?.steps[entryPlan.entryIds.indexOf(entry.id)]?.title;
                    const owner = pendingPlan?.entryIds.includes(entry.id) ? pendingPlan : null;
                    const canResume = task?.status === "needs_attention" && ["archive_failed", "poll_error", "poll_exhausted", "configuration_changed"].includes(task.errorCode || "");
                    const selectingResult = nextStep?.step.referenceStep && pendingPlan?.entryIds[nextStep.step.referenceStep - 1] === entry.id && nextStep.outputs.length > 1;
                    const rejected = Boolean(!task && entry.requestId && verifiedRejections.has(entry.requestId));
                    const scriptPending = Boolean(entry.scriptDigest && task?.status === "needs_attention");
                    const user = entry.role === "user";
                    const startsAssistantGroup = !user && active.items[index - 1]?.role !== "assistant";
                    const turnModel = startsAssistantGroup ? active.items[index - 1]?.languageModel : undefined;
                    const generatedWith = !entry.draft && (task?.model || entry.request?.model);
                    const compactResult = task?.status === "succeeded" && task.outputs.length > 0 && !!entry.kind;
                    return <article key={entry.id} className={user ? "space-y-3" : "grid grid-cols-[1.75rem_minmax(0,1fr)] items-start gap-2 sm:gap-3"}>
                        {startsAssistantGroup && <span className="grid size-7 place-items-center rounded-lg border border-border bg-card" aria-hidden><Sparkles size={14} /></span>}
                        <div className={`min-w-0 space-y-2 ${user ? "" : "col-start-2"}`}>
                            <div className={startsAssistantGroup ? "flex min-h-7 min-w-0 items-center gap-2 text-sm font-medium" : "sr-only"}>
                                <span className="shrink-0">{user ? "你" : "创作助手"}</span>
                                {turnModel && <span className="truncate text-xs font-normal text-muted-foreground" title={modelOptionLabel(config, turnModel)}>{modelOptionLabel(config, turnModel)}</span>}
                            </div>
                            {entry.draft && entry.kind ? <GenerationDraft entry={entry} kind={entry.kind} title={stepTitle} config={config} disabled={composerDisabled} readOnly={readOnly} confirmationBlocked={Boolean(unresolved)} onCancel={() => void cancelDraft(entry)} onConfirm={(text, selected, draftConfig, refs) => void confirmDraft(entry, text, selected, draftConfig, refs)} /> :
                                user ? <div className="ml-auto w-fit max-w-full whitespace-pre-wrap break-words rounded-xl rounded-br-sm bg-muted px-3 py-2.5 text-sm leading-relaxed sm:max-w-[90%] sm:px-4">{entry.text}</div> :
                                    <div className={compactResult ? "text-muted-foreground" : undefined}><ReplyMarkdown text={entry.text} />{entry.cancelled && <span className="text-xs text-muted-foreground">已取消</span>}</div>}
                            {generatedWith && <div className={`break-words text-xs text-muted-foreground ${user ? "text-right" : ""}`}>生成模型 · {modelOptionLabel(config, generatedWith)}</div>}
                            {plan && stepStates && <section aria-label="创作计划" className="relative space-y-1.5 rounded-xl border border-border bg-card px-3 py-2 text-sm sm:px-4">
                                <details className="group/plan">
                                    <summary className="cursor-pointer list-none rounded-sm pr-20 [&::-webkit-details-marker]:hidden">
                                        <span className="flex min-h-8 flex-wrap items-center gap-x-2 gap-y-0.5">
                                            <ChevronDown size={14} className="shrink-0 group-open/plan:rotate-180" aria-hidden />
                                            <span className="font-medium">创作计划</span>
                                            <span className="text-xs text-muted-foreground">{stepStates.filter((state) => state === "done").length}/{stepStates.length} 步已完成</span>
                                        </span>
                                    </summary>
                                    <ol className="m-0 list-none p-0">{plan.steps.map((step, index) => {
                                        const state = stepStates[index];
                                        return <li className="flex items-center gap-2 border-t border-border py-2" key={index}>
                                            <span className="grid size-6 shrink-0 place-items-center rounded-full bg-muted text-xs text-muted-foreground" aria-hidden>{state === "done" ? <Check size={13} /> : index + 1}</span>
                                            <span className="min-w-0 flex-1 break-words">{step.title}</span>
                                            <span className={`shrink-0 rounded px-1.5 py-0.5 text-xs ${state === "confirm" || state === "receipt" ? "bg-muted font-medium" : "text-muted-foreground"}`}>{planStatus[state]}</span>
                                        </li>;
                                    })}</ol>
                                </details>
                                <div className="!mt-0 absolute right-3 top-2 flex h-8 items-center sm:right-4">{plan.stopped ? <span className="text-xs text-muted-foreground">已结束</span> : pendingPlan === plan && !readOnly ? <Button type="text" size="small" disabled={composerDisabled} onClick={() => void stopPlan(plan)}>结束计划</Button> : null}</div>
                                {pendingPlan === plan && nextStep && nextStep.outputs.length > 1 ? <p className="text-xs text-muted-foreground">请从第 {nextStep.step.referenceStep} 步选择一项结果，作为下一步的参考。</p> : null}
                                {pendingPlan === plan && advanceKey && advanceFailed === advanceKey && nextStep && nextStep.outputs.length <= 1 ? <Button size="small" disabled={composerDisabled} onClick={() => setAdvanceFailed("")}>重新准备下一步</Button> : null}
                            </section>}
                            {!entry.draft && entry.references?.length ? <div className={`flex flex-wrap gap-2 ${user ? "justify-end" : ""}`}>{entry.references.map((reference, index) => <Media key={`${reference.storageKey}-${index}`} storageKey={reference.storageKey} kind={reference.kind} label={reference.name || "参考素材"} compact />)}</div> : null}
                            {scriptPending && <div className="flex flex-wrap items-center gap-x-3 gap-y-2 rounded-lg border border-border bg-muted/50 px-3 py-2 text-sm" role="status">
                                <span>{entry.requestId && savedScriptResults.has(entry.requestId) ? "脚本结果已保存在此浏览器，等待归档。" : "脚本已领取，执行结果待核对，请检查供应商记录。"}</span>
                                {!readOnly && entry.requestId && savedScriptResults.has(entry.requestId) && <Button size="small" disabled={composerDisabled} onClick={() => void recoverRequest(entry)}>继续保存脚本结果</Button>}
                            </div>}
                            {entry.requestId && (task ? <>
                                {!compactResult && <p className="break-words text-sm text-muted-foreground" role="status">{isGenerationTaskActive(task) ? "正在生成…" : task.status === "succeeded" ? "生成完成" : task.status === "partial" ? "部分完成" : generationTaskErrorText(task, "生成未完成")}</p>}
                                <div className="space-y-2">{task.outputs.map((output) => {
                                    const kind = entry.kind!;
                                    const visualKind = kind === "image" || kind === "video" ? kind : undefined;
                                    const resultActions = [
                                        ...(visualKind ? [
                                            { key: "reference", label: "作为参考", icon: <ImagePlus size={15} />, disabled: readOnly, onClick: () => void useResultAsReference(output, visualKind) },
                                        ] : []),
                                        ...(kind === "image" ? [{ key: "asset", label: "加入资产", icon: <FolderPlus size={15} />, disabled: readOnly, onClick: () => void saveAsset(output, entry.text) }] : []),
                                        { key: "download", label: "下载", icon: <Download size={15} />, onClick: () => void download({ url: "", storageKey: output.storageKey, kind }, entry.text.slice(0, 24) || "创作结果") },
                                    ];
                                    return <div key={output.id} className={`grid min-w-0 items-center gap-2.5 rounded-xl border border-border bg-card p-2.5 ${kind === "image" ? "grid-cols-[4rem_minmax(0,1fr)_auto] sm:grid-cols-[7.5rem_minmax(0,1fr)_auto]" : "grid-cols-[minmax(0,1fr)_auto]"}`}>
                                        {kind === "image" && <Media storageKey={output.storageKey} kind={kind} label={entry.text} thumbnail />}
                                        <div className="min-w-0">
                                            <div className="break-words text-sm font-medium">{stepTitle || `${mediaLabels[kind]}结果`}</div>
                                            {compactResult && <p className="mt-0.5 flex items-center gap-1 text-xs text-muted-foreground"><Check size={13} aria-hidden />已完成</p>}
                                        </div>
                                        <Dropdown trigger={["click"]} menu={{ items: resultActions }}><Button type="text" size="small" aria-label="更多结果操作" icon={<Ellipsis size={17} />} /></Dropdown>
                                        {kind !== "image" && <div className="col-span-full min-w-0"><Media storageKey={output.storageKey} kind={kind} label={entry.text} /></div>}
                                        {selectingResult && pendingPlan && <div className="col-span-full flex justify-end"><Button size="small" disabled={composerDisabled} onClick={() => void openPlanStep(active, pendingPlan, output)}>选为下一步参考</Button></div>}
                                    </div>;
                                })}</div>
                            </> : <div className="flex flex-wrap items-center gap-2 rounded-lg border border-border bg-muted/50 px-3 py-2 text-sm">
                                <span role="status" className="min-w-0 break-words">{rejected ? entry.submissionError : "尚未找到任务回执。"}</span>
                                {entry.request && !rejected && !readOnly && <Button size="small" disabled={composerDisabled} onClick={() => void recoverRequest(entry)}>核对并继续</Button>}
                            </div>)}
                            {!readOnly && !entry.replacementId && (rejected || owner && (entry.cancelled || task?.status === "failed" || canResume)) && <Button size="small" disabled={composerDisabled} onClick={() => void retryDraft(entry, task, owner || undefined)}>{canResume ? "继续核对生成任务" : owner ? "重新准备此步骤" : "重新编辑参数"}</Button>}
                        </div>
                    </article>;
                })}
                {activeReply && <article aria-label="当前助手回复" className="grid grid-cols-[1.75rem_minmax(0,1fr)] items-start gap-2 sm:gap-3">
                    <span className="grid size-7 place-items-center rounded-lg border border-border bg-card" aria-hidden><Sparkles size={14} /></span>
                    <div className="min-w-0 space-y-2">
                        <div className="flex min-h-7 min-w-0 items-center gap-2 text-sm font-medium">
                            <span className="shrink-0">创作助手</span><span className="truncate text-xs font-normal text-muted-foreground">{modelOptionLabel(config, activeReply.languageModel)}</span>
                        </div>
                        <StreamingReply key={activeReply.userId} ref={streamingReplyRef} buffer={activeReply.buffer} streaming={activeReply.status === "streaming"} />
                        {activeReply.status === "saving" && <p role="status" className="text-xs text-muted-foreground">正在保存回复…</p>}
                        {activeReply.status === "stopped" && <p role="status" className="text-xs text-muted-foreground">回复已停止，当前内容尚未完成。</p>}
                        {activeReply.status === "failed" && <p role="alert" className="break-words text-sm text-muted-foreground">{activeReply.result ? "回复已收到，保存失败。" : "回复中断。"}{activeReply.error}</p>}
                        {!readOnly && activeReply.status === "failed" && activeReply.result && <Button size="small" disabled={busy || saving} onClick={() => void saveReply(activeReply)}>重新保存回复</Button>}
                        {!readOnly && !activeReply.result && activeReply.status !== "streaming" && composer.sentEntryId === activeReply.userId && <Button size="small" disabled={busy || saving} onClick={() => void send()}>重试回复</Button>}
                    </div>
                </article>}
            </div>
        </div>
        {!emptyConversation && showLatest && <div className="flex shrink-0 justify-center py-1"><Button size="small" icon={<ArrowDown size={14} />} onClick={() => {
            followLatest.current = true;
            setShowLatest(false);
            if (threadRef.current) threadRef.current.scrollTop = threadRef.current.scrollHeight;
        }}>回到最新</Button></div>}
        <div className={`shrink-0 px-3 pb-3 sm:px-5 sm:pb-5 ${emptyConversation ? "mb-auto" : ""}`}>
            <div className="mx-auto max-w-3xl rounded-xl border border-border bg-card p-2 transition-colors focus-within:border-muted-foreground/40 sm:p-3">
                {references.length > 0 && <div className="thin-scrollbar mb-2 flex max-h-24 flex-wrap gap-2 overflow-y-auto p-1">{references.map((reference, index) => <div className="relative" key={`${reference.storageKey}-${index}`}>
                    {reference.kind === "image" ? <img src={reference.url} alt={reference.name || "参考图片"} className="size-14 rounded-md object-cover" /> : <div title={reference.name} className="flex size-14 items-center justify-center rounded-md bg-muted">{reference.kind === "video" ? <Video size={20} /> : <AudioLines size={20} />}</div>}
                    <button type="button" aria-label="移除参考素材" disabled={composerDisabled} className="absolute right-0 top-0 rounded-full border border-border bg-card p-0.5" onClick={() => editComposer((current) => {
                        const references = current.references.filter((_, i) => i !== index);
                        const images = (items: Reference[]) => items.filter((item) => item.kind === "image");
                        return { references, prompt: syncBackgroundPrompt(current.prompt, images(current.references), images(references), imageReferenceLabel) };
                    })}><X size={14} /></button>
                </div>)}</div>}
                <Input.TextArea variant="borderless" className="app-prompt-input" aria-label="创作输入" autoSize={{ minRows: 2, maxRows: 6 }} value={prompt} readOnly={readOnly} onChange={(event) => { const value = event.target.value; editComposer(() => ({ prompt: value })); }} onPressEnter={(event) => { if (!event.shiftKey && !event.nativeEvent.isComposing) { event.preventDefault(); void send(); } }} placeholder={readOnly ? "当前工作区为只读" : "描述你想创作的内容"} />
                <div className="mt-2 flex items-end justify-between gap-2">
                    <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1 sm:gap-2">
                        <input ref={inputRef} type="file" accept="image/*,video/*,audio/*" multiple className="hidden" onChange={(event) => void addFiles(event.target.files)} />
                        <div className="flex min-w-0 max-w-full items-center gap-1.5">
                            <span className="shrink-0 text-xs font-medium text-muted-foreground">语言模型</span>
                            {canChooseLanguageModel ? <ModelPicker config={config} capability="text" value={hasLanguageModel ? languageModel : ""} onChange={(model) => editComposer(() => ({ languageModel: model }))} ariaLabel="语言模型" placeholder="选择模型" disabled={composerDisabled} className="!min-w-0 sm:max-w-64" flat />
                                : <Button type="text" aria-label="配置语言模型" disabled={composerDisabled} onClick={() => openConfigDialog(false)}>配置模型</Button>}
                        </div>
                        <Tooltip title="添加参考素材"><Button type="text" icon={<Paperclip size={16} />} aria-label="添加参考素材" disabled={composerDisabled || uploading} onClick={() => inputRef.current?.click()} /></Tooltip>
                        <Tooltip title={t("workbench.viewAssets")}><Button type="text" icon={<FolderPlus className="size-4" />} className="!size-8 !rounded-md !text-muted-foreground hover:!bg-muted/50 hover:!text-foreground" aria-label={t("workbench.viewAssets")} disabled={composerDisabled || uploading} onClick={() => setAssetPickerOpen(true)} /></Tooltip>
                        {languageScript && <span className="text-xs text-muted-foreground">此模型仅支持对话</span>}
                    </div>
                    {busy && activeReply?.status === "streaming" ? <Button className="shrink-0" icon={<Square size={14} />} aria-label="停止回复" onClick={() => turn.current?.abort()} /> :
                        <Button className="shrink-0" type="primary" icon={<ArrowUp size={17} />} aria-label="发送" loading={busy || uploading} disabled={!prompt.trim() || composerDisabled} onClick={() => void send()} />}
                </div>
            </div>
        </div>
        </div>
        {dockHistory && historyOpen && <aside id={historyPanelId} aria-label="创作记录" className="flex w-80 shrink-0 flex-col border-l border-border bg-card xl:w-[22rem]" onKeyDown={(event) => { if (event.key === "Escape" && event.currentTarget.contains(event.target as Node)) closeHistory(); }}>
            <div className="flex h-12 shrink-0 items-center justify-between border-b border-border px-4">
                <h2 className="!mb-0 text-sm font-semibold">创作记录</h2>
                <Button type="text" size="small" icon={<X size={16} />} aria-label="关闭创作记录" onClick={closeHistory} />
            </div>
            <div className="thin-scrollbar min-h-0 flex-1 overflow-y-auto px-3 py-2">{historyContents}</div>
        </aside>}
        </div>
        <AssetPickerModal open={assetPickerOpen} onInsert={insertPickedAsset} onClose={() => setAssetPickerOpen(false)} flat />
        <Modal title="重命名创作" open={Boolean(renaming)} onCancel={() => setRenaming(null)} okText="保存" cancelText="取消" confirmLoading={saving} okButtonProps={{ disabled: !renameValue.trim() || readOnly }} onOk={async () => {
            if (!renaming || !renameValue.trim()) return;
            try { await persist(sessionsRef.current.map((session) => session.id === renaming.id ? { ...session, title: renameValue.trim(), updatedAt: Date.now() } : session)); setRenaming(null); }
            catch (error) { message.error(error instanceof Error ? error.message : "重命名失败"); }
        }}><Input value={renameValue} onChange={(event) => setRenameValue(event.target.value)} maxLength={80} /></Modal>
    </main>;
}

function CreationSettingsDialog({ kind, config, open, onClose, onChange }: { kind: MediaKind; config: AiConfig; open: boolean; onClose: () => void; onChange: (key: keyof AiConfig, value: string) => void }) {
    const theme = canvasThemes[useThemeStore((state) => state.theme)];
    const panel = { config, theme, showTitle: false, className: "w-full space-y-4", onConfigChange: onChange };
    return <Modal title={`${mediaLabels[kind]}生成参数`} open={open} onCancel={onClose} footer={null} centered width={500} destroyOnHidden classNames={{ body: "thin-scrollbar max-h-[min(74dvh,650px)] overflow-y-auto px-0.5 py-1" }}>
        {kind === "image" ? <ImageSettingsPanel {...panel} maxCount={imageCountLimit} subtleSelection compact /> : kind === "video" ? <VideoSettingsPanel {...panel} subtleSelection /> : <AudioSettingsPanel {...panel} />}
    </Modal>;
}

function GenerationDraft({ entry, kind, title, config, disabled, readOnly, confirmationBlocked, onCancel, onConfirm }: { entry: Entry; kind: MediaKind; title?: string; config: AiConfig; disabled: boolean; readOnly: boolean; confirmationBlocked: boolean; onCancel: () => void; onConfirm: (text: string, model: string, config: AiConfig, references: GenerationTaskReference[]) => void }) {
    const [text, setText] = useState(entry.text);
    const [modelSelection, setModel] = useState("");
    const [options, setOptions] = useState<Partial<AiConfig>>({});
    const [references, setReferences] = useState(entry.references || []);
    const [settingsOpen, setSettingsOpen] = useState(false);
    const model = modelSelection || suggestedModel(kind, config, entry.suggestion?.model);
    const current = { ...config, ...suggestedSettings(kind, config, model, entry.suggestion), ...settingsConfig(kind, entry.draftSettings), ...options, model };
    const details = kind === "image" ? [imageDimensionLabel(current.size), imageQualityLabel(current.quality), `${generationSettings("image", current).count} 张`]
        : kind === "video" ? videoSettingsDetails(current)
            : [audioVoiceLabel(current.audioVoice), audioFormatLabel(current.audioFormat), audioSpeedLabel(current.audioSpeed)];
    const Icon = kind === "image" ? ImageIcon : kind === "video" ? Video : AudioLines;
    return <section aria-label="生成确认卡" className="space-y-3 rounded-xl border border-border bg-card p-3 sm:p-4">
        <div className="flex items-start justify-between gap-2">
            <h2 className="!mb-0 flex min-w-0 items-center gap-2 break-words text-sm font-semibold"><Icon size={16} className="shrink-0" aria-hidden />{title || `${mediaLabels[kind]}生成`}</h2>
            <span className="shrink-0 rounded-md bg-muted px-2 py-0.5 text-xs font-medium">待确认</span>
        </div>
        <label className="block space-y-1.5">
            <span className="block text-xs text-muted-foreground">生成提示词</span>
            <Input.TextArea autoSize={{ minRows: 2, maxRows: 6 }} value={text} readOnly={readOnly} onChange={(event) => setText(event.target.value)} />
        </label>
        {references.length > 0 && <div className="flex flex-wrap gap-2" aria-label="生成参考素材">{references.map((reference, index) => <div className="flex min-w-0 max-w-full items-center gap-1.5 rounded-md border border-border p-1" key={`${reference.storageKey}-${index}`}>
            <Media storageKey={reference.storageKey} kind={reference.kind} label={reference.name || "参考素材"} compact />
            <span className="min-w-0 truncate text-xs text-muted-foreground" title={reference.name}>{reference.name || "参考素材"}</span>
            {!readOnly && <Button type="text" size="small" icon={<X size={13} />} aria-label="移除生成参考" disabled={disabled} onClick={() => setReferences((current) => current.filter((_, item) => item !== index))} />}
        </div>)}</div>}
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border pt-2.5">
            <fieldset disabled={readOnly} className="m-0 flex min-w-0 max-w-full flex-wrap items-center gap-1.5 border-0 p-0">
                <div className="flex min-w-0 max-w-full items-center gap-1.5">
                    <span className="shrink-0 text-xs font-medium text-muted-foreground">生成模型</span>
                    <ModelPicker config={config} capability={kind} value={model} onChange={setModel} ariaLabel="生成模型" disabled={disabled} className="!min-w-0 sm:max-w-56" flat />
                </div>
                <Button type="text" size="small" icon={<SlidersHorizontal size={15} />} aria-label="生成参数" onClick={() => setSettingsOpen(true)}>参数</Button>
                {resolveModelScript(current, model) && <span className="rounded bg-muted px-1.5 py-0.5 text-xs">脚本</span>}
                <span className="text-xs text-muted-foreground">{details.join(" · ")}</span>
            </fieldset>
            {!readOnly && <div className="ml-auto flex shrink-0 items-center gap-1.5">
                <Button type="text" disabled={disabled} onClick={onCancel}>取消</Button>
                <Button type="primary" disabled={disabled || confirmationBlocked || !text.trim()} onClick={() => onConfirm(text, model, current, references)}>确认生成{mediaLabels[kind]}</Button>
            </div>}
        </div>
        <CreationSettingsDialog kind={kind} config={current} open={settingsOpen} onClose={() => setSettingsOpen(false)} onChange={(key, value) => setOptions((previous) => ({ ...previous, [key]: value }))} />
    </section>;
}

function Media({ storageKey, kind, label, compact = false, thumbnail = false }: { storageKey: string; kind: MediaKind; label: string; compact?: boolean; thumbnail?: boolean }) {
    const [media, setMedia] = useState<{ storageKey: string; url: string }>();
    const [previewOpen, setPreviewOpen] = useState(false);
    const url = media?.storageKey === storageKey ? media.url : undefined;
    const markUnavailable = () => setMedia({ storageKey, url: "" });
    const iconOnly = compact && kind !== "image";
    useEffect(() => {
        if (iconOnly) return;
        let active = true;
        void (kind === "image" ? resolveImageUrl(storageKey) : resolveMediaUrl(storageKey)).then((value) => {
            if (active) setMedia({ storageKey, url: value });
        }).catch(() => { if (active) setMedia({ storageKey, url: "" }); });
        return () => { active = false; };
    }, [kind, storageKey, iconOnly]);
    if (iconOnly) return <div title={label} className="grid size-9 shrink-0 place-items-center rounded bg-muted">{kind === "video" ? <Video size={17} /> : <AudioLines size={17} />}</div>;
    const size = compact ? "size-9 shrink-0" : thumbnail ? "aspect-[3/2] w-full" : "aspect-video w-full";
    if (url === "") return <div role="status" title="无法读取媒体" className={`${size} grid place-items-center rounded-md bg-muted text-muted-foreground`}><ImageIcon size={16} aria-hidden /><span className="sr-only">无法读取媒体</span></div>;
    if (!url) return <div role="status" aria-label="正在读取媒体" className={`${size} rounded-md bg-muted`} />;
    if (kind === "image") return <>
        <button type="button" aria-label="查看图片" className={`${size} block overflow-hidden rounded-md bg-muted`} onClick={() => setPreviewOpen(true)}>
            <img src={url} alt={label} className="h-full w-full object-contain" onError={markUnavailable} />
        </button>
        <Modal title="图片预览" open={previewOpen} onCancel={() => setPreviewOpen(false)} centered width="min(920px, calc(100vw - 32px))" footer={null} destroyOnHidden>
            <img src={url} alt={label} className="mx-auto max-h-[75dvh] w-auto max-w-full object-contain" />
        </Modal>
    </>;
    return kind === "audio" ? <audio src={url} controls preload="metadata" aria-label={label} className="w-full" onError={markUnavailable} /> :
        <video src={url} controls preload="metadata" aria-label={label} className="max-h-[480px] w-full rounded-md bg-muted" onError={markUnavailable} />;
}
