import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useLocation, useNavigate, useSearchParams } from "react-router-dom";
import { App, Button, Tooltip } from "antd";
import dayjs from "dayjs";
import { FileText, History, LayoutGrid, MessageSquare, PanelRightClose, Settings2, SquarePen } from "lucide-react";
import { useTranslation } from "react-i18next";
import { useQueryClient } from "@tanstack/react-query";

import i18n from "@/i18n";
import { readAgentUrlBootstrap } from "@/lib/agent/agent-url-bootstrap";
import { canvasThemes } from "@/lib/canvas-theme";
import { buildAgentGenerationPreferences, formatAgentGenerationPreferences } from "@/lib/agent/agent-generation-preferences";
import { formatAgentPageContext } from "@/lib/agent/agent-page-context";
import { agentToolReceipts, AgentToolOutcomeUnknownError, type AgentToolResult, type AgentToolReceiptScope } from "@/lib/agent/agent-tool-receipts";
import { upscaleDataUrl } from "@/lib/canvas/canvas-image-data";
import { imageMetadata } from "@/lib/canvas/canvas-node-factory";
import { fitNodeSize } from "@/lib/canvas/canvas-node-size";
import { buildCanvasResourceReferences, formatNodeCompanionText, resolveCanvasReferenceImages } from "@/lib/canvas/canvas-resource-references";
import { readImageMeta } from "@/lib/image-utils";
import { randomId } from "@/lib/utils";
import { uploadImage } from "@/services/image-storage";
import { getServerConfigSaveStatus, subscribeServerConfigSaveStatus } from "@/services/server-config";
import { useThemeStore } from "@/stores/use-theme-store";
import { useAgentSkillStore } from "@/stores/use-agent-skill-store";
import { useShallow } from "zustand/react/shallow";
import { useAgentStore, type AgentAttachment, type AgentBootstrapStatus, type AgentCanvasContext, type AgentCanvasReference, type AgentCanvasTurnScope, type AgentChatItem, type AgentConversationState, type AgentEngine, type AgentFileAttachment, type AgentImageAttachment, type AgentModel, type AgentPendingApproval, type AgentPendingToolCall, type AgentPermissionMode, type AgentQueuedMessage, type AgentReasoningEffort, type AgentThreadSummary } from "@/stores/use-agent-store";
import { directorSessionToken } from "@/director-studio/host/agent-bridge";
import { useConfigStore } from "@/stores/use-config-store";
import { type CanvasAgentOp, type CanvasAgentSnapshot } from "@/lib/canvas/canvas-agent-ops";
import { isSiteTool, runSiteTool } from "@/lib/agent/agent-site-tools";
import { acknowledgeCodexHistory, activateAgentClient, AgentApiError, agentConnectionId, setAgentConnection, compactCodexThread, compactPiThread, createPiThread, deleteAgentFile, deletePiThread, discoverAgentConfig, exportCanvasImage, fetchAgentAttachment, fetchAgentFile, fetchAgentJson, fetchPiModels, fetchPiThread, fetchPiThreads, interruptCodexTurn, interruptPiTurn, postCodexApproval, postState, postToolResult, resumePiThread, uploadAgentFile } from "@/services/api/canvas-agent";
import { getActiveWorkspace, workspaceHeaders } from "@/lib/workspace";
import { AgentChatTimeline, AgentTaskProgress, AgentUsageBar } from "./agent-chat";
import { AgentChatComposer } from "./agent-chat-composer";
import { selectAgentModel } from "./agent-model-selection";
import type { AgentChatPromptInputRef } from "./agent-chat-prompt-input";
import { AgentConnectView } from "./agent-connect-view";
import {
    activityDeltaFallback,
    activityDetail,
    activityKind,
    activityPlaceholder,
    agentAttachmentToChatAttachment,
    agentErrorView,
    agentReplyTitle,
    attachmentPayloadBytes,
    compactText,
    eventUsage,
    formatAgentActivity,
    formatAgentEvent,
    formatAgentEventLog,
    formatAgentPlan,
    formatBytes,
    bindPendingTurnMessages,
    isCanvasWriteTool,
    isConnectionErrorMessage,
    isCurrentThreadEvent,
    isReasoningSummary,
    mergeAgentMessages,
    mergeStreamText,
    normalizeHistoryMessages,
    normalizeText,
    parseEventData,
    promptWithAttachments,
    promptWithCanvasReferences,
    reasoningActivityText,
    registerLiveAgentTurn,
    scopeChatItem,
    stringText,
    toolName,
    turnPlanStatus,
    upsertAgentMessage,
    type AgentEventItem,
    type AgentEventPayload,
} from "./agent-event-formatters";
import { AgentHistoryView } from "./agent-history-view";
import { AgentLogView } from "./agent-log-view";
import { AgentPanelTabs } from "./agent-panel-tabs";
import { AgentQueuedMessages } from "./agent-queued-messages";
import { AgentSkillsView } from "./agent-skills-view";

const MAX_ATTACHMENTS = 6;
const MAX_FILE_ATTACHMENTS = 10;
const MAX_FILE_BYTES = 100 * 1024 * 1024;
const MAX_ATTACHMENT_PAYLOAD_BYTES = 28 * 1024 * 1024;
const MESSAGE_PREVIEW_LONG_EDGE = 192;
const MESSAGE_PREVIEW_MAX_LENGTH = 500_000;
const DEFAULT_AGENT_URL = "http://127.0.0.1:17371";
const AGENT_PROTOCOL_VERSION = 11;
const HISTORY_RETRY_DELAYS_MS = [0, 150, 350, 700, 1200];
// 会话初始化（含 MCP 预热）超过该时间仍无进展时，提示用户查看日志而不是无限等待。
const AGENT_INIT_TIMEOUT_MS = 60_000;
const AGENT_REASONING_EFFORTS = new Set<AgentReasoningEffort>(["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"]);
const INTERRUPT_WAIT_TIMEOUT_MS = 10_000;
const agentDefaultModelStorageKey = (engine: AgentEngine) => `canvas-agent-default-model-${engine}`;
const rt = (key: string, options?: Record<string, unknown>) => i18n.t(`agent.runtime.${key}`, options);

type AgentWorkspace = { workspacePath: string; activeThreadId?: string };
type AgentThreadsResponse = { ok?: boolean; workspace?: AgentWorkspace; conversation?: AgentConversationState; data?: AgentThreadSummary[] };
type AgentThreadResponse = { ok?: boolean; workspace?: AgentWorkspace; conversation?: AgentConversationState; thread?: AgentThreadSummary; messages?: AgentChatItem[]; settledTurnIds?: string[]; historyReady?: boolean };
type AgentWorkspaceResponse = { ok?: boolean; workspace?: AgentWorkspace; conversation?: AgentConversationState };
type AgentTurnResponse = { ok?: boolean; threadId?: string };
type AgentModelsResponse = { ok?: boolean; data?: AgentModel[] };
type AgentCodexState = { busy?: boolean; threadId?: string; turnId?: string };
type AgentHelloEvent = { connectionId?: string; pendingToolRequests?: Array<{ requestId: string; connectionId: string; name: string }>; ok?: boolean; protocolVersion?: number; clientId?: string; workspace?: { activeThreadId?: string }; conversation?: AgentConversationState; codex?: AgentCodexState; pendingApprovals?: AgentPendingApproval[] };
type AgentWorkspaceEvent = { activeThreadId?: string; threadId?: string; sourceClientId?: string; emptyThread?: boolean; draftThread?: boolean; conversation?: AgentConversationState };
type AgentChatEvent = { threadId?: string; turnId?: string; sourceClientId?: string; replayed?: boolean; message?: AgentChatItem };
type AgentBootstrapEvent = { type?: "codex.preparing" | "codex.prepare_failed" | "mcp.startup" | "mcp.complete"; phase?: "preheat" | "runtime"; threadId?: string; name?: string; status?: "starting" | "ready" | "failed" | "cancelled"; error?: string | null; failureReason?: string | null };
type AgentClientGlobal = typeof globalThis & { __infiniteCanvasAgentClientIdPromise?: Promise<string> };

function authoritativeHistoryTurnKeys(threadId: string, settledTurnIds: string[]) {
    return new Set(settledTurnIds.map((turnId) => `${threadId}\0${turnId}`));
}

function agentErrorState(error: unknown) {
    return error instanceof AgentApiError ? (error.response as { state?: AgentConversationState }).state : undefined;
}

function conversationBootstrapView(conversation: AgentConversationState) {
    const mcpStartupStatuses: Record<string, AgentBootstrapStatus> = Object.fromEntries(Object.entries(conversation.mcpStatuses).map(([name, item]) => {
        const view: AgentBootstrapStatus = item.status === "starting"
            ? { key: `mcp:${name}:starting`, text: rt("mcpStarting", { name }), detail: rt("mcpConnecting"), status: "running" }
            : item.status === "ready"
                ? { key: `mcp:${name}:ready`, text: rt("mcpReadyNamed", { name }), detail: rt("toolsReady"), status: "ready" }
                : { key: `mcp:${name}:${item.status}`, text: rt(item.status === "failed" ? "mcpFailedNamed" : "mcpCanceledNamed", { name }), detail: item.error || rt("toolInitFailed"), status: "error" };
        return [name, view];
    }));
    const services = Object.values(mcpStartupStatuses);
    const pending = services.filter((item) => item.status === "running").length;
    const bootstrapStatus: AgentBootstrapStatus | null = conversation.status === "idle" || conversation.status === "preparing"
        ? services.length
            ? { key: "mcp:starting", text: rt("mcpServicesStarting"), detail: pending ? rt("toolServicesPending", { count: pending }) : rt("checkingToolServices"), status: "running" }
            : { key: "codex:preparing", text: rt("conversationInitializing"), detail: rt("conversationCreating"), status: "running" }
        : conversation.status === "warning"
            ? { key: "mcp:warning", text: rt("someMcpFailed"), detail: rt("remainingToolsReady"), status: "error" }
            : conversation.status === "failed"
                ? { key: "codex:prepare_failed", text: rt("conversationInitFailed"), detail: conversation.error || rt("conversationCreateFailed"), status: "error" }
                : conversation.status === "ready"
                    ? { key: "mcp:ready", text: rt("mcpServicesReady", { count: services.length }), detail: rt("toolsReady"), status: "ready" }
                    : null;
    return { bootstrapStatus, mcpStartupStatuses };
}

export function LocalAgentPanel({ embedded, headless, autoConnect, showContent = true }: { embedded?: boolean; headless?: boolean; autoConnect?: boolean; showContent?: boolean }) {
    const renderContent = embedded && !headless && showContent;
    const { t } = useTranslation();
    const theme = canvasThemes[useThemeStore((state) => state.theme)];
    const { message, modal } = App.useApp();
    const { hash } = useLocation();
    const [searchParams] = useSearchParams();
    const navigate = useNavigate();
    const queryClient = useQueryClient();
    // Field-level selectors with useShallow rerender only when these fields change.
    // canvasContext is intentionally excluded because project updates it every frame during dragging and resizing.
    // The panel uses it only for ref synchronization and debounced postState calls, never during rendering.
    // Subscribing here would rerender the panel every frame and amplify the #185 crash, so it is observed imperatively below.
    const { width, url, token, connected, enabled, prompt, attachments, sending, waiting, queue, queuePaused, tokenUsage, eventLogs, threads, activeThreadId, workspacePath, loadingThreads, activeTab, engine, confirmTools, permissionMode, models, model, defaultModel, reasoningEffort, activity, conversation, connectError, pendingTool, pendingApprovals } = useAgentStore(
        useShallow((state) => ({
            width: state.width,
            url: state.url,
            token: state.token,
            connected: state.connected,
            enabled: state.enabled,
            prompt: state.prompt,
            attachments: state.attachments,
            sending: state.sending,
            waiting: state.waiting,
            queue: state.queue,
            queuePaused: state.queuePaused,
            tokenUsage: state.tokenUsage,
            eventLogs: state.eventLogs,
            threads: state.threads,
            activeThreadId: state.activeThreadId,
            workspacePath: state.workspacePath,
            loadingThreads: state.loadingThreads,
            activeTab: state.activeTab,
            engine: state.engine,
            confirmTools: state.confirmTools,
            permissionMode: state.permissionMode,
            models: state.models,
            model: state.model,
            defaultModel: state.defaultModel,
            reasoningEffort: state.reasoningEffort,
            activity: state.activity,
            conversation: state.conversation,
            connectError: state.connectError,
            pendingTool: state.pendingTool,
            pendingApprovals: state.pendingApprovals,
        })),
    );
    const setAgentState = useAgentStore((state) => state.setAgentState);
    const conversationBusy = conversation.status === "preparing" || conversation.status === "running";
    // 运行中也允许继续输入和排队，因此 running 不算禁用；preparing 等真正不可发送的状态才禁用。
    const conversationSendable = conversation.status === "ready" || conversation.status === "warning" || conversation.status === "running";
    const composerDisabled = !connected || !conversationSendable || loadingThreads || (engine === "pi" && !models.length);
    // 会话长时间停在 preparing/idle 时给出可见提示，避免只显示「MCP 初始化中」让人一直等。
    const [initStalled, setInitStalled] = useState(false);
    const [modelsRevision, setModelsRevision] = useState(0);
    const modelListLoadedRef = useRef(false);
    useEffect(() => subscribeServerConfigSaveStatus(() => {
        const status = getServerConfigSaveStatus();
        if (!status.saving && !status.error) setModelsRevision((revision) => revision + 1);
    }), []);
    useEffect(() => {
        setInitStalled(false);
        if (connected && (conversation.status === "preparing" || conversation.status === "idle")) {
            const timer = setTimeout(() => setInitStalled(true), AGENT_INIT_TIMEOUT_MS);
            return () => clearTimeout(timer);
        }
    }, [connected, conversation.status, conversation.conversationId]);
    const closePanel = useAgentStore((state) => state.closePanel);
    const pushMessage = useAgentStore((state) => state.addMessage);
    const pushEventLog = useAgentStore((state) => state.addEventLog);
    const clearEventLogs = useAgentStore((state) => state.clearEventLogs);
    const loadSkills = useAgentSkillStore((state) => state.loadSkills);
    const clearSkillSelection = useAgentSkillStore((state) => state.clearSelection);
    const skillCount = useAgentSkillStore((state) => renderContent ? state.skills.length : 0);
    const messageCount = useAgentStore((state) => renderContent && activeTab === "log" ? state.messages.length : 0);
    const canvasContextRef = useRef<AgentCanvasContext | null>(useAgentStore.getState().canvasContext);
    const canvasTurnScope = (): AgentCanvasTurnScope => {
        const state = useAgentStore.getState();
        return { engine: state.engine, threadId: state.activeThreadId, turnId: state.activeTurnId, workspaceId: workspaceHeaders()["x-infinite-canvas-workspace"] || "" };
    };
    const confirmToolsRef = useRef(confirmTools);
    const pendingToolRef = useRef<AgentPendingToolCall | null>(null);
    const autoConnectRef = useRef(false);
    const connectedRef = useRef(false);
    const errorLoggedRef = useRef(false);
    const attachmentUrlsRef = useRef(new Set<string>());
    const clientIdRef = useRef("");
    const [clientReady, setClientReady] = useState(false);
    const loadThreadsSequenceRef = useRef(0);
    const threadMessagesRef = useRef(new Map<string, AgentChatItem[]>());
    const authoritativeHistoryTurnsRef = useRef(new Set<string>());
    const liveTurnKeysRef = useRef(new Set<string>());
    const threadOperationRef = useRef(0);
    const threadOperationSequenceRef = useRef(0);
    const promptInputRef = useRef<AgentChatPromptInputRef>(null);
    const compactContextInFlightRef = useRef(false);
    const [compactingContext, setCompactingContext] = useState(false);
    const dispatchRef = useRef<(message: AgentQueuedMessage) => Promise<void>>(async () => undefined);
    const drainQueueRef = useRef<() => void>(() => undefined);
    /** 正在排空队列，避免同一帧重复发出队首消息。 */
    const drainInFlightRef = useRef(false);
    /** 插队发送或打断发送期间暂停自动排空，避免剩余队列抢先发出。 */
    const drainHoldRef = useRef(false);
    /** 插队与「打断并发送」共用互斥，避免两条路径同时中断和发送。 */
    const jumpInFlightRef = useRef(false);
    const [queueActionId, setQueueActionId] = useState("");
    /** 只释放输入框自己创建的图片 URL，画布引用可能复用节点正在使用的图片地址。 */
    const releaseQueuedImages = useCallback((items: AgentQueuedMessage[]) => {
        items.forEach((item) => item.attachments.forEach((attachment) => {
            if (attachment.kind !== "image" || !attachmentUrlsRef.current.has(attachment.url)) return;
            URL.revokeObjectURL(attachment.url);
            attachmentUrlsRef.current.delete(attachment.url);
        }));
    }, []);
    const focusNewConversationRef = useRef("");
    useEffect(() => {
        if (!renderContent || !focusNewConversationRef.current || composerDisabled || sending || waiting || activeTab !== "chat") return;
        if (focusNewConversationRef.current === conversation.conversationId) promptInputRef.current?.focus();
        focusNewConversationRef.current = "";
    }, [activeTab, composerDisabled, conversation.conversationId, renderContent, sending, waiting]);
    const endpoint = useMemo(() => url.trim().replace(/\/$/, ""), [url]);
    const urlAgentAutoConnect = searchParams.has("agentUrl") && searchParams.has("agentToken");
    useEffect(() => {
        let disposed = false;
        void acquireAgentClientId().then((clientId) => {
            if (!disposed) {
                clientIdRef.current = clientId;
                setClientReady(true);
            }
        });
        return () => { disposed = true; };
    }, []);
    const loadThreadSnapshot = useCallback(async (threadId: string, sequence: number, response?: AgentThreadResponse, expectedTurnId = "") => {
        const engine = useAgentStore.getState().engine;
        let thread = response;
        let lastError: unknown;
        for (const delayMs of HISTORY_RETRY_DELAYS_MS) {
            if (delayMs) await delay(delayMs);
            if (sequence !== loadThreadsSequenceRef.current || useAgentStore.getState().activeThreadId !== threadId) return false;
            try {
                thread ||= await (useAgentStore.getState().engine === "pi"
                    ? fetchPiThread(endpoint, token, threadId) as unknown as Promise<AgentThreadResponse>
                    : fetchAgentJson<AgentThreadResponse>(endpoint, token, `/agent/codex/threads/${encodeURIComponent(threadId)}`));
                lastError = undefined;
            } catch (error) {
                lastError = error;
                thread = undefined;
                continue;
            }
            const history = normalizeHistoryMessages(thread.messages || [], engine);
            const latest = useAgentStore.getState();
            if (sequence !== loadThreadsSequenceRef.current || latest.activeThreadId !== threadId || latest.engine !== engine || thread.conversation && thread.conversation.engine !== engine) return false;
            const historyTurns = authoritativeHistoryTurnKeys(threadId, thread.settledTurnIds || []);
            const hasExpectedTurn = !expectedTurnId || historyTurns.has(`${threadId}\0${expectedTurnId}`);
            historyTurns.forEach((key) => liveTurnKeysRef.current.delete(key));
            if (latest.activeTurnId) liveTurnKeysRef.current.add(`${threadId}\0${latest.activeTurnId}`);
            authoritativeHistoryTurnsRef.current = historyTurns;
            const messages = mergeAgentMessages(history, latest.messages, threadId, liveTurnKeysRef.current, engine);
            threadMessagesRef.current.set(threadId, messages);
            setAgentState({ messages, connectError: "" });
            const coveredTurnIds = [...historyTurns].map((key) => key.slice(threadId.length + 1));
            // Pi 引擎的历史直接由文件快照提供，没有断线重放缓存需要确认。
            if (coveredTurnIds.length && useAgentStore.getState().engine !== "pi") void acknowledgeCodexHistory(endpoint, token, threadId, coveredTurnIds).catch(() => undefined);
            if (hasExpectedTurn && (thread.historyReady !== false || Boolean(expectedTurnId))) return true;
            thread = undefined;
        }
        if (lastError) throw lastError;
        return false;
    }, [endpoint, setAgentState, token]);
    const applyWorkspaceChange = useCallback((data: AgentWorkspaceEvent) => {
        const nextThreadId = data.activeThreadId ?? data.threadId ?? "";
        const current = useAgentStore.getState();
        const threadChanged = current.activeThreadId !== nextThreadId;
        const emptyThread = Boolean(data.emptyThread || data.draftThread);
        const pendingMessage = [...current.messages].reverse().find((item) => item.role === "user" && !item.turnId);
        const keepPendingMessage = Boolean(
            data.emptyThread
            && pendingMessage
            && (current.sending || current.waiting)
            && (!data.sourceClientId || data.sourceClientId === clientIdRef.current),
        );
        if (threadChanged && current.activeThreadId) {
            const messages = keepPendingMessage ? current.messages.filter((item) => item.id !== pendingMessage!.id) : current.messages;
            threadMessagesRef.current.set(current.activeThreadId, messages);
        }
        if (emptyThread && nextThreadId) threadMessagesRef.current.delete(nextThreadId);
        if (threadChanged || emptyThread) {
            canvasContextRef.current?.discardTurn();
            loadThreadsSequenceRef.current += 1;
            authoritativeHistoryTurnsRef.current.clear();
            liveTurnKeysRef.current.clear();
        }
        const messages = keepPendingMessage
            ? [scopeChatItem(pendingMessage!, nextThreadId, "", current.engine)]
            : emptyThread ? []
                : threadChanged ? threadMessagesRef.current.get(nextThreadId) || []
                    : current.messages;
        pendingToolRef.current = null;
        // 切换会话或新建后队列清空，暂停标记也要一起复位，否则新会话无法自动排空。
        if (threadChanged || emptyThread) releaseQueuedImages(current.queue);
        setAgentState({
            activeThreadId: nextThreadId,
            activeTurnId: threadChanged || emptyThread ? "" : current.activeTurnId,
            messages,
            tokenUsage: threadChanged || emptyThread ? null : current.tokenUsage,
            pendingTool: null,
            // 队列属于某个会话，切换会话或新建后不能再自动发出旧消息。
            ...(threadChanged || emptyThread ? { queue: [], queuePaused: false } : {}),
            pendingApprovals: threadChanged || emptyThread ? [] : current.pendingApprovals,
        });
        return loadThreadsSequenceRef.current;
    }, [releaseQueuedImages, setAgentState]);
    const applyConversationState = useCallback((next: AgentConversationState, force = false) => {
        const current = useAgentStore.getState();
        if (next.engine !== current.engine) return false;
        if (!next?.revision || !force && next.revision <= current.conversation.revision) return false;
        const conversationChanged = next.conversationId !== current.conversation.conversationId;
        if (conversationChanged || next.threadId !== current.activeThreadId) {
            applyWorkspaceChange({
                activeThreadId: next.threadId,
                emptyThread: conversationChanged || !current.activeThreadId,
                draftThread: next.status === "preparing",
                sourceClientId: next.sourceClientId,
            });
        }
        setAgentState({ conversation: next, ...conversationBootstrapView(next) });
        return true;
    }, [applyWorkspaceChange, setAgentState]);
    const loadThreads = useCallback(async (skipHistory = false, expectedTurnId = "") => {
        if (!connectedRef.current && !useAgentStore.getState().connected) return;
        let sequence = ++loadThreadsSequenceRef.current;
        setAgentState({ loadingThreads: true });
        try {
            const piEngine = useAgentStore.getState().engine === "pi";
            const data = piEngine
                ? await fetchPiThreads(endpoint, token) as unknown as AgentThreadsResponse
                : await fetchAgentJson<AgentThreadsResponse>(endpoint, token, `/agent/codex/threads`);
            if (sequence !== loadThreadsSequenceRef.current) return;
            if (data.conversation && data.conversation.engine !== useAgentStore.getState().engine) return;
            if (data.conversation) {
                applyConversationState(data.conversation);
                sequence = loadThreadsSequenceRef.current;
            }
            const current = useAgentStore.getState();
            const currentThreadId = current.activeThreadId || data.workspace?.activeThreadId || "";
            if (!data.conversation && currentThreadId !== current.activeThreadId) sequence = applyWorkspaceChange({ activeThreadId: currentThreadId });
            if (sequence !== loadThreadsSequenceRef.current || useAgentStore.getState().activeThreadId !== currentThreadId) return;
            setAgentState({ threads: data.data || [], workspacePath: data.workspace?.workspacePath || "" });
            if (currentThreadId && !skipHistory) {
                await loadThreadSnapshot(currentThreadId, sequence, undefined, expectedTurnId);
            } else {
                authoritativeHistoryTurnsRef.current.clear();
                liveTurnKeysRef.current.clear();
            }
        } catch (error) {
            addEventLog(rt("historyReadFailed"), error);
        } finally {
            if (sequence === loadThreadsSequenceRef.current && !threadOperationRef.current) setAgentState({ loadingThreads: false });
        }
    }, [applyConversationState, applyWorkspaceChange, endpoint, loadThreadSnapshot, setAgentState, token]);
    // Imperatively subscribe to canvasContext to keep the ref current and debounce snapshot reports without rerendering the panel.
    useEffect(() => {
        let timer: ReturnType<typeof setTimeout> | null = null;
        const unsubscribe = useAgentStore.subscribe((state) => {
            if (state.canvasContext === canvasContextRef.current) return;
            canvasContextRef.current = state.canvasContext;
            if (!useAgentStore.getState().connected) return;
            if (timer) clearTimeout(timer);
            timer = setTimeout(() => void postState(endpoint, token, clientIdRef.current, canvasContextRef.current?.snapshot || null), 300);
        });
        return () => {
            unsubscribe();
            if (timer) clearTimeout(timer);
        };
    }, [endpoint, token]);
    useEffect(() => {
        confirmToolsRef.current = confirmTools;
    }, [confirmTools]);
    useEffect(() => {
        pendingToolRef.current = pendingTool;
    }, [pendingTool]);
    useEffect(() => () => attachmentUrlsRef.current.forEach((url) => URL.revokeObjectURL(url)), []);

    useEffect(() => {
        if (!clientReady || !enabled || !token.trim()) return;
        localStorage.setItem("canvas-agent-url", endpoint);
        localStorage.setItem("canvas-agent-token", token);
        const clientId = clientIdRef.current;
        let disposed = false;
        let protocolRejected = false;
        let hasConnected = false;
        let connectionReady = Promise.resolve(false);
        let eventQueue = Promise.resolve();
        const isCurrentConnection = () => !disposed && clientIdRef.current === clientId;
        const enqueueEvent = (task: () => void | Promise<void>) => {
            eventQueue = eventQueue.then(async () => {
                if (isCurrentConnection()) await task();
            }).catch((error) => {
                if (isCurrentConnection()) addEventLog(rt("conversationSyncFailed"), error);
            });
        };
        const currentWorkspaceHeaders = workspaceHeaders();
        const workspaceQuery = currentWorkspaceHeaders["x-infinite-canvas-workspace"] ? `&workspaceId=${encodeURIComponent(currentWorkspaceHeaders["x-infinite-canvas-workspace"])}` : "";
        const source = new EventSource(`${endpoint}/events?token=${encodeURIComponent(token)}&clientId=${encodeURIComponent(clientId)}${workspaceQuery}`);
        source.addEventListener("hello", async (event) => {
            if (!isCurrentConnection()) return;
            const hello = parseEventData<AgentHelloEvent>(event);
            if (hello?.protocolVersion !== AGENT_PROTOCOL_VERSION || !hello.connectionId) {
                const text = rt("agentOutdated");
                protocolRejected = true;
                source.close();
                connectedRef.current = false;
                setAgentState({ enabled: false, connected: false, waiting: false, sending: false, activity: rt("restartRequired"), connectError: text, silentConnect: false, fragmentBootstrap: false, pendingTool: null, pendingApprovals: [] });
                useAgentSkillStore.getState().reset();
                addEventLog(rt("versionMismatch"), text, hello);
                if (!headless) message.error(text);
                return;
            }
            const codex = hello?.codex;
            const busy = Boolean(codex?.busy);
            if (busy && hello?.conversation) setAgentState({ engine: hello.conversation.engine });
            const matchingEngine = !hello?.conversation || hello.conversation.engine === useAgentStore.getState().engine;
            const nextThreadId = matchingEngine ? hello?.conversation?.threadId ?? hello?.workspace?.activeThreadId ?? useAgentStore.getState().activeThreadId : "";
            if (hello?.conversation) applyConversationState(hello.conversation, true);
            else applyWorkspaceChange({ activeThreadId: nextThreadId });
            const current = useAgentStore.getState();
            const nextTurnId = codex?.threadId === nextThreadId ? codex.turnId ?? "" : "";
            if (nextTurnId) liveTurnKeysRef.current.add(`${nextThreadId}\0${nextTurnId}`);
            const activeTurnId = busy ? nextTurnId : "";
            const pendingApprovals = busy ? (hello?.pendingApprovals || []).filter((item) => !item.threadId || item.threadId === nextThreadId) : [];
            const helloEngine = hello?.conversation?.engine || current.engine;
            const scopedMessages = matchingEngine ? current.messages.filter((item) => item.engine === helloEngine && item.threadId === nextThreadId && !isConnectionErrorMessage(item)) : [];
            const messages = activeTurnId
                ? bindPendingTurnMessages(scopedMessages, nextThreadId, activeTurnId)
                : scopedMessages;
            errorLoggedRef.current = false;
            hasConnected = true;
            const connectionId = hello.connectionId;
            setAgentConnection(endpoint, clientId, connectionId);
            connectedRef.current = false;
            setAgentState({
                connected: false,
                connectionId,
                activity: pendingApprovals.length ? rt("awaitingApproval") : busy ? rt("codexRunning") : rt("connected"),
                waiting: busy,
                sending: false,
                connectError: "",
                silentConnect: false,
                fragmentBootstrap: false,
                activeThreadId: nextThreadId,
                activeTurnId,
                messages,
                pendingApprovals,
            });
            connectionReady = postState(endpoint, token, clientId, canvasContextRef.current?.snapshot || null, connectionId);
            const published = await connectionReady;
            if (!isCurrentConnection() || agentConnectionId(endpoint, clientId) !== connectionId) return;
            if (!published) {
                source.close();
                setAgentConnection(endpoint, clientId, "");
                setAgentState({ enabled: false, connectionId: "", connectError: rt("connectionLostDescription") });
                return;
            }
            connectedRef.current = true;
            setAgentState({ connected: true });
            const scope = toolReceiptScope(endpoint);
            void agentToolReceipts.recover(scope, hello.pendingToolRequests || [], (receipt) => sendToolReceipt(scope, receipt))
                .catch((error) => addEventLog(rt("toolReceiptPending"), error));
            if (!headless) message.success(rt("localAgentConnected"));
            if (document.visibilityState === "visible" && document.hasFocus()) void activateAgentClient(endpoint, token, clientId, connectionId);
        });
        source.addEventListener("codex_state", (event) => {
            const data = parseEventData<AgentCodexState>(event);
            if (!data) return;
            enqueueEvent(async () => {
                const busy = Boolean(data.busy);
                const current = useAgentStore.getState();
                const appliesToCurrentThread = !data.threadId || data.threadId === current.activeThreadId;
                if (!appliesToCurrentThread) return;
                const turnId = data.turnId || current.activeTurnId;
                if (turnId) liveTurnKeysRef.current.add(`${current.activeThreadId}\0${turnId}`);
                const activeTurnId = busy ? turnId : "";
                const messages = activeTurnId ? bindPendingTurnMessages(current.messages, current.activeThreadId, activeTurnId) : current.messages;
                setAgentState({
                    activity: busy ? rt("codexRunning") : current.activity === rt("processingFailed") ? rt("processingFailed") : rt("completed"),
                    waiting: busy,
                    sending: false,
                    activeTurnId,
                    messages,
                });
                if (!busy && current.waiting) void loadThreads(false, turnId);
            });
        });
        source.addEventListener("tool_call", (event) => {
            if (!isCurrentConnection()) return;
            const data = parseEventData<AgentPendingToolCall>(event);
            if (data) {
                const receivedConnectionId = agentConnectionId(endpoint, clientId);
                enqueueEvent(async () => {
                    if (await connectionReady && connectedRef.current && data.connectionId === receivedConnectionId && receivedConnectionId === agentConnectionId(endpoint, clientId)) await handleToolCall(endpoint, token, data);
                });
            }
        });
        source.addEventListener("codex_approval", (event) => {
            if (!isCurrentConnection()) return;
            const data = parseEventData<AgentPendingApproval>(event);
            if (!data || !isCurrentThreadEvent(data)) return;
            setAgentState({ pendingApprovals: [...useAgentStore.getState().pendingApprovals.filter((item) => item.requestId !== data.requestId), data], activity: rt("awaitingApproval") });
            addEventLog(rt("awaitingApproval"), data.reason || data.method, data);
        });
        source.addEventListener("codex_approval_resolved", (event) => {
            if (!isCurrentConnection()) return;
            const data = parseEventData<{ requestId?: string; decision?: "accept" | "acceptForSession" | "decline" | "cancel" }>(event);
            if (!data?.requestId) return;
            const current = useAgentStore.getState();
            const approval = current.pendingApprovals.find((item) => item.requestId === data.requestId);
            const pendingApprovals = current.pendingApprovals.filter((item) => item.requestId !== data.requestId);
            setAgentState({ pendingApprovals, activity: approvalActivity(pendingApprovals, current.waiting, current.activity) });
            const decision = data.decision || approval?.deciding;
            if (approval && decision) addEventLog(rt(decision === "accept" || decision === "acceptForSession" ? "approvalGranted" : "approvalCanceled"), approval.reason || approval.method, approval);
        });
        source.addEventListener("agent_event", (event) => {
            const data = parseEventData<AgentEventPayload>(event);
            if (data) enqueueEvent(() => {
                if (!isCurrentThreadEvent(data)) return;
                const shouldProcess = registerLiveAgentTurn(data, authoritativeHistoryTurnsRef.current, liveTurnKeysRef.current);
                if (data.type !== "usage.updated" && !shouldProcess) return;
                return handleAgentEvent(data);
            });
        });
        source.addEventListener("agent_bootstrap", (event) => {
            const data = parseEventData<AgentBootstrapEvent>(event);
            if (!data?.type) return;
            if (data.type === "codex.preparing") {
                addEventLog(rt("conversationInitializing"), rt("conversationCreating"), data);
                return;
            }
            if (data.type === "codex.prepare_failed") {
                addEventLog(rt("conversationInitFailed"), data.error, data);
                return;
            }
            if (data.type === "mcp.complete") {
                addEventLog(rt("mcpStatusComplete"), rt("mcpListRead"), data);
                return;
            }
            if (!data.name || !data.status) return;
            const label = data.name;
            const status = data.status === "starting"
                ? { text: rt("mcpStarting", { name: label }), detail: rt("mcpConnecting"), status: "running" as const }
                : data.status === "ready"
                    ? { text: rt("mcpReadyNamed", { name: label }), detail: rt("toolsReady"), status: "ready" as const }
                    : data.status === "failed"
                        ? { text: rt("mcpFailedNamed", { name: label }), detail: data.error || rt("toolInitFailed"), status: "error" as const }
                        : { text: rt("mcpCanceledNamed", { name: label }), detail: rt("toolInitCanceled"), status: "error" as const };
            addEventLog(status.text, status.detail, data);
        });
        source.addEventListener("conversation_changed", (event) => {
            const data = parseEventData<AgentConversationState>(event);
            if (data) enqueueEvent(() => { applyConversationState(data); });
        });
        source.addEventListener("workspace_changed", (event) => {
            const data = parseEventData<AgentWorkspaceEvent>(event);
            if (!data) return;
            enqueueEvent(() => {
                if (data.conversation) applyConversationState(data.conversation);
                else applyWorkspaceChange(data);
                if (!data.draftThread) void loadThreads(Boolean(data.emptyThread));
            });
        });
        source.addEventListener("chat_message", (event) => {
            const data = parseEventData<AgentChatEvent>(event);
            if (!data?.message) return;
            enqueueEvent(() => {
                if (!isCurrentThreadEvent(data)) return;
                if (!registerLiveAgentTurn(data, authoritativeHistoryTurnsRef.current, liveTurnKeysRef.current)) return;
                const current = useAgentStore.getState();
                const threadId = data.threadId || data.message!.threadId || current.activeThreadId;
                const turnId = data.turnId ?? data.message!.turnId ?? "";
                const clientMessageId = data.message!.clientMessageId || data.message!.itemId || data.message!.id;
                if (current.activeThreadId !== threadId) return;
                const next = scopeChatItem(data.message!, threadId, turnId, current.engine);
                const currentMessages = data.message!.role === "user" && clientMessageId
                    ? current.messages.filter((item) => item.role !== "user" || item.clientMessageId !== clientMessageId || item.id === next.id)
                    : current.messages;
                const messages = upsertAgentMessage(currentMessages, next);
                setAgentState({ messages });
            });
        });
        source.addEventListener("agent_log", (event) => {
            if (!isCurrentConnection()) return;
            const text = parseEventData<{ text?: unknown }>(event)?.text;
            addEventLog(rt("log"), text, text);
        });
        source.addEventListener("skills_changed", (event) => {
            if (!isCurrentConnection()) return;
            const data = parseEventData<{ forceReload?: boolean }>(event);
            void loadSkills(endpoint, token, Boolean(data?.forceReload));
        });
        source.addEventListener("agent_error", (event) => {
            const data = parseEventData<AgentEventPayload>(event);
            if (!data) return;
            enqueueEvent(() => {
                if (!isCurrentThreadEvent(data)) return;
                if (!registerLiveAgentTurn(data, authoritativeHistoryTurnsRef.current, liveTurnKeysRef.current)) return;
                showAgentError(data.message, data, !data.replayed);
            });
        });
        source.onerror = () => {
            if (disposed || protocolRejected) return;
            const wasConnected = connectedRef.current;
            const silent = useAgentStore.getState().silentConnect && !wasConnected;
            const text = rt(wasConnected ? "connectionLostDescription" : "connectionFailedDescription");
            if (!errorLoggedRef.current || wasConnected) {
                addEventLog(rt(wasConnected ? "connectionLost" : "connectionFailed"), text);
                if (!headless && !silent) message.error(text);
            }
            errorLoggedRef.current = true;
            connectedRef.current = false;
            setAgentConnection(endpoint, clientId, "");
            pendingToolRef.current = null;
            setAgentState({
                activity: rt(wasConnected ? "connectionLost" : "connectionFailed"),
                connected: false,
                connectionId: "",
                waiting: false,
                sending: false,
                connectError: silent ? "" : text,
                silentConnect: false,
                fragmentBootstrap: false,
                pendingTool: null,
                pendingApprovals: [],
            });
            useAgentSkillStore.getState().reset();
            // Multiple CONNECTING errors can belong to one outage. Keep the browser's
            // reconnect loop alive once this stream has completed its first handshake.
            if (!hasConnected) {
                source.close();
                setAgentState({ enabled: false });
            }
        };
        return () => {
            disposed = true;
            source.close();
            connectedRef.current = false;
            setAgentConnection(endpoint, clientId, "");
            loadThreadsSequenceRef.current += 1;
            useAgentSkillStore.getState().reset();
        };
    }, [applyConversationState, applyWorkspaceChange, clientReady, enabled, endpoint, loadSkills, loadThreads, message, setAgentState, token]);

    // 连接和切换共用服务端准备入口，各引擎恢复自己的线程。
    useEffect(() => {
        localStorage.setItem("canvas-agent-engine", engine);
        if (!connected) return;
        let disposed = false;
        if (useAgentStore.getState().waiting) { void loadThreads(); return; }
        loadThreadsSequenceRef.current += 1;
        threadMessagesRef.current.clear();
        const authoritative = authoritativeHistoryTurnsRef.current;
        const live = liveTurnKeysRef.current;
        authoritative.clear();
        live.clear();
        const current = useAgentStore.getState();
        if (current.conversation.engine !== engine) {
            canvasContextRef.current?.discardTurn();
            setAgentState({ messages: [], activeThreadId: "", activeTurnId: "", threads: [], pendingTool: null, pendingApprovals: [], tokenUsage: null, conversation: { ...current.conversation, engine, status: "preparing", threadId: "", mcpStatuses: {}, error: undefined } });
        }
        const clientId = clientIdRef.current;
        void fetchAgentJson<AgentWorkspaceResponse>(endpoint, token, `/agent/${engine}/prepare`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ clientId, permissionMode }) })
            .then((result) => {
                if (disposed) return;
                if (result.conversation) applyConversationState(result.conversation, true);
                void loadThreads();
            })
            .catch((error) => {
                if (disposed) return;
                const state = agentErrorState(error);
                if (state) { applyConversationState(state, true); return; }
                const current = useAgentStore.getState();
                const text = error instanceof Error ? error.message : String(error);
                const conversation = { ...current.conversation, status: "failed" as const, error: text };
                setAgentState({ conversation, ...conversationBootstrapView(conversation) });
                addEventLog(rt("conversationInitFailed"), error);
            });
        return () => { disposed = true; };
    }, [applyConversationState, connected, endpoint, engine, loadThreads, setAgentState, token]);

    useEffect(() => {
        if (connected) void loadSkills(endpoint, token);
    }, [connected, endpoint, engine, loadSkills, token]);

    useEffect(() => {
        if (!connected) {
            modelListLoadedRef.current = false;
            return;
        }
        const preferDefault = !modelListLoadedRef.current;
        let disposed = false;
        setAgentState({ models: [] });
        const request = engine === "pi" ? fetchPiModels(endpoint, token) : fetchAgentJson<AgentModelsResponse>(endpoint, token, "/agent/codex/models");
        void request.then(({ data = [] }) => {
            if (disposed) return;
            modelListLoadedRef.current = true;
            const names = new Set<string>();
            const models = data.flatMap((item) => {
                const name = item.displayName || item.model;
                const efforts = item.supportedReasoningEfforts.filter(({ reasoningEffort }) => AGENT_REASONING_EFFORTS.has(reasoningEffort) && (engine === "pi" || reasoningEffort !== "none"));
                if (item.model === "codex-auto-review" || names.has(name) || !efforts.length) return [];
                names.add(name);
                const rawContextWindow = Number(item.contextWindow ?? (item as AgentModel & { context_window?: number }).context_window);
                const contextWindow = Number.isFinite(rawContextWindow) && rawContextWindow > 0 ? rawContextWindow : undefined;
                const defaultReasoningEffort = efforts.some((effort) => effort.reasoningEffort === item.defaultReasoningEffort) ? item.defaultReasoningEffort : efforts[0].reasoningEffort;
                return [{ ...item, ...(contextWindow ? { contextWindow } : {}), supportedReasoningEfforts: efforts, defaultReasoningEffort }];
            });
            if (!models.length) return setAgentState({ models: [], model: "", defaultModel: "", reasoningEffort: "" });
            const configuredDefault = localStorage.getItem(agentDefaultModelStorageKey(engine)) || "";
            const savedModel = useAgentStore.getState().model;
            const selectedModel = selectAgentModel(models, configuredDefault, savedModel, preferDefault);
            const current = models.find((item) => item.model === selectedModel)!;
            const defaultModel = models.find((item) => item.model === configuredDefault)?.model || models.find((item) => item.isDefault)?.model || "";
            const savedEffort = useAgentStore.getState().reasoningEffort;
            const efforts = current.supportedReasoningEfforts.map((item) => item.reasoningEffort);
            const nextEffort = efforts.includes(savedEffort as AgentReasoningEffort) ? savedEffort as AgentReasoningEffort : current.defaultReasoningEffort || efforts[0];
            localStorage.setItem("canvas-agent-model", current.model);
            localStorage.setItem("canvas-agent-reasoning-effort", nextEffort);
            setAgentState({ models, model: current.model, defaultModel, reasoningEffort: nextEffort });
        }).catch((error) => addEventLog(rt("modelListFailed"), error));
        return () => { disposed = true; };
    }, [connected, endpoint, engine, modelsRevision, setAgentState, token]);

    useEffect(() => {
        if (!connected) return;
        const activate = () => void activateAgentClient(endpoint, token, clientIdRef.current);
        const activateVisible = () => {
            if (document.visibilityState === "visible") activate();
        };
        window.addEventListener("focus", activate);
        document.addEventListener("visibilitychange", activateVisible);
        return () => {
            window.removeEventListener("focus", activate);
            document.removeEventListener("visibilitychange", activateVisible);
        };
    }, [connected, endpoint, token]);
    const compactContext = async () => {
        if (compactContextInFlightRef.current) return;
        const current = useAgentStore.getState();
        if (!current.connected || !current.activeThreadId || !["ready", "warning"].includes(current.conversation.status) || current.waiting || current.sending || current.queue.length) return;
        compactContextInFlightRef.current = true;
        setCompactingContext(true);
        const selectedEngine = current.engine;
        const threadId = current.activeThreadId;
        const conversationId = current.conversation.conversationId;
        const previousUsage = current.tokenUsage;
        setAgentState({ tokenUsage: null });
        try {
            const compact = selectedEngine === "pi" ? compactPiThread : compactCodexThread;
            await compact(endpoint, token, {
                threadId,
                clientId: clientIdRef.current,
                conversationId,
                expectedRevision: current.conversation.revision,
                ...(selectedEngine === "pi" ? { model: current.model, effort: current.reasoningEffort } : {}),
            });
            const latest = useAgentStore.getState();
            if (latest.engine === selectedEngine && latest.activeThreadId === threadId && latest.conversation.conversationId === conversationId) message.success(t("agent.composer.contextCompacted"));
        } catch (error) {
            const latest = useAgentStore.getState();
            const sameConversation = latest.engine === selectedEngine && latest.activeThreadId === threadId && latest.conversation.conversationId === conversationId;
            if (sameConversation && latest.tokenUsage === null) setAgentState({ tokenUsage: previousUsage });
            if (sameConversation) message.error(error instanceof Error ? error.message : t("agent.composer.contextCompactFailed"));
        } finally {
            compactContextInFlightRef.current = false;
            setCompactingContext(false);
        }
    };

    const sendPrompt = async () => {
        // 以 store 为准读取当前输入，避免 await 之后使用过期的闭包值。
        const snapshot = useAgentStore.getState();
        const text = snapshot.prompt.trim();
        const files = snapshot.attachments;
        const skillState = useAgentSkillStore.getState();
        const selectedSkill = skillState.selectedSkill;
        const currentState = snapshot;
        const canvasNodeIds = new Set(currentState.canvasContext?.snapshot.nodes.map((node) => node.id) || []);
        const liveCanvas = currentState.canvasContext?.snapshot;
        const liveNodesById = liveCanvas ? new Map(liveCanvas.nodes.map((node) => [node.id, node])) : undefined;
        const liveReferences = currentState.canvasReferences.some((item) => item.companionText) && liveCanvas
            ? new Map(buildCanvasResourceReferences(liveCanvas.nodes, liveCanvas.connections).map((item) => [item.nodeId, item])) : undefined;
        const canvasReferences = currentState.canvasReferences.filter((item) => canvasNodeIds.has(item.nodeId)).flatMap((item) => {
            if (!item.companionText || !liveReferences || !liveCanvas) return [item];
            const latest = liveReferences.get(item.nodeId);
            const node = liveNodesById?.get(item.nodeId);
            if (!latest || !node) return [];
            const label = latest.kind === item.kind ? item.label : latest.label;
            const companionText = formatNodeCompanionText(node, label, latest.kind, liveCanvas.nodes, liveCanvas.connections) ?? latest.companionText;
            return [{ ...latest, label, text: latest.kind === "text" && companionText ? companionText : latest.text, companionText }];
        });
        if (canvasReferences.length !== currentState.canvasReferences.length) {
            setAgentState({ canvasReferences });
            message.warning(rt(canvasReferences.length ? "someCanvasReferencesMissing" : "canvasReferencesMissing"));
        }
        const baseRequestPrompt = promptWithCanvasReferences(promptWithAttachments(text, files), canvasReferences);
        if (!baseRequestPrompt) return;
        const config = useConfigStore.getState().config;
        const generationPreferences = buildAgentGenerationPreferences(config);
        const requestPrompt = `${baseRequestPrompt}${formatAgentGenerationPreferences(generationPreferences, config)}`;
        // 运行中允许排队：turn 进行时会话状态是 running，不能只认 ready/warning。
        const queueing = currentState.sending || currentState.waiting;
        const canSendNow = ["ready", "warning"].includes(currentState.conversation.status);
        if (!currentState.connected || !requestPrompt || currentState.loadingThreads) return;
        if (!canSendNow && !queueing) return;
        let referenceImages: AgentImageAttachment[] = [];
        if (canvasReferences.some((item) => item.kind === "image")) {
            if (!queueing) setAgentState({ sending: true, activity: rt("readingCanvasImages") });
            try {
                referenceImages = (await resolveCanvasReferenceImages(canvasReferences, liveCanvas?.nodes || [], liveCanvas?.connections)).map((image) => ({ ...image, kind: "image" as const }));
            } catch (error) {
                if (!queueing) setAgentState({ sending: false, activity: rt("canvasImageReadFailed") });
                addMessage({ role: "error", title: rt("canvasImageReadFailed"), text: error instanceof Error ? error.message : rt("canvasImageReadFailed") });
                return;
            }
        }
        const requestFiles: AgentAttachment[] = [...files, ...referenceImages.filter((reference) => !files.some((file) => file.kind === "image" && file.dataUrl === reference.dataUrl))];
        // 入队前的校验不应改动当前 turn 的 sending 状态。
        const reject = (title: string, detail: string) => {
            if (!queueing) setAgentState({ sending: false, activity: title });
            addMessage({ role: "error", title, text: detail });
        };
        if (requestFiles.filter((file) => file.kind === "image").length > MAX_ATTACHMENTS) return reject(rt("tooManyImages"), rt("imageCountLimit", { count: MAX_ATTACHMENTS }));
        if (requestFiles.filter((file) => file.kind === "file").length > MAX_FILE_ATTACHMENTS) return reject(rt("tooManyFiles"), rt("fileCountLimit", { count: MAX_FILE_ATTACHMENTS }));
        if (requestFiles.some((file) => file.kind === "file" && file.uploadState === "uploading")) return reject(rt("uploadingFiles"), rt("waitForUpload"));
        // 上传失败的文件不能静默丢弃，要求用户移除或重新上传。
        if (requestFiles.some((file) => file.kind === "file" && file.uploadState === "failed")) return reject(rt("fileUploadFailed"), rt("removeFailedFile"));
        if (attachmentPayloadBytes(requestFiles) > MAX_ATTACHMENT_PAYLOAD_BYTES) return reject(rt("imageTooLarge"), rt("imagePayloadTooLarge"));
        const messageId = createId();
        const userText = text || rt(files.length ? "imagesSent" : "canvasReferencesSent", { count: files.length || canvasReferences.length });
        const messageReferences: AgentCanvasReference[] = await Promise.all(canvasReferences.map(async ({ nodeId, label, title, kind, previewUrl, text }) => {
            const image = referenceImages.find((item) => item.id === `canvas:${nodeId}`);
            return { nodeId, label, title, kind, previewUrl: image && image.kind === "image" ? (await createMessageAttachmentMetadata(image)).url : previewUrl, text };
        }));
        const messageSkill = selectedSkill ? { name: selectedSkill.name, path: selectedSkill.path, displayName: selectedSkill.interface?.displayName || undefined } : undefined;
        // 本轮输入已经解析完成；运行中则入队，空闲时直接发送。
        const outgoing: AgentQueuedMessage = { id: messageId, promptText: requestPrompt, draftText: text, text: userText, attachments: requestFiles, canvasReferences, messageReferences, skill: messageSkill, ...(selectedSkill ? { skillRevision: skillState.selectionRevision } : {}) };
        setAgentState({ prompt: "", attachments: [], canvasReferences: [] });
        if (queueing) {
            setAgentStoreQueue([...useAgentStore.getState().queue, outgoing]);
            // 手动加入队列同样恢复自动排空，避免暂停标记让新消息一直等待。
            if (useAgentStore.getState().queuePaused) setAgentState({ queuePaused: false });
            addEventLog(rt("queueAdded"), compactText(userText) || rt("queuedMessageOnly"));
            return;
        }
        // 手动发送会恢复自动排空。
        setAgentState({ queuePaused: false });
        await dispatchMessage(outgoing);
    };

    /** 发送一条已经整理好的消息；直接发送和队列排空共用同一条路径。 */
    const dispatchMessage = async (outgoing: AgentQueuedMessage) => {
        const { id: messageId, promptText: requestPrompt, text: userText, attachments: files, canvasReferences, messageReferences, draftText } = outgoing;
        const messageSkill = outgoing.skill;
        // 只在入队时的 Skill 选择仍然有效时清除，避免误清用户后来重新选的 Skill。
        if (messageSkill) clearSkillSelection(outgoing.skillRevision);
        loadThreadsSequenceRef.current += 1;
        const currentBeforeSend = useAgentStore.getState();
        const requestThreadId = currentBeforeSend.activeThreadId;
        setAgentState({ activity: rt("sending"), sending: true, loadingThreads: false, activeTurnId: "", messages: currentBeforeSend.messages });
        addMessage({ id: messageId, itemId: "synthetic:user", clientMessageId: messageId, threadId: requestThreadId, turnId: "", role: "user", text: userText, attachments: files, canvasReferences: messageReferences, skill: messageSkill });
        let threadId = requestThreadId;
        try {
            // 文件附件已在选择时上传到工作区，这里只提交 fileId，图片仍走 dataUrl。
            const messageAttachments = (await Promise.all(files.map(async (item) => item.kind === "file" ? { id: item.id, name: item.name, type: item.type, size: item.size, kind: "file" as const, fileId: item.fileId } : createMessageAttachmentMetadata(item))));
            const messageMetadata = {
                ...(messageAttachments.length ? { attachments: messageAttachments } : {}),
                ...(messageReferences.length ? { canvasReferences: messageReferences } : {}),
                ...(messageSkill ? { skill: messageSkill } : {}),
            };
            const modelName = models.find((item) => item.model === model)?.displayName || model || rt("defaultModel");
            const effortName = reasoningEffort ? i18n.t(`agent.composer.effort.${reasoningEffort}`) : rt("defaultEffort");
            addEventLog(rt("sendTask"), `${modelName} · ${effortName}${messageSkill ? ` · Skill ${messageSkill.name}` : ""}${files.length ? ` · ${rt("attachmentCount", { count: files.length })}` : ""}${canvasReferences.length ? ` · ${rt("canvasReferenceCount", { count: canvasReferences.length })}` : ""} · ${compactText(userText) || rt(canvasReferences.length ? "canvasReferencesOnly" : "attachmentsOnly")}`);
            const pageContext = formatAgentPageContext({
                engine,
                workspace: getActiveWorkspace(),
                pathname: window.location.pathname,
                canvas: useAgentStore.getState().canvasContext?.snapshot ?? null,
            });
            const accepted = await fetchAgentJson<AgentTurnResponse>(endpoint, token, `/agent/${engine}/turn`, {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({
                    prompt: requestPrompt + pageContext,
                    messageText: userText,
                    messageId,
                    clientId: clientIdRef.current,
                    threadId,
                    conversationId: currentBeforeSend.conversation.conversationId,
                    expectedRevision: currentBeforeSend.conversation.revision,
                    permissionMode,
                    model,
                    effort: reasoningEffort,
                    skill: messageSkill ? { name: messageSkill.name, path: messageSkill.path } : undefined,
                    attachments: files.map((item) => item.kind === "file"
                        ? { id: item.id, name: item.name, type: item.type, size: item.size, fileId: item.fileId }
                        : { id: item.id, name: item.name, type: item.type, size: item.size, width: item.width, height: item.height, dataUrl: item.dataUrl }),
                    messageMetadata,
                }),
            });
            threadId = accepted.threadId || threadId;
            if (!threadId) throw new Error(rt("startConversationFailed"));
            files.forEach((item) => {
                if (item.kind !== "image" || !attachmentUrlsRef.current.has(item.url)) return;
                URL.revokeObjectURL(item.url);
                attachmentUrlsRef.current.delete(item.url);
            });
        } catch (error) {
            const failureText = error instanceof Error ? error.message : rt("sendFailed");
            const response = error instanceof AgentApiError ? error.response as { code?: string; state?: AgentConversationState } : undefined;
            if (response?.state) applyConversationState(response.state);
            const stale = response?.code === "CONVERSATION_STALE";
            const busyFailure = response?.code === "CONVERSATION_BUSY" || failureText.includes("Codex 正在运行");
            const state = useAgentStore.getState();
            const removeFailedPending = (messages: AgentChatItem[]) => messages.filter((item) => item.clientMessageId !== messageId || Boolean(item.turnId));
            threadMessagesRef.current.forEach((messages, cachedThreadId) => {
                const next = removeFailedPending(messages);
                if (next.length !== messages.length) threadMessagesRef.current.set(cachedThreadId, next);
            });
            const ownsCurrentThread = state.activeThreadId === (threadId || requestThreadId);
            // 失败的消息放回输入框而不是队列，避免自动重发形成循环。
            // 输入框已被用户重新编辑时保持用户内容，只提示发送失败。
            const draftFree = !state.prompt && !state.attachments.length && !state.canvasReferences.length;
            if (!draftFree) addEventLog(rt("sendFailedKeptDraft"), rt("sendFailedKeptDraftDetail"));
            if (ownsCurrentThread) {
                setAgentState({
                    activity: rt(stale ? "conversationSynced" : busyFailure ? "codexRunning" : "sendFailed"),
                    sending: false,
                    messages: removeFailedPending(state.messages),
                    ...(draftFree ? { prompt: draftText, attachments: files, canvasReferences } : {}),
                });
                addMessage({ threadId: state.activeThreadId, turnId: "", role: "error", title: rt(stale ? "conversationSynced" : busyFailure ? "taskStillRunning" : "sendFailed"), text: failureText });
            } else {
                setAgentState({ sending: false, messages: removeFailedPending(state.messages), ...(draftFree ? { prompt: draftText, attachments: files, canvasReferences } : {}) });
            }
            addEventLog(rt("sendFailed"), error);
        }
    };

    /** 当前 turn 结束后按顺序发送队首消息。 */
    const drainQueue = useCallback(() => {
        // effect 触发与 setState 生效之间存在一帧窗口，用同步标记防止同一条消息被发出两次。
        if (drainInFlightRef.current || drainHoldRef.current) return;
        const state = useAgentStore.getState();
        if (state.queuePaused) return;
        if (!state.connected || state.sending || state.waiting || state.loadingThreads) return;
        if (!["ready", "warning"].includes(state.conversation.status)) return;
        const [next, ...rest] = state.queue;
        if (!next) return;
        drainInFlightRef.current = true;
        useAgentStore.setState({ queue: rest });
        void Promise.resolve(dispatchRef.current(next)).finally(() => { drainInFlightRef.current = false; });
    }, []);
    // dispatchMessage 在 drainQueue 之后定义，用 ref 打破顺序依赖。
    dispatchRef.current = dispatchMessage;
    drainQueueRef.current = drainQueue;
    // 排队消息等 turn 真正结束（不再是 sending/waiting/loadingThreads）后再发下一条。
    // 事件回调里直接排空会被随后的 loadThreads 置为 loadingThreads 而跳过，因此改为状态驱动。
    useEffect(() => {
        if (queuePaused || !queue.length || sending || waiting || loadingThreads) return;
        if (conversation.status !== "ready" && conversation.status !== "warning") return;
        drainQueueRef.current();
    }, [conversation.status, loadingThreads, queue.length, queuePaused, sending, waiting]);

    /** turn 真正结束：没有发送/等待、历史已读完且会话回到可发送状态。 */
    const turnIsIdle = useCallback(() => {
        const state = useAgentStore.getState();
        return state.connected && !state.sending && !state.waiting && !state.loadingThreads && !state.activeTurnId && ["ready", "warning"].includes(state.conversation.status);
    }, []);

    /** 发出中断后等待后端 turn 真正结束，避免下一次发送被判定为并发 turn。 */
    const waitForTurnIdle = async () => {
        await waitUntil(turnIsIdle, INTERRUPT_WAIT_TIMEOUT_MS);
        return turnIsIdle();
    };

    /** 首次发送后 turn id 可能还没返回，先等 turn 真正开始再请求中断。 */
    const waitForTurnStarted = async () => {
        if (!useAgentStore.getState().activeTurnId) await waitUntil(() => Boolean(useAgentStore.getState().activeTurnId) || (!useAgentStore.getState().sending && !useAgentStore.getState().waiting), INTERRUPT_WAIT_TIMEOUT_MS);
    };

    const stopTurn = async () => {
        if (!connected || (!sending && !waiting)) return;
        // 用户主动停止时暂停队列，避免刚停下又自动发出下一条。
        setAgentState({ queuePaused: true, activity: rt("stopping") });
        try {
            if (engine === "pi") await interruptPiTurn(endpoint, token);
            else await interruptCodexTurn(endpoint, token, useAgentStore.getState().activeThreadId || undefined);
            addEventLog(rt("stopTask"), rt("taskStopped"));
        } catch (error) {
            setAgentState({ activity: rt("stopFailed") });
            addEventLog(rt("stopFailed"), error);
        }
    };

    /** 把输入框里的草稿插到现有队列之前，立即打断当前回复并发送。 */
    const interruptAndSend = async () => {
        if (jumpInFlightRef.current || !connected || (!sending && !waiting)) return;
        jumpInFlightRef.current = true;
        drainHoldRef.current = true;
        setQueueActionId("draft");
        setAgentState({ activity: rt("interrupting") });
        try {
            if (!useAgentStore.getState().activeTurnId) await waitForTurnStarted();
            try {
                if (engine === "pi") await interruptPiTurn(endpoint, token);
                else await interruptCodexTurn(endpoint, token, useAgentStore.getState().activeThreadId || undefined);
                addEventLog(rt("interruptReply"), rt("replyInterrupted"));
            } catch (error) {
                if (!turnIsIdle()) addEventLog(rt("stopFailed"), error);
            }
            if (!await waitForTurnIdle()) {
                addEventLog(rt("interruptTimeout"), rt("interruptTimeoutDetail"));
                return;
            }
            const latest = useAgentStore.getState();
            // 没有可发的新输入时只打断，暂停自动排队，避免剩余消息紧接着发出。
            if (!latest.prompt.trim() && !latest.attachments.length && !latest.canvasReferences.length) {
                setAgentState({ queuePaused: true });
                addEventLog(rt("queuePaused"), rt("queuePausedDetail", { count: latest.queue.length }));
                return;
            }
            // 新输入优先，但保留其余排队消息，发送完继续排队。
            setAgentState({ queuePaused: false });
            await sendPrompt();
        } finally {
            setQueueActionId("");
            jumpInFlightRef.current = false;
            drainHoldRef.current = false;
            drainQueueRef.current();
        }
    };

    /** 把指定排队消息插到队首立即发送；运行中先中断当前回复。 */
    const sendQueuedMessageNow = async (item: AgentQueuedMessage) => {
        if (jumpInFlightRef.current) return;
        const state = useAgentStore.getState();
        if (!state.queue.some((entry) => entry.id === item.id)) return;
        const busy = state.sending || state.waiting || state.conversation.status === "running";
        jumpInFlightRef.current = true;
        drainHoldRef.current = true;
        setQueueActionId(item.id);
        try {
            if (busy) {
                setAgentState({ activity: rt("interrupting") });
                if (!useAgentStore.getState().activeTurnId) await waitForTurnStarted();
                try {
                    if (engine === "pi") await interruptPiTurn(endpoint, token);
                    else await interruptCodexTurn(endpoint, token, useAgentStore.getState().activeThreadId || undefined);
                    addEventLog(rt("interruptReply"), rt("replyInterrupted"));
                } catch (error) {
                    if (!turnIsIdle()) addEventLog(rt("stopFailed"), error);
                }
                if (!await waitForTurnIdle()) {
                    addEventLog(rt("interruptTimeout"), rt("interruptTimeoutDetail"));
                    return;
                }
            }
            const latest = useAgentStore.getState();
            if (!latest.queue.some((entry) => entry.id === item.id)) return;
            setAgentState({ queue: latest.queue.filter((entry) => entry.id !== item.id), queuePaused: false });
            await dispatchMessage(item);
        } finally {
            setQueueActionId("");
            jumpInFlightRef.current = false;
            drainHoldRef.current = false;
            drainQueueRef.current();
        }
    };

    const removeQueuedMessage = (id: string) => {
        const state = useAgentStore.getState();
        const item = state.queue.find((entry) => entry.id === id);
        if (!item || jumpInFlightRef.current) return;
        releaseQueuedImages([item]);
        const queue = state.queue.filter((entry) => entry.id !== id);
        setAgentState({ queue, ...(queue.length ? {} : { queuePaused: false }) });
        addEventLog(rt("queueRemoved"), compactText(item.draftText || item.text) || rt("queuedMessageOnly"));
    };

    const resumeQueue = () => {
        setAgentState({ queuePaused: false });
        drainQueueRef.current();
    };
    const addAttachments = async (files: FileList | File[] | null) => {
        if (!files) return;
        const selected = Array.from(files);
        const images = selected.filter((file) => file.type.startsWith("image/"));
        const documents = selected.filter((file) => !file.type.startsWith("image/"));
        const prev = useAgentStore.getState().attachments;
        try {
            const next: AgentImageAttachment[] = await Promise.all(
                images.slice(0, Math.max(0, MAX_ATTACHMENTS - prev.filter((item) => item.kind === "image").length)).map(async (file) => {
                    const dataUrl = await readDataUrl(file);
                    const meta = await readImageMeta(dataUrl);
                    const url = URL.createObjectURL(file);
                    attachmentUrlsRef.current.add(url);
                    return { kind: "image" as const, id: createId(), name: file.name, type: file.type, size: file.size, width: meta.width, height: meta.height, url, dataUrl };
                }),
            );
            const merged = [...prev, ...next];
            if (attachmentPayloadBytes(merged) > MAX_ATTACHMENT_PAYLOAD_BYTES) {
                next.forEach((item) => {
                    URL.revokeObjectURL(item.url);
                    attachmentUrlsRef.current.delete(item.url);
                });
                addMessage({ role: "error", title: rt("imageTooLarge"), text: rt("imageLimit") });
            } else if (next.length) {
                setAgentState({ attachments: merged });
            }
            // 图片被拒绝不影响同批选中文件的独立上传。
            if (documents.length) void addFileAttachments(documents);
        } catch (error) {
            addMessage({ role: "error", title: rt("imageReadFailed"), text: error instanceof Error ? error.message : rt("imageReadFailed") });
        }
    };

    /** 非图片附件直接流式上传到工作区，发送时只提交 fileId。 */
    const addFileAttachments = async (documents: File[]) => {
        const current = useAgentStore.getState();
        if (current.engine === "pi") {
            addMessage({ role: "error", title: rt("fileUnsupported"), text: rt("fileUnsupportedDetail") });
            return;
        }
        const existing = current.attachments.filter((item) => item.kind === "file");
        const accepted = documents.slice(0, Math.max(0, MAX_FILE_ATTACHMENTS - existing.length));
        if (accepted.length < documents.length) addMessage({ role: "error", title: rt("tooManyFiles"), text: rt("fileCountLimit", { count: MAX_FILE_ATTACHMENTS }) });
        for (const file of accepted) {
            if (file.size > MAX_FILE_BYTES) {
                addMessage({ role: "error", title: rt("fileTooLarge"), text: rt("fileTooLargeDetail", { name: file.name, size: formatBytes(MAX_FILE_BYTES) }) });
                continue;
            }
            const id = createId();
            const pending: AgentFileAttachment = { kind: "file", id, name: file.name, type: file.type || "application/octet-stream", size: file.size, fileId: "", uploadState: "uploading", progress: 0 };
            setAgentState({ attachments: [...useAgentStore.getState().attachments, pending] });
            try {
                const uploaded = await uploadAgentFile(endpoint, token, file, {
                    onProgress: (percent) => updateAttachment(id, { progress: percent }),
                });
                updateAttachment(id, { fileId: uploaded.fileId, uploadState: "ready", progress: 100 });
            } catch (error) {
                updateAttachment(id, { uploadState: "failed" });
                addMessage({ role: "error", title: rt("fileUploadFailed"), text: error instanceof Error ? error.message : rt("fileUploadFailed") });
            }
        }
    };

    /** 只更新指定附件，避免覆盖同批次的其它上传状态。 */
    const updateAttachment = (id: string, patch: Partial<AgentFileAttachment>) => {
        setAgentState({ attachments: useAgentStore.getState().attachments.map((item) => (item.id === id && item.kind === "file" ? { ...item, ...patch } : item)) });
    };

    const removeAttachment = (id: string) => {
        const removed = attachments.find((item) => item.id === id);
        if (removed?.kind === "image" && attachmentUrlsRef.current.has(removed.url)) {
            URL.revokeObjectURL(removed.url);
            attachmentUrlsRef.current.delete(removed.url);
        }
        if (removed?.kind === "file" && removed.fileId) void deleteAgentFile(endpoint, token, removed.fileId).catch(() => undefined);
        setAgentState({ attachments: attachments.filter((item) => item.id !== id) });
    };

    const toolReceiptScope = (endpoint: string, workspaceId = workspaceHeaders()["x-infinite-canvas-workspace"] || ""): AgentToolReceiptScope => ({ endpoint, workspaceId, clientId: clientIdRef.current });
    const sendToolReceipt = async (scope: AgentToolReceiptScope, receipt: AgentToolResult) => {
        try {
            if (workspaceHeaders()["x-infinite-canvas-workspace"] !== scope.workspaceId) throw new Error("工作区已切换，保留原工具回执");
            const connectionId = agentConnectionId(scope.endpoint, scope.clientId);
            if (!connectedRef.current || !await postState(scope.endpoint, token, scope.clientId, canvasContextRef.current?.snapshot || null, connectionId)) throw new Error("画布状态尚未同步，保留工具回执等待重连核对");
            await postToolResult(scope.endpoint, token, scope.clientId, receipt, scope.workspaceId);
        } catch (error) {
            addEventLog(rt("toolReceiptPending"), error, { requestId: receipt.requestId });
            throw error;
        }
    };

    const handleToolCall = async (endpoint: string, token: string, payload: AgentPendingToolCall) => {
        const currentScope = canvasTurnScope();
        if (payload.connectionId !== agentConnectionId(endpoint, clientIdRef.current)) return;
        const context = canvasContextRef.current;
        payload = { ...payload, turnScope: payload.turnId ? currentScope : undefined, requestEngine: currentScope.engine, requestThreadId: currentScope.threadId, workspaceId: currentScope.workspaceId, canvasInstanceId: context?.instanceId, canvasProjectId: context?.snapshot.projectId };
        if (payload.name === "canvas_director_scene" || payload.name === "canvas_director_orbit") payload.directorSessionToken = directorSessionToken(String(payload.input?.nodeId || ""), payload.canvasProjectId || "", payload.workspaceId || "");
        if (payload.name === "canvas_director_orbit" && payload.input?.apply === true && (!payload.directorSessionToken || getActiveWorkspace()?.role === "viewer")) {
            await runToolCall(endpoint, token, payload);
            return;
        }
        if (payload.name === "canvas_director_orbit" ? payload.input?.apply === true : confirmToolsRef.current && isCanvasWriteTool(payload.name)) {
            if (pendingToolRef.current) {
                const scope = toolReceiptScope(endpoint, payload.workspaceId);
                await agentToolReceipts.execute(scope, payload, async () => { throw new Error(rt("pendingCanvasTool")); }, (receipt) => sendToolReceipt(scope, receipt));
                return;
            }
            pendingToolRef.current = payload;
            setAgentState({ pendingTool: payload });
            if (payload.name === "canvas_director_orbit") {
                const nodeId = String(payload.input?.nodeId || "");
                const projectId = payload.canvasProjectId;
                const workspaceId = payload.workspaceId;
                if (nodeId && projectId && workspaceId) void import("@/director-studio/host/agent-bridge")
                    .then(({ readDirectorScene }) => readDirectorScene(nodeId, projectId, workspaceId))
                    .then((scene) => {
                        const targetName = scene.objects.find((item) => item.id === payload.input?.targetObjectId)?.name;
                        if (pendingToolRef.current?.requestId === payload.requestId && targetName) {
                            const annotated = { ...payload, directorTargetName: targetName };
                            pendingToolRef.current = annotated;
                            setAgentState({ pendingTool: annotated });
                        }
                    }).catch(() => { /* The confirmed execution reports scope and scene errors through its receipt. */ });
            }
            addEventLog(rt("awaitingConfirmation"), payload, payload);
            return;
        }
        await runToolCall(endpoint, token, payload);
    };

    const runToolCall = async (endpoint: string, token: string, payload: AgentPendingToolCall) => {
        const scope = toolReceiptScope(endpoint, payload.workspaceId);
        await agentToolReceipts.execute(scope, payload, async () => {
            const current = useAgentStore.getState();
            if (payload.connectionId !== agentConnectionId(endpoint, scope.clientId) || current.engine !== payload.requestEngine || current.activeThreadId !== payload.requestThreadId || payload.turnId && (payload.threadId !== current.activeThreadId || payload.turnId !== current.activeTurnId)) throw new Error(rt("openCanvasFirst"));
            const turnScope = payload.turnScope;
            const canvasTarget = () => {
                const current = useAgentStore.getState();
                const context = canvasContextRef.current;
                if (current.engine !== payload.requestEngine || current.activeThreadId !== payload.requestThreadId || turnScope && (!turnScope.threadId || !turnScope.turnId || current.activeTurnId !== turnScope.turnId) || workspaceHeaders()["x-infinite-canvas-workspace"] !== payload.workspaceId || !context || context.instanceId !== payload.canvasInstanceId || context.snapshot.projectId !== payload.canvasProjectId) throw new Error(rt("openCanvasFirst"));
                return context;
            };
            let mayHaveChanged = false;
            try {
                addEventLog(toolName(payload.name), payload, payload);
                let result: unknown;
                if (isSiteTool(payload.name)) {
                    const context = canvasContextRef.current;
                    const canvas = context?.templateCanvas;
                    const templateCanvas = canvas && { ...canvas, insert: async (...args: Parameters<typeof canvas.insert>) => {
                        canvasTarget();
                        return await canvas.insert(...args);
                    } };
                    mayHaveChanged = isCanvasWriteTool(payload.name);
                    result = await runSiteTool(payload.name, payload.input || {}, navigate, { canvasSnapshot: context?.snapshot || null, templateCanvas });
                    if (/^prompts_(create|update|delete)$/.test(payload.name)) {
                        void queryClient.invalidateQueries({ queryKey: ["prompts"] });
                        void queryClient.invalidateQueries({ queryKey: ["side-panel-prompts"] });
                    }
                } else {
                    const input = payload.input || {};
                    if (payload.name === "site_navigate") {
                        const path = input.path || "/";
                        navigate(path);
                        result = { ok: true, path };
                    } else if (payload.name === "canvas_apply_ops") {
                        const context = canvasTarget();
                        mayHaveChanged = true;
                        result = context.applyOps(input.ops || [], turnScope);
                    } else if (payload.name === "canvas_create_attachment_nodes" || payload.name === "canvas_import_artifact") {
                        canvasTarget();
                        const ops = payload.name === "canvas_create_attachment_nodes"
                            ? await attachmentNodeOps(endpoint, token, scope.clientId, input.nodes)
                            : await artifactNodeOps(endpoint, token, input.files);
                        if (payload.connectionId !== agentConnectionId(endpoint, scope.clientId)) throw new Error(rt("openCanvasFirst"));
                        const context = canvasTarget();
                        mayHaveChanged = true;
                        const applied = context.applyOps(ops, turnScope);
                        result = payload.name === "canvas_import_artifact"
                            ? { ...applied, createdNodeIds: ops.flatMap((op) => op.type === "add_node" && op.id ? [op.id] : []) }
                            : applied;
                    } else if (payload.name === "canvas_export_image") {
                        const context = canvasTarget();
                        result = await exportCanvasImage(endpoint, token, context.snapshot, input as { nodeId: string; imageId?: string; threadId: string });
                    } else if (payload.name === "canvas_director_scene" || payload.name === "canvas_director_orbit") {
                        const context = canvasTarget();
                        const nodeId = String(input.nodeId);
                        if (!context.snapshot.nodes.some((node) => node.id === nodeId && node.type === "director-desk:studio")) throw new Error("当前画布中没有此导演台节点");
                        if (!payload.directorSessionToken || directorSessionToken(nodeId, context.snapshot.projectId, payload.workspaceId) !== payload.directorSessionToken) throw new Error("导演台已关闭或切换，请重新读取场景");
                        const { directorOrbit, readDirectorScene } = await import("@/director-studio/host/agent-bridge");
                        canvasTarget();
                        if (payload.name === "canvas_director_scene") result = await readDirectorScene(nodeId, context.snapshot.projectId, payload.workspaceId);
                        else {
                            result = await directorOrbit(nodeId, context.snapshot.projectId, payload.workspaceId, input as { targetObjectId: string; distance: number; height: number; count: number; apply?: boolean }, () => {
                                canvasTarget();
                                if (directorSessionToken(nodeId, context.snapshot.projectId, payload.workspaceId) !== payload.directorSessionToken) throw new Error("导演台已关闭或切换，请重新读取场景");
                                mayHaveChanged = true;
                            });
                        }
                    } else {
                        result = canvasTarget().snapshot;
                    }
                }
                addEventLog(rt("toolCompleted", { tool: toolName(payload.name) }), result, result);
                return result;
            } catch (error) {
                if (mayHaveChanged) {
                    addEventLog(rt("toolOutcomeUnknown"), error, { requestId: payload.requestId });
                    throw new AgentToolOutcomeUnknownError();
                }
                throw error;
            }
        }, (receipt) => sendToolReceipt(scope, receipt));
    };

    const rejectPendingTool = async () => {
        if (!pendingTool) return;
        const tool = pendingTool;
        pendingToolRef.current = null;
        setAgentState({ pendingTool: null });
        const scope = toolReceiptScope(endpoint, tool.workspaceId);
        await agentToolReceipts.execute(scope, tool, async () => { throw new Error(rt("canvasToolCanceled")); }, (receipt) => sendToolReceipt(scope, receipt));
    };
    const approvePendingTool = async () => {
        if (!pendingTool) return;
        const tool = pendingTool;
        pendingToolRef.current = null;
        setAgentState({ pendingTool: null });
        await runToolCall(endpoint, token, tool);
    };
    useEffect(() => {
        const decide = (event: Event) => {
            const { requestId, decision } = (event as CustomEvent<{ requestId: string; decision: "approve" | "reject" }>).detail;
            if (pendingToolRef.current?.requestId !== requestId) return;
            if (decision === "approve") void approvePendingTool();
            else void rejectPendingTool();
        };
        window.addEventListener("canvas-director-tool-decision", decide);
        return () => window.removeEventListener("canvas-director-tool-decision", decide);
    });

    const decideApproval = async (approval: AgentPendingApproval, decision: "accept" | "acceptForSession" | "decline") => {
        const current = useAgentStore.getState();
        const pending = current.pendingApprovals.find((item) => item.requestId === approval.requestId);
        if (!pending || pending.deciding) return;
        setAgentState({ pendingApprovals: current.pendingApprovals.map((item) => item.requestId === approval.requestId ? { ...item, deciding: decision } : item), activity: rt("submittingApproval") });
        try {
            await postCodexApproval(endpoint, token, approval.requestId, decision);
            const latest = useAgentStore.getState();
            if (latest.pendingApprovals.some((item) => item.requestId === approval.requestId)) setAgentState({ activity: rt("waitingCodexApproval") });
        } catch (error) {
            const latest = useAgentStore.getState();
            const expired = error instanceof Error && error.message.includes("审批请求已失效");
            const resolved = expired || !latest.pendingApprovals.some((item) => item.requestId === approval.requestId);
            const pendingApprovals = resolved
                ? latest.pendingApprovals.filter((item) => item.requestId !== approval.requestId)
                : latest.pendingApprovals.map((item) => item.requestId === approval.requestId ? { ...item, deciding: undefined } : item);
            setAgentState({ pendingApprovals, activity: approvalActivity(pendingApprovals, latest.waiting, latest.activity) });
            if (resolved) return;
            addEventLog(rt("approvalFailed"), error);
            message.error(error instanceof Error ? error.message : rt("approvalFailed"));
        }
    };

    const changePermissionMode = (nextMode: AgentPermissionMode) => {
        const apply = () => {
            localStorage.setItem("canvas-agent-permission-mode", nextMode);
            setAgentState({ permissionMode: nextMode });
        };
        if (nextMode !== "full") return apply();
        modal.confirm({
            title: rt("enableFullAccess"),
            content: rt("fullAccessDescription"),
            okText: rt("enableFullAccessAction"),
            okType: "danger",
            cancelText: t("common.cancel"),
            onOk: apply,
        });
    };

    const toggleAgentConnection = async ({ silent = false }: { silent?: boolean } = {}) => {
        if (enabled) {
            clearAgentSession({ enabled: false, connected: false, activity: rt("offline"), connectError: "" });
            return;
        }
        const urlToken = searchParams.get("agentToken") || "";
        const urlEndpoint = searchParams.get("agentUrl") || "";
        // A saved token (including the remote server-managed token) already
        // identifies the agent. Only password-less local bootstrap needs the
        // unauthenticated /config discovery request.
        const discovered = urlToken || token.trim() ? null : await discoverAgentConfig(endpoint || DEFAULT_AGENT_URL);
        const nextEndpoint = (urlEndpoint || discovered?.url || endpoint || DEFAULT_AGENT_URL).trim().replace(/\/$/, "");
        const nextToken = (urlToken || token.trim() || discovered?.token || "").trim();
        if (!nextEndpoint) {
            const text = rt("addressRequired");
            if (!silent) {
                setAgentState({ connectError: text });
                if (!headless) message.warning(text);
            }
            return;
        }
        if (!nextToken) {
            const text = rt("agentNotFound");
            if (!silent) {
                setAgentState({ connectError: text });
                if (!headless) message.warning(text);
            }
            return;
        }
        try {
            const parsed = new URL(nextEndpoint);
            if (parsed.protocol !== "http:" && parsed.protocol !== "https:") throw new Error("invalid protocol");
        } catch {
            const text = rt("invalidAddress");
            if (!silent) {
                setAgentState({ connectError: text });
                if (!headless) message.warning(text);
            }
            return;
        }
        errorLoggedRef.current = false;
        setAgentState({ url: nextEndpoint, token: nextToken, enabled: true, connected: false, silentConnect: silent, fragmentBootstrap: false, activity: rt("connecting"), connectError: "", activeTab: "setup" });
    };

    useLayoutEffect(() => {
        const bootstrap = readAgentUrlBootstrap(hash);
        if (!bootstrap) return;
        navigate(`${window.location.pathname}${window.location.search}${bootstrap.remainingHash}`, { replace: true });
        if (!bootstrap.url || !bootstrap.token) {
            setAgentState({ fragmentBootstrap: false, activeTab: "setup", connectError: rt(!bootstrap.url ? "addressRequired" : "agentNotFound") });
            useAgentStore.getState().openPanel();
            return;
        }
        try {
            const parsed = new URL(bootstrap.url);
            if (parsed.protocol !== "http:" && parsed.protocol !== "https:") throw new Error("invalid protocol");
        } catch {
            setAgentState({ fragmentBootstrap: false, activeTab: "setup", connectError: rt("invalidAddress") });
            useAgentStore.getState().openPanel();
            return;
        }
        errorLoggedRef.current = false;
        setAgentState({ url: bootstrap.url.replace(/\/$/, ""), token: bootstrap.token, enabled: true, connected: false, silentConnect: true, fragmentBootstrap: true, confirmTools: false, activity: rt("connecting"), connectError: "", activeTab: "setup" });
    }, [hash, navigate, setAgentState]);

    useEffect(() => {
        if (urlAgentAutoConnect && confirmTools) setAgentState({ confirmTools: false });
    }, [confirmTools, setAgentState, urlAgentAutoConnect]);

    useEffect(() => {
        if ((!autoConnect && !urlAgentAutoConnect) || autoConnectRef.current || enabled || connected) return;
        autoConnectRef.current = true;
        void toggleAgentConnection({ silent: true });
    }, [autoConnect, connected, enabled, urlAgentAutoConnect]);

    function clearAgentSession(patch: Parameters<typeof setAgentState>[0] = {}) {
        loadThreadsSequenceRef.current += 1;
        threadMessagesRef.current.clear();
        authoritativeHistoryTurnsRef.current.clear();
        liveTurnKeysRef.current.clear();
        threadOperationRef.current = 0;
        setAgentState({
            messages: [],
            tokenUsage: null,
            threads: [],
            activeThreadId: "",
            activeTurnId: "",
            workspacePath: "",
            loadingThreads: false,
            waiting: false,
            sending: false,
            fragmentBootstrap: false,
            pendingTool: null,
            pendingApprovals: [],
            conversation: { engine, revision: 0, conversationId: "", threadId: "", status: "idle", mcpStatuses: {} },
            bootstrapStatus: null,
            mcpStartupStatuses: {},
            ...patch,
        });
        useAgentSkillStore.getState().reset();
        pendingToolRef.current = null;
    }

    const beginThreadOperation = () => {
        const operation = ++threadOperationSequenceRef.current;
        threadOperationRef.current = operation;
        setAgentState({ loadingThreads: true });
        return operation;
    };

    const finishThreadOperation = (operation: number) => {
        if (threadOperationRef.current !== operation) return;
        threadOperationRef.current = 0;
        setAgentState({ loadingThreads: false });
    };

    const startNewThread = async () => {
        const current = useAgentStore.getState();
        if (!current.connected || current.sending || current.waiting || current.loadingThreads || ["preparing", "running"].includes(current.conversation.status)) return;
        const operation = beginThreadOperation();
        clearSkillSelection();
        setAgentState({ activeTab: "chat", activity: rt("creatingConversation") });
        try {
            const result = engine === "pi"
                ? await createPiThread(endpoint, token, clientIdRef.current) as AgentWorkspaceResponse
                : await fetchAgentJson<AgentWorkspaceResponse>(endpoint, token, "/agent/codex/threads/reset", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ clientId: clientIdRef.current, permissionMode }) });
            if (threadOperationRef.current !== operation) return;
            if (result.conversation) applyConversationState(result.conversation);
            focusNewConversationRef.current = result.conversation?.conversationId || "";
            setAgentState({ activeTab: "chat", activity: rt("newConversation") });
        } catch (error) {
            const state = agentErrorState(error);
            if (state) applyConversationState(state);
            addEventLog(rt("newConversationFailed"), error);
            message.error(error instanceof Error ? error.message : rt("newConversationFailed"));
            await loadThreads();
        } finally {
            finishThreadOperation(operation);
        }
    };

    const resumeThread = async (threadId: string) => {
        const current = useAgentStore.getState();
        if (!current.connected || !threadId || current.sending || current.waiting || current.loadingThreads || ["preparing", "running"].includes(current.conversation.status)) return;
        const operation = beginThreadOperation();
        try {
            const result = engine === "pi"
                ? await resumePiThread(endpoint, token, threadId, clientIdRef.current) as AgentThreadResponse
                : await fetchAgentJson<AgentThreadResponse>(endpoint, token, `/agent/codex/threads/${encodeURIComponent(threadId)}/resume`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ permissionMode, clientId: clientIdRef.current }) });
            if (result.conversation) applyConversationState(result.conversation);
            await loadThreads();
            if (useAgentStore.getState().activeThreadId === threadId) setAgentState({ activeTab: "chat", activity: rt("conversationResumed") });
        } catch (error) {
            const state = agentErrorState(error);
            if (state) applyConversationState(state);
            addEventLog(rt("resumeConversationFailed"), error);
            message.error(error instanceof Error ? error.message : rt("resumeConversationFailed"));
            await loadThreads();
        } finally {
            finishThreadOperation(operation);
        }
    };

    const deleteThreads = async (threadIds: string[]) => {
        if (!connected || !threadIds.length || sending || waiting || loadingThreads) return;
        const operation = beginThreadOperation();
        let deletedCount = 0;
        try {
            for (const threadId of new Set(threadIds)) {
                if (engine === "pi") await deletePiThread(endpoint, token, threadId);
                else await fetchAgentJson(endpoint, token, `/agent/codex/threads/${encodeURIComponent(threadId)}/delete`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ clientId: clientIdRef.current }) });
                threadMessagesRef.current.delete(threadId);
                deletedCount += 1;
            }
            await loadThreads();
            message.success(rt("recordsDeleted", { count: deletedCount }));
        } catch (error) {
            await loadThreads();
            addEventLog(rt("deleteConversationFailed"), error);
            message.error(error instanceof Error ? error.message : rt("deleteConversationFailed"));
        } finally {
            finishThreadOperation(operation);
        }
    };

    const confirmDeleteThreads = (threadIds: string[]) => {
        modal.confirm({
            title: rt("deleteConversations", { count: threadIds.length }),
            content: rt("deleteConversationsDescription"),
            okText: t("common.delete"),
            okType: "danger",
            cancelText: t("common.cancel"),
            onOk: () => deleteThreads(threadIds),
        });
    };

    const addMessage = (item: Omit<AgentChatItem, "id"> & { id?: string }) => {
        const text = normalizeText(item.text);
        if (!text && !item.attachments?.length) return;
        const current = useAgentStore.getState();
        const itemId = item.itemId || item.id || createId();
        const next = scopeChatItem({ ...item, id: item.id || itemId, itemId, text } as AgentChatItem, item.threadId ?? current.activeThreadId, item.turnId ?? current.activeTurnId, current.engine);
        setAgentState({ messages: upsertAgentMessage(current.messages, next) });
    };

    const addEventLog = (title: string, text: unknown, raw?: unknown) => {
        const value = normalizeText(text) || title;
        const last = useAgentStore.getState().eventLogs.at(-1);
        if (last?.title === title && last.text === value) return;
        pushEventLog({ id: `${Date.now()}-${Math.random()}`, time: dayjs().format("YYYY-MM-DD HH:mm:ss"), title, text: value, raw });
    };

    /** 队列状态直接写 store，避免与其它扩展字段互相覆盖。 */
    const setAgentStoreQueue = useCallback((queue: AgentQueuedMessage[]) => {
        useAgentStore.setState({ queue });
    }, []);

    const upsertActivityMessage = (item: AgentChatItem) => {
        setAgentState({ messages: upsertAgentMessage(useAgentStore.getState().messages, item) });
    };

    const appendActivityDelta = (event: AgentEventPayload) => {
        const item = event.item;
        if (!item?.id) return;
        const text = stringText(item.text) || stringText(item.delta);
        const isDelta = Boolean(stringText(item.delta));
        if (!text) return;
        if (item.type === "reasoning") {
            const scoped = scopeEventChatItem(event, activityDeltaFallback(item, text), "synthetic:reasoning");
            const current = useAgentStore.getState().messages.find((message) => message.id === scoped.id);
            const activityItems = { ...(current?.activityItems || {}) };
            const previous = activityItems[item.id] || "";
            activityItems[item.id] = isDelta ? `${previous === activityPlaceholder("reasoning") ? "" : previous}${text}` : text;
            upsertActivityMessage({ ...scoped, title: i18n.t("agent.events.reasoning"), text: reasoningActivityText(activityItems), activityItems, detail: activityDetail(current?.detail || scoped.detail, "reasoning", "inProgress") });
            return;
        }
        const scoped = scopeEventChatItem(event, activityDeltaFallback(item, text), item.id);
        const currentMessages = useAgentStore.getState().messages;
        const index = currentMessages.findIndex((message) => message.id === scoped.id);
        if (index < 0) {
            if (!text.trim()) return;
            upsertActivityMessage(scoped);
            return;
        }
        const current = currentMessages[index];
        if (item.type === "command_execution") {
            const detail = activityDetail(current.detail, "command", "inProgress");
            detail.output = isDelta ? `${stringText(detail.output)}${text}` : text;
            setAgentState({ messages: currentMessages.map((message, itemIndex) => itemIndex === index ? { ...message, detail } : message) });
            return;
        }
        const placeholder = activityPlaceholder(item.type);
        if (!text.trim() && current.text === placeholder) return;
        const nextText = isDelta ? `${current.text === placeholder ? "" : current.text}${text}` : mergeStreamText(current.text, text);
        setAgentState({ messages: currentMessages.map((message, itemIndex) => itemIndex === index ? { ...message, text: nextText, detail: { ...activityDetail(message.detail, activityKind(item.type), "inProgress") } } : message) });
    };

    const upsertEventActivity = (event: AgentEventPayload, item: Omit<AgentChatItem, "id">) => {
        const itemId = event.item?.id;
        if (!itemId) return;
        if (event.item?.type === "reasoning") {
            const scoped = scopeEventChatItem(event, { ...item, id: "synthetic:reasoning" }, "synthetic:reasoning");
            const current = useAgentStore.getState().messages.find((message) => message.id === scoped.id);
            const activityItems = { ...(current?.activityItems || {}) };
            const previous = activityItems[itemId] || "";
            const incoming = normalizeText(item.text);
            activityItems[itemId] = incoming === "已完成分析" && previous && previous !== activityPlaceholder("reasoning") ? previous : incoming;
            upsertActivityMessage({ ...scoped, title: i18n.t("agent.events.reasoning"), text: reasoningActivityText(activityItems, incoming), activityItems });
            return;
        }
        upsertActivityMessage(scopeEventChatItem(event, { ...item, id: itemId }, itemId));
    };

    const finishEmptyReasoningActivity = (event: AgentEventPayload) => {
        const itemId = event.item?.id;
        if (!itemId) return;
        const scopedId = scopeEventChatItem(event, { id: "synthetic:reasoning", role: "tool", text: "" }, "synthetic:reasoning").id;
        const currentMessages = useAgentStore.getState().messages;
        const index = currentMessages.findIndex((message) => message.id === scopedId);
        if (index < 0) return;
        const current = currentMessages[index];
        const activityItems = { ...(current.activityItems || {}) };
        delete activityItems[itemId];
        if (!Object.values(activityItems).some(isReasoningSummary)) {
            setAgentState({ messages: currentMessages.filter((_, itemIndex) => itemIndex !== index) });
            return;
        }
        setAgentState({ messages: currentMessages.map((message, itemIndex) => itemIndex === index ? { ...message, text: reasoningActivityText(activityItems), activityItems, detail: activityDetail(message.detail, "reasoning", "completed") } : message) });
    };

    const finishPlanActivity = (event: AgentEventPayload) => {
        const id = scopeEventChatItem(event, { id: "synthetic:plan", role: "tool", text: "" }, "synthetic:plan").id;
        const currentMessages = useAgentStore.getState().messages;
        const index = currentMessages.findIndex((message) => message.id === id);
        if (index < 0) return;
        const current = currentMessages[index];
        const detail = activityDetail(current.detail, "todo", turnPlanStatus(current.detail, event.status));
        setAgentState({ messages: currentMessages.map((message, itemIndex) => itemIndex === index ? { ...message, detail } : message) });
    };

    const showAgentError = (value: unknown, event?: AgentEventPayload, log = true) => {
        const error = agentErrorView(value);
        const item = event
            ? scopeEventChatItem(event, { id: "synthetic:error", role: "error", title: error.title, text: error.text }, "synthetic:error")
            : scopeChatItem({ id: createId(), role: "error", title: error.title, text: error.text }, useAgentStore.getState().activeThreadId, useAgentStore.getState().activeTurnId, useAgentStore.getState().engine);
        const state = useAgentStore.getState();
        const current = state.messages.find((message) => message.id === item.id);
        if (current && !normalizeText(value)) return;
        upsertActivityMessage(item);
        setAgentState({ activity: rt("processingFailed"), pendingApprovals: [] });
        if (log) addEventLog(rt("processingFailed"), error.text, value);
    };

    const handleAgentEvent = async (event: AgentEventPayload) => {
        if (event.type === "usage.updated") setAgentState({ tokenUsage: eventUsage(event) });
        const log = event.replayed ? null : formatAgentEventLog(event);
        const activity = formatAgentActivity(event);
        if (log) addEventLog(log.title, log.text);
        if (event.type === "turn.started" && (event.turnId || event.turn_id)) {
            const scope = eventScope(event);
            const current = useAgentStore.getState();
            if (!scope.threadId || !scope.turnId) return;
            liveTurnKeysRef.current.add(`${scope.threadId}\0${scope.turnId}`);
            setAgentState({ activeTurnId: scope.turnId, bootstrapStatus: null, mcpStartupStatuses: {}, messages: bindPendingTurnMessages(current.messages, scope.threadId, scope.turnId) });
        }
        if (event.type === "item.updated" && event.item?.type === "agent_message" && event.item.id) {
            const delta = stringText(event.item.delta);
            appendStreamText(event, delta || stringText(event.item.text), Boolean(delta));
            return;
        }
        if (event.type === "item.updated" && event.item) {
            appendActivityDelta(event);
            return;
        }
        if (event.type === "plan.updated" && event.turn_id) {
            const plan = formatAgentPlan(event);
            if (plan) upsertActivityMessage(scopeEventChatItem(event, { ...plan, id: "synthetic:plan" }, "synthetic:plan"));
            return;
        }
        if (event.type === "item.completed" && event.item?.type === "error") {
            showAgentError(event.item.message, event, !event.replayed);
            return;
        }
        if (event.type === "item.completed" && event.item?.type === "agent_message" && event.item.id) {
            const scoped = scopeEventChatItem(event, { id: event.item.id, role: "assistant", title: agentReplyTitle(useAgentStore.getState().engine), text: stringText(event.item.text) }, event.item.id);
            const currentMessages = useAgentStore.getState().messages;
            const index = currentMessages.findIndex((message) => message.id === scoped.id);
            if (index >= 0) {
                const text = stringText(event.item.text);
                setAgentState({ messages: currentMessages.map((message, itemIndex) => itemIndex === index ? { ...message, text: text || message.text, streamId: undefined } : message) });
                return;
            }
            addMessage(scoped);
            return;
        }
        if (event.type === "item.completed" && event.item?.type === "reasoning" && !activity) {
            finishEmptyReasoningActivity(event);
            return;
        }
        if (event.type === "item.completed" && !activity && event.item?.id && event.item.type === "plan") {
            const id = scopeEventChatItem(event, { id: event.item.id, role: "tool", text: "" }, event.item.id).id;
            setAgentState({ messages: useAgentStore.getState().messages.filter((item) => item.id !== id) });
            return;
        }
        if (!event.replayed && event.type === "item.completed" && event.item?.type === "image_generation" && event.item.id && event.sourceClientId === clientIdRef.current) {
            const context = canvasContextRef.current;
            const turnScope = { engine: useAgentStore.getState().engine, ...eventScope(event), workspaceId: workspaceHeaders()["x-infinite-canvas-workspace"] || "" };
            const projectId = context?.snapshot.projectId;
            const generated = await importGeneratedImages(endpoint, token, event.item);
            if (generated.length) {
                const state = useAgentStore.getState();
                const current = canvasContextRef.current;
                const sameTarget = context && current?.instanceId === context.instanceId && current.snapshot.projectId === projectId && state.engine === turnScope.engine && state.activeThreadId === turnScope.threadId && state.activeTurnId === turnScope.turnId && workspaceHeaders()["x-infinite-canvas-workspace"] === turnScope.workspaceId;
                if (sameTarget) {
                    const right = Math.max(0, ...current.snapshot.nodes.map((node) => node.position.x + node.width)) + 80;
                    const ops = generated.map<CanvasAgentOp>((image, index) => {
                        const size = fitNodeSize(image.upload.width, image.upload.height);
                        return {
                            type: "add_node",
                            id: `image-${createId()}`,
                            nodeType: "image",
                            title: image.name,
                            position: { x: right + index * 40, y: index * 40 },
                            ...size,
                            metadata: imageMetadata(image.upload),
                        };
                    });
                    const result = current.applyOps(ops, turnScope);
                    void postState(endpoint, token, clientIdRef.current, result);
                }
                addEventLog(rt("importGeneratedImages"), rt(sameTarget ? "addedToSourceCanvas" : "imageGenerated"));
            }
        }
        if (activity && event.item?.id) {
            upsertEventActivity(event, activity);
            return;
        }
        if (event.type === "turn.completed") {
            const scope = eventScope(event);
            if (!event.replayed && scope.threadId && scope.turnId) {
                const context = canvasContextRef.current;
                const turnScope = { engine: useAgentStore.getState().engine, ...scope, workspaceId: workspaceHeaders()["x-infinite-canvas-workspace"] || "" };
                if (context) {
                    const result = await context.finishTurn(turnScope);
                    const state = useAgentStore.getState();
                    if (result && canvasContextRef.current?.instanceId === context.instanceId && canvasContextRef.current?.snapshot.projectId === result.projectId && state.engine === turnScope.engine && state.activeThreadId === scope.threadId && (!state.activeTurnId || state.activeTurnId === scope.turnId) && workspaceHeaders()["x-infinite-canvas-workspace"] === turnScope.workspaceId) void postState(endpoint, token, clientIdRef.current, result);
                }
            }
            if (scope.turnId) {
                finishPlanActivity(event);
                liveTurnKeysRef.current.add(`${scope.threadId}\0${scope.turnId}`);
            }
            const current = useAgentStore.getState();
            setAgentState({
                activeTurnId: current.activeTurnId === scope.turnId ? "" : current.activeTurnId,
                messages: current.messages.map((message) => message.threadId === scope.threadId && message.turnId === scope.turnId && message.streamId ? { ...message, streamId: undefined } : message),
            });
            if (event.status === "failed") showAgentError(event.error?.message, event, !event.replayed);
        }
        const item = formatAgentEvent(event);
        if (item) addMessage(scopeEventChatItem(event, { ...item, id: event.item?.id || createId() }, event.item?.id || createId()));
    };

    const appendStreamText = (event: AgentEventPayload, text: string, isDelta = false) => {
        if (!text) return;
        const itemId = event.item?.id;
        if (!itemId) return;
        const scoped = scopeEventChatItem(event, { id: itemId, role: "assistant", title: agentReplyTitle(useAgentStore.getState().engine), text, streamId: itemId }, itemId);
        const currentMessages = useAgentStore.getState().messages;
        const index = currentMessages.findIndex((message) => message.id === scoped.id);
        if (index < 0) {
            pushMessage(scoped);
            return;
        }
        setAgentState({ messages: currentMessages.map((message, itemIndex) => itemIndex === index ? { ...message, text: isDelta ? `${message.text}${text}` : mergeStreamText(message.text, text) } : message) });
    };

    // Keep the background connection and queued work active while the panel is collapsed.
    if (!renderContent) return null;

    const newThreadUnavailable = !connected
        ? t("agent.history.newThreadDisconnected")
        : loadingThreads
            ? t("agent.history.newThreadLoading")
            : sending || waiting || conversationBusy
                ? t("agent.history.newThreadBusy")
                : "";
    return (
        <>
            <AgentPanelTabs
                value={activeTab}
                theme={theme}
                leading={
                    <Tooltip title={t("agent.panel.engineSwitch", { engine: engine === "pi" ? t("agent.panel.enginePi") : t("agent.panel.engineCodex") })} placement="bottom">
                        {/* 引擎选择会影响连接后走哪条链路，因此未连接时也允许切换，只避开运行中的状态。 */}
                        <Button size="small" type="text" className="!h-8 !w-8 !min-w-8 !px-0" aria-label={t("agent.panel.engineSwitch", { engine: engine === "pi" ? t("agent.panel.enginePi") : t("agent.panel.engineCodex") })} disabled={sending || waiting || conversationBusy} icon={<img src={`/icons/${engine}.svg`} alt="" aria-hidden="true" className={`size-4 shrink-0 ${engine === "codex" ? "dark:invert" : ""}`} />} onClick={() => setAgentState({ engine: engine === "pi" ? "codex" : "pi" })} />
                    </Tooltip>
                }
                items={[
                    { value: "chat", label: t("agent.panel.chat"), icon: <MessageSquare className="size-4" strokeWidth={1.6} /> },
                    { value: "history", label: t("agent.panel.history"), icon: <History className="size-4" strokeWidth={1.6} />, count: threads.length },
                    { value: "skills", label: t("agent.panel.skills"), icon: <LayoutGrid className="size-4" strokeWidth={1.6} />, count: skillCount },
                    { value: "log", label: t("agent.panel.logs"), icon: <FileText className="size-4" strokeWidth={1.6} />, count: eventLogs.length },
                    { value: "setup", label: t("agent.panel.setup"), icon: <Settings2 className="size-4" strokeWidth={1.6} /> },
                ]}
                onChange={(activeTab) => {
                    setAgentState({ activeTab });
                    if (activeTab === "history") void loadThreads();
                }}
                right={
                    <>
                        <Tooltip title={newThreadUnavailable || t("agent.history.newThreadHint")} trigger={["hover", "focus"]} placement="bottom">
                            <span className="inline-flex shrink-0 rounded-md focus-visible:outline focus-visible:outline-1 focus-visible:outline-offset-2" tabIndex={newThreadUnavailable ? 0 : undefined} aria-label={newThreadUnavailable ? `${t("agent.history.newThread")}: ${newThreadUnavailable}` : undefined} style={{ outlineColor: theme.node.muted }}>
                                <Button size="small" type="text" className="!h-8 !gap-1.5 !px-2 font-medium" aria-label={t("agent.history.newThread")} disabled={Boolean(newThreadUnavailable)} icon={<SquarePen className="size-4" strokeWidth={1.6} />} onClick={startNewThread}>
                                    <span className="hidden @min-[480px]:inline">{t("agent.history.newThread")}</span>
                                </Button>
                            </span>
                        </Tooltip>
                        <Tooltip title={t("agent.panel.collapse")}>
                            <Button type="text" shape="circle" className="!h-8 !w-8 !min-w-8" aria-label={t("agent.panel.collapseLabel")} style={{ color: theme.node.muted }} icon={<PanelRightClose className="size-4" strokeWidth={1.6} />} onClick={closePanel} />
                        </Tooltip>
                    </>
                }
            />

            {activeTab === "setup" ? (
                <AgentConnectView
                    theme={theme}
                    url={url}
                    token={token}
                    enabled={enabled}
                    connected={connected}
                    activity={activity}
                    connectError={connectError}
                    onUrlChange={(url) => setAgentState({ url, connectError: "" })}
                    onTokenChange={(token) => setAgentState({ token, connectError: "" })}
                    onToggleEnabled={toggleAgentConnection}
                />
            ) : activeTab === "skills" ? (
                <AgentSkillsView clientId={clientIdRef.current} />
            ) : activeTab === "history" ? (
                <AgentHistoryView
                    theme={theme}
                    threads={threads}
                    activeThreadId={activeThreadId}
                    workspacePath={workspacePath}
                    loading={loadingThreads}
                    busy={sending || waiting || conversationBusy}
                    connected={connected}
                    onRefresh={() => void loadThreads()}
                    onNewThread={() => void startNewThread()}
                    onResumeThread={(threadId) => void resumeThread(threadId)}
                    onDeleteThreads={confirmDeleteThreads}
                />
            ) : activeTab === "log" ? (
                <AgentLogView
                    logs={eventLogs}
                    theme={theme}
                    context={{ endpoint, connected, enabled, activity, waiting, sending, messages: messageCount, pendingTool: pendingTool?.name }}
                    onClear={clearEventLogs}
                    onCopied={(text) => message.success(text)}
                    onCopyBlocked={(text) => message.warning(text)}
                />
            ) : (
                <>
                    <AgentChatTimeline theme={theme} pendingTool={pendingTool} pendingApprovals={pendingApprovals} sending={sending} waiting={waiting} onRejectTool={rejectPendingTool} onApproveTool={approvePendingTool} onApprovalDecision={decideApproval} />
                    <AgentTaskProgress theme={theme} busy={sending || waiting} />
                    {tokenUsage || activeThreadId ? <AgentUsageBar
                        usage={tokenUsage}
                        theme={theme}
                        onCompactContext={activeThreadId ? () => void compactContext() : undefined}
                        compactingContext={compactingContext}
                        compactContextDisabled={compactingContext || !connected || sending || waiting || loadingThreads || queue.length > 0 || conversationBusy || !["ready", "warning"].includes(conversation.status)}
                    /> : null}
                    <AgentQueuedMessages theme={theme} jumpingId={queueActionId} disabled={!connected || !conversationSendable} onSendNow={(item) => void sendQueuedMessageNow(item)} onRemove={removeQueuedMessage} onResume={resumeQueue} />
                    <AgentChatComposer
                        ref={promptInputRef}
                        prompt={prompt}
                        attachments={attachments.map((attachment) => agentAttachmentToChatAttachment(attachment, endpoint, token))}
                        disabled={composerDisabled}
                        sending={sending || waiting}
                        queueable={!composerDisabled}
                        placeholder={!connected
                            ? connectError || t("agent.status.disconnected")
                            : conversation.status === "failed"
                            ? t(engine === "pi" ? "agent.panel.piInitFailed" : "agent.panel.initFailed")
                            : initStalled && (conversation.status === "idle" || conversation.status === "preparing")
                                ? t("agent.panel.initStalled")
                                : conversation.status === "idle" || conversation.status === "preparing"
                                    ? t("agent.panel.mcpInitializing")
                                    : engine === "pi"
                                        ? t(models.length ? "agent.panel.piPlaceholder" : "agent.panel.piNoModel")
                                        : t("agent.panel.placeholder")}
                        theme={theme}
                        onPromptChange={(prompt) => setAgentState({ prompt })}
                        onSubmit={sendPrompt}
                        onStop={queueActionId ? undefined : stopTurn}
                        onInterruptAndSend={queueActionId ? undefined : interruptAndSend}
                        onAddFiles={addAttachments}
                        onRemoveAttachment={removeAttachment}
                        fileUploadsEnabled={engine !== "pi"}
                        confirmTools={confirmTools}
                        onConfirmToolsChange={(confirmTools) => setAgentState({ confirmTools })}
                        permissionMode={engine === "pi" ? undefined : permissionMode}
                        onPermissionModeChange={engine === "pi" ? undefined : changePermissionMode}
                        models={models}
                        model={model}
                        defaultModel={defaultModel}
                        reasoningEffort={reasoningEffort}
                        onModelChange={(model) => {
                            const selected = models.find((item) => item.model === model);
                            if (!selected) return;
                            const effort = selected.defaultReasoningEffort || selected.supportedReasoningEfforts[0]?.reasoningEffort;
                            localStorage.setItem("canvas-agent-model", model);
                            if (effort) localStorage.setItem("canvas-agent-reasoning-effort", effort);
                            setAgentState({ model, ...(effort ? { reasoningEffort: effort } : {}) });
                        }}
                        onSetDefaultModel={(model) => {
                            localStorage.setItem(agentDefaultModelStorageKey(engine), model);
                            setAgentState({ defaultModel: model });
                            message.success(t("agent.composer.defaultModelUpdated"));
                        }}
                        onReasoningEffortChange={(reasoningEffort) => {
                            localStorage.setItem("canvas-agent-reasoning-effort", reasoningEffort);
                            setAgentState({ reasoningEffort });
                        }}
                        left={
                            attachments.length ? (
                                <span className="hidden text-[11px] @min-[660px]:inline" style={{ color: theme.node.muted }}>
                                    {formatBytes(attachmentPayloadBytes(attachments))} / 30MB
                                </span>
                            ) : null
                        }
                    />
                </>
            )}
        </>
    );

}

function acquireAgentClientId() {
    const scope = globalThis as AgentClientGlobal;
    scope.__infiniteCanvasAgentClientIdPromise ||= (async () => {
        const storedClientId = readAgentClientId();
        let clientId = storedClientId || randomId();
        if (!navigator.locks) {
            if (!storedClientId) saveAgentClientId(clientId);
            return clientId;
        }
        while (true) {
            const acquired = await new Promise<boolean>((resolve, reject) => {
                void navigator.locks.request(`infinite-canvas-agent:${clientId}`, { ifAvailable: true }, async (lock) => {
                    if (!lock) return resolve(false);
                    resolve(true);
                    await new Promise<void>(() => undefined);
                }).catch(reject);
            });
            if (acquired) {
                saveAgentClientId(clientId);
                return clientId;
            }
            clientId = randomId();
        }
    })().catch(() => {
        const clientId = randomId();
        saveAgentClientId(clientId);
        return clientId;
    });
    return scope.__infiniteCanvasAgentClientIdPromise;
}

function readAgentClientId() {
    try {
        return sessionStorage.getItem("canvas-agent-client-id") || "";
    } catch {
        return "";
    }
}

function saveAgentClientId(clientId: string) {
    try {
        sessionStorage.setItem("canvas-agent-client-id", clientId);
    } catch {
        // The in-memory identity still keeps request ownership consistent within the current page session.
    }
}

function eventScope(event: AgentEventPayload) {
    return {
        threadId: event.threadId || event.thread_id || "",
        turnId: event.turnId || event.turn_id || "",
    };
}

function scopeEventChatItem(event: AgentEventPayload, item: AgentChatItem, itemId: string) {
    const scope = eventScope(event);
    return scopeChatItem({ ...item, itemId }, scope.threadId, scope.turnId, useAgentStore.getState().engine);
}

function approvalActivity(pendingApprovals: AgentPendingApproval[], waiting: boolean, fallback: string) {
    if (pendingApprovals.length) return rt("awaitingApproval");
    return waiting ? rt("codexRunning") : fallback;
}

async function attachmentNodeOps(endpoint: string, token: string, clientId: string, value: unknown): Promise<CanvasAgentOp[]> {
    const nodes = Array.isArray(value) ? value : [];
    if (!nodes.length) throw new Error(rt("noImageAttachments"));
    return await Promise.all(
        nodes.map(async (value) => {
            const item = value as { id?: unknown; attachmentId?: unknown; title?: unknown; position?: unknown };
            const id = String(item.id || "");
            const attachmentId = String(item.attachmentId || "");
            if (!id || !attachmentId) throw new Error(rt("invalidAttachmentNode"));
            const res = await fetchAgentAttachment(endpoint, token, clientId, attachmentId);
            if (!res.ok) {
                const body = (await res.json().catch(() => null)) as { error?: string } | null;
                throw new Error(body?.error || rt("attachmentReadFailed"));
            }
            const image = await uploadImage(await res.blob());
            const size = fitNodeSize(image.width, image.height);
            const position = item.position && typeof item.position === "object" ? (item.position as { x?: unknown; y?: unknown }) : {};
            return {
                type: "add_node" as const,
                id,
                nodeType: "image" as const,
                title: String(item.title || rt("referenceImage")),
                position: { x: Number(position.x) || 0, y: Number(position.y) || 0 },
                width: size.width,
                height: size.height,
                metadata: imageMetadata(image),
            };
        }),
    );
}

/** 把模型产物读取为图片或文本节点，保持顺序与位置。 */
async function artifactNodeOps(endpoint: string, token: string, value: unknown) {
    const files = Array.isArray(value) ? value : [];
    if (!files.length) throw new Error(rt("noArtifactFiles"));
    const ops: Array<Extract<CanvasAgentOp, { type: "add_node" }> & { id: string }> = [];
    let offset = 0;
    for (const entry of files) {
        const item = entry as { fileId?: unknown; name?: unknown; title?: unknown; kind?: unknown; x?: unknown; y?: unknown; gap?: unknown; direction?: unknown };
        const fileId = String(item.fileId || "");
        if (!fileId) throw new Error(rt("invalidAttachmentNode"));
        const res = await fetchAgentFile(endpoint, token, fileId);
        if (!res.ok) throw new Error(rt("artifactReadFailed"));
        const blob = await res.blob();
        const x = Number(item.x) || 0;
        const y = Number(item.y) || 0;
        const gap = Number(item.gap ?? 40);
        const column = item.direction === "column";
        const title = String(item.title || item.name || rt("artifactFile"));
        const id = `${item.kind === "text" ? "text" : "image"}-${createId()}`;
        if (item.kind === "text") {
            const content = await blob.text();
            ops.push({ type: "add_node", id, nodeType: "text", title, position: { x: column ? x : x + offset, y: column ? y + offset : y }, width: 340, height: 240, metadata: { content, status: "success", fontSize: 14 } });
            offset += (column ? 240 : 340) + gap;
            continue;
        }
        const image = await uploadImage(blob);
        const size = fitNodeSize(image.width, image.height);
        ops.push({ type: "add_node", id, nodeType: "image", title, position: { x: column ? x : x + offset, y: column ? y + offset : y }, width: size.width, height: size.height, metadata: imageMetadata(image) });
        offset += (column ? size.height : size.width) + gap;
    }
    return ops;
}

function createId() {
    return randomId();
}

async function createMessageAttachmentMetadata(item: AgentImageAttachment) {
    const url = Math.max(item.width, item.height) > MESSAGE_PREVIEW_LONG_EDGE || item.dataUrl.length > MESSAGE_PREVIEW_MAX_LENGTH
        ? await upscaleDataUrl(item.dataUrl, { targetLongEdge: MESSAGE_PREVIEW_LONG_EDGE, algorithm: "high" })
        : item.dataUrl;
    return { id: item.id, name: item.name, type: item.type, size: item.size, width: item.width, height: item.height, url };
}

function clamp(value: number, min: number, max: number) {
    return Math.min(max, Math.max(min, value));
}

async function importGeneratedImages(endpoint: string, token: string, item: AgentEventItem) {
    const sources = Array.from(generatedImageSources(item));
    return await Promise.all(
        sources.map(async (source, index) => {
            const response = source.startsWith("data:image/")
                ? await fetch(source)
                : await fetch(`${endpoint}/agent/local-image?token=${encodeURIComponent(token)}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ path: source }) });
            if (!response.ok) throw new Error(rt("generatedImageReadFailed"));
            const blob = await response.blob();
            const upload = await uploadImage(blob);
            const dataUrl = await readDataUrl(blob);
            const name = source.startsWith("/") ? source.split("/").at(-1) || rt("generatedImageName", { index: index + 1 }) : rt("generatedImageName", { index: index + 1 });
            return { upload, name, attachment: { id: createId(), name, type: blob.type || upload.mimeType, size: blob.size, width: upload.width, height: upload.height, url: upload.url, dataUrl } };
        }),
    );
}

function generatedImageSources(value: unknown, result = new Set<string>()) {
    if (typeof value === "string") {
        if (value.startsWith("data:image/") || (/^\/.+\.(?:avif|gif|jpe?g|png|webp)$/i.test(value) && !value.includes("\n"))) result.add(value);
        return result;
    }
    if (Array.isArray(value)) value.forEach((item) => generatedImageSources(item, result));
    else if (value && typeof value === "object") Object.values(value).forEach((item) => generatedImageSources(item, result));
    return result;
}

function readDataUrl(file: Blob) {
    return new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result || ""));
        reader.onerror = () => reject(reader.error || new Error(rt("imageReadFailed")));
        reader.readAsDataURL(file);
    });
}

function delay(ms: number) {
    return new Promise<void>((resolve) => setTimeout(resolve, ms));
}

/** 轮询等待条件成立，用于中断后等待后端 turn 真正结束。 */
async function waitUntil(condition: () => boolean, timeoutMs: number) {
    const deadline = Date.now() + timeoutMs;
    while (!condition() && Date.now() < deadline) await delay(120);
}
