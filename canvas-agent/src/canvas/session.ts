import crypto from "node:crypto";
import type { ServerResponse } from "node:http";

import { fileCenterFor } from "../agent/file-center.js";
import type { AgentAttachment } from "../agent/types.js";
import { logger } from "../utils/logger.js";
import { buildCanvasToolRequest, fitAttachmentNodeSize } from "./operations.js";
import { siteToolNames, type CanvasOp, type ToolName } from "./schemas.js";
import { ToolReceiptStore } from "./tool-receipts.js";
import { compactCanvasState, compactNode, isToolName, nextCanvasX, parseToolInput } from "./tools.js";
import type { CanvasSnapshot } from "./types.js";

type PendingRequest = { clientId: string; connectionId: string; name: ToolName; resolve: (value: unknown) => void; reject: (error: Error) => void };
export class CanvasToolOutcomeUnknownError extends Error {
    constructor(readonly requestId: string) {
        super(`画布操作结果未确认（请求 ${requestId}）。请先用 canvas_get_tool_result 查询或检查原目标，不要直接重复执行。`);
    }
}
type TurnAttachment = { clientId: string; id: string; name: string; type: string; size: number; width: number; height: number; dataUrl: string };
type ReplayEvent = { type: string; payload: Record<string, unknown> };
export type CodexState = { busy: boolean; threadId: string; turnId: string };
export type McpStartupState = "starting" | "ready" | "failed" | "cancelled";
export type ConversationState = {
    engine: "codex" | "pi";
    revision: number;
    conversationId: string;
    threadId: string;
    status: "idle" | "preparing" | "ready" | "warning" | "running" | "failed";
    mcpStatuses: Record<string, { status: McpStartupState; error?: string | null; failureReason?: string | null }>;
    sourceClientId?: string;
    error?: string;
};
type McpInventoryItem = { name: string; authStatus?: string };
export const AGENT_PROTOCOL_VERSION = 11;

const SITE_TOOLS = new Set<ToolName>(siteToolNames);

function isOpenCanvasState(state: CanvasSnapshot | null): state is CanvasSnapshot {
    return Boolean(state && state.hasCanvas !== false);
}

/** 管理网页画布连接、状态、附件和工具请求。 */
export class CanvasSession {
    private clients = new Map<string, ServerResponse>();
    private connectionIds = new Map<string, string>();
    private stateRevisions = new Map<string, number>();
    private clientFocusOrder = new Map<string, number>();
    private pending = new Map<string, PendingRequest>();
    private toolReceipts: ToolReceiptStore;
    private pendingApprovals = new Map<string, Record<string, unknown>>();
    private canvasStates = new Map<string, CanvasSnapshot>();
    private turnAttachments = new Map<string, TurnAttachment>();
    private codexReplayEvents = new Map<string, ReplayEvent>();
    private codexReplayActiveItems = new Set<string>();
    private codexMutationBusy = false;
    private activeClientId = "";
    private boundClientId = "";
    private focusSequence = 0;
    private codexState: CodexState = { busy: false, threadId: "", turnId: "" };
    private conversationState: ConversationState;
    private conversationInventoryComplete = false;
    private preparedConversationThreadId = "";

    constructor(activeThreadId = "", engine: "codex" | "pi" = "codex", readonly workspacePath = "") {
        this.toolReceipts = new ToolReceiptStore(workspacePath);
        this.conversationState = {
            engine,
            revision: 1,
            conversationId: activeThreadId || crypto.randomUUID(),
            threadId: activeThreadId,
            status: activeThreadId ? "ready" : "idle",
            mcpStatuses: {},
        };
    }

    /** 获取当前目标网页的画布状态。 */
    private get canvasState() {
        const raw = this.canvasStateForClient(this.targetClientId);
        return isOpenCanvasState(raw) ? raw : null;
    }

    /** 获取当前 turn 绑定或最近激活的网页客户端。 */
    private get targetClientId() {
        return this.boundClientId || this.activeClientId;
    }

    /** 返回 Canvas Agent 当前连接状态。 */
    health() {
        return { ok: true, protocolVersion: AGENT_PROTOCOL_VERSION, hasCanvas: Boolean(this.canvasState), clients: this.clients.size, codexBusy: this.codexState.busy, conversation: this.conversationStateSnapshot };
    }

    /** 是否没有任何活跃连接、待处理工具或运行中任务，可供空闲回收。 */
    isIdleForEviction() {
        return this.clients.size === 0 && !this.codexState.busy && !this.codexMutationBusy && this.pending.size === 0;
    }

    /** 返回 Codex 是否正在执行任务。 */
    get codexBusy() {
        return this.codexState.busy;
    }

    get codexThreadId() {
        return this.codexState.threadId;
    }

    /** Return a copy that callers can restore after a temporary Codex operation. */
    get codexStateSnapshot(): CodexState {
        return { ...this.codexState };
    }

    /** 返回站点级对话的权威快照。 */
    get conversationStateSnapshot(): ConversationState {
        return { ...this.conversationState, mcpStatuses: { ...this.conversationState.mcpStatuses } };
    }

    /** 原子开始一次新建或恢复对话流程。 */
    beginConversation(options: { threadId?: string; conversationId?: string; sourceClientId?: string; engine?: "codex" | "pi" } = {}) {
        this.conversationInventoryComplete = false;
        this.preparedConversationThreadId = "";
        const conversationId = options.conversationId || options.threadId || crypto.randomUUID();
        return this.updateConversation({
            engine: options.engine || "codex",
            conversationId,
            threadId: options.threadId || "",
            status: "preparing",
            mcpStatuses: {},
            sourceClientId: options.sourceClientId,
            error: undefined,
        });
    }

    /** 记录预热阶段单个 MCP 服务的启动状态。 */
    updateConversationMcp(name: string, status: McpStartupState, error?: string | null, failureReason?: string | null) {
        if (!name || this.conversationState.status !== "preparing") return this.conversationStateSnapshot;
        const snapshot = this.updateConversation({
            mcpStatuses: { ...this.conversationState.mcpStatuses, [name]: { status, error, failureReason } },
        });
        return this.conversationInventoryComplete && this.preparedConversationThreadId
            ? this.completeConversationPreparation(this.preparedConversationThreadId)
            : snapshot;
    }

    /** 用 app-server 的完整 MCP 清单补齐未发送逐项通知的服务。 */
    completeConversationMcpInventory(services: McpInventoryItem[]) {
        if (this.conversationState.status !== "preparing") return this.conversationStateSnapshot;
        const mcpStatuses = { ...this.conversationState.mcpStatuses };
        services.filter((item) => item.name).forEach((item) => {
            const current = mcpStatuses[item.name];
            if (current?.status === "failed" || current?.status === "cancelled") return;
            mcpStatuses[item.name] = item.authStatus === "notLoggedIn"
                ? { status: "failed", error: "MCP 服务未登录", failureReason: "reauthenticationRequired" }
                : { status: "ready" };
        });
        this.conversationInventoryComplete = true;
        return this.updateConversation({ mcpStatuses });
    }

    /** MCP 清单读取结束后提交线程和最终可发送状态。 */
    completeConversationPreparation(threadId: string) {
        this.preparedConversationThreadId = threadId;
        const statuses = this.conversationState.mcpStatuses;
        const hasPending = !this.conversationInventoryComplete || Object.values(statuses).some((item) => item.status === "starting");
        const requiredFailure = statuses["infinite-canvas"]?.status !== "ready";
        const hasFailure = Object.values(statuses).some((item) => item.status === "failed" || item.status === "cancelled");
        const requiredFailureDetail = statuses["infinite-canvas"]?.error;
        return this.updateConversation({
            threadId,
            status: hasPending ? "preparing" : requiredFailure ? "failed" : hasFailure ? "warning" : "ready",
            error: requiredFailure ? `Infinite Canvas MCP 初始化失败${requiredFailureDetail ? `：${requiredFailureDetail}` : ""}` : undefined,
        });
    }

    /** Pi 引擎不依赖 MCP，直接进入可发送状态。 */
    completePiConversation(threadId: string) {
        this.conversationInventoryComplete = true;
        this.preparedConversationThreadId = threadId;
        const conversationId = threadId || crypto.randomUUID();
        return this.updateConversation({ engine: "pi", conversationId, threadId, status: threadId ? "ready" : "idle", mcpStatuses: {}, error: undefined });
    }

    /** 将创建线程或读取 MCP 清单的失败保存为不可发送状态。 */
    failConversationPreparation(error: string) {
        this.conversationInventoryComplete = false;
        this.preparedConversationThreadId = "";
        return this.updateConversation({ status: "failed", error });
    }

    /** 切换到无需重新预热的既有状态，例如删除当前对话后的空状态。 */
    activateConversation(threadId: string, sourceClientId?: string) {
        this.conversationInventoryComplete = false;
        this.preparedConversationThreadId = "";
        const conversationId = threadId || crypto.randomUUID();
        return this.updateConversation({
            conversationId,
            threadId,
            status: threadId ? "ready" : "idle",
            mcpStatuses: {},
            sourceClientId,
            error: undefined,
        });
    }

    markConversationRunning(threadId: string) {
        if (!threadId || threadId !== this.conversationState.threadId || !["ready", "warning"].includes(this.conversationState.status)) return this.conversationStateSnapshot;
        return this.updateConversation({ status: "running" });
    }

    finishConversationRun(threadId: string) {
        if (!threadId || threadId !== this.conversationState.threadId) return this.conversationStateSnapshot;
        const hasFailure = Object.values(this.conversationState.mcpStatuses).some((item) => item.status === "failed" || item.status === "cancelled");
        return this.updateConversation({ status: hasFailure ? "warning" : "ready" });
    }

    /** 判断网页客户端是否仍连接到当前 Agent。 */
    hasClient(clientId: string) {
        return this.clients.has(clientId);
    }

    hasConnection(clientId: string, connectionId: string) {
        return Boolean(connectionId && this.clients.has(clientId) && this.connectionIds.get(clientId) === connectionId);
    }

    isClientReady(clientId: string, connectionId: string) {
        return this.hasConnection(clientId, connectionId) && this.canvasStates.has(clientId);
    }

    isTurnAdmissionCurrent(clientId: string, connectionId: string, conversationId: string, revision: number) {
        const current = this.conversationState;
        return this.isClientReady(clientId, connectionId) && current.conversationId === conversationId && current.revision === revision;
    }

    stateStatus(clientId: string, connectionId: string) {
        if (!this.hasConnection(clientId, connectionId)) return null;
        return { connectionId, stateRevision: this.stateRevisions.get(clientId) || 0, ready: this.canvasStates.has(clientId) };
    }

    /** 读取指定网页上报的画布，避免提炼时受最近焦点或其他标签页影响。 */
    canvasStateForClient(clientId: string) {
        return this.clients.has(clientId) ? this.canvasStates.get(clientId) || null : null;
    }

    /** 原子取得 Codex 写操作权限，避免多个网页并发切换或修改会话。 */
    beginCodexMutation() {
        if (this.codexState.busy || this.codexMutationBusy) return false;
        this.codexMutationBusy = true;
        return true;
    }

    /** 释放 Codex 写操作权限。 */
    endCodexMutation() {
        this.codexMutationBusy = false;
    }

    /** 返回当前 Codex turn 的线程、turn 和发起网页。 */
    get codexEventScope() {
        return {
            threadId: this.codexState.threadId,
            turnId: this.codexState.busy ? this.codexState.turnId : "",
            sourceClientId: this.codexState.busy ? this.boundClientId : "",
        };
    }

    /** 返回刷新后仍需展示的 Codex 权限请求。 */
    get codexPendingApprovals() {
        return [...this.pendingApprovals.values()];
    }

    /** 跟踪需要跨页面重连恢复的 Codex 权限请求。 */
    trackCodexEvent(type: string, payload: Record<string, unknown>) {
        const requestId = String(payload.requestId || "");
        if (type === "codex_approval" && requestId) this.pendingApprovals.set(requestId, payload);
        if (type === "codex_approval_resolved" && requestId) this.pendingApprovals.delete(requestId);
        if (type === "agent_error") this.pendingApprovals.clear();
    }

    /** 更新并广播 Codex 运行状态；静默后台活动可保留上一 turn 的断线重放。 */
    setCodexState(patch: Partial<CodexState>, options: { preserveReplay?: boolean } = {}) {
        const next = { ...this.codexState, ...patch };
        const threadChanged = next.threadId !== this.codexState.threadId;
        const turnChanged = Boolean(this.codexState.turnId && next.turnId && next.turnId !== this.codexState.turnId);
        const nextTurnStarted = !this.codexState.busy && next.busy;
        if (!options.preserveReplay && (threadChanged || turnChanged || nextTurnStarted)) {
            this.codexReplayEvents.clear();
            this.codexReplayActiveItems.clear();
        }
        if (!next.busy) {
            if (this.boundClientId && !this.clients.has(this.boundClientId)) this.boundClientId = "";
        }
        if (next.busy === this.codexState.busy && next.threadId === this.codexState.threadId && next.turnId === this.codexState.turnId) return;
        this.codexState = next;
        logger.debug("Codex state changed", this.codexState);
        this.emitAll("codex_state", this.codexState);
    }

    /** 权威历史已覆盖指定 turn 后，清理其断线重放事件。 */
    acknowledgeCodexHistory(threadId: string, turnIds: string[]) {
        const acknowledged = new Set(turnIds.filter(Boolean));
        if (!threadId || !acknowledged.size) return;
        this.codexReplayEvents.forEach((event, key) => {
            const eventThreadId = String(event.payload.threadId || event.payload.thread_id || "");
            const eventTurnId = String(event.payload.turnId || event.payload.turn_id || "");
            if (eventThreadId === threadId && acknowledged.has(eventTurnId)) {
                this.codexReplayEvents.delete(key);
                this.codexReplayActiveItems.delete(key);
            }
        });
    }

    /** 建立网页与 Canvas Agent 之间的 SSE 连接。 */
    openEvents(url: URL, res: ServerResponse, activeThreadId = "") {
        const clientId = url.searchParams.get("clientId") || crypto.randomUUID();
        const statusOnly = url.searchParams.get("role") === "status";
        const connectionId = statusOnly ? "" : crypto.randomUUID();
        logger.info("SSE client connected", { clientId, statusOnly });
        res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive" });
        if (!statusOnly) {
            const previous = this.clients.get(clientId);
            if (previous) this.canvasStates.delete(clientId);
            this.clients.set(clientId, res);
            this.connectionIds.set(clientId, connectionId);
            this.stateRevisions.delete(clientId);
            if (previous) previous.end();
            if (!this.clientFocusOrder.has(clientId)) this.clientFocusOrder.set(clientId, 0);
            if (!this.activeClientId) {
                this.activeClientId = clientId;
                this.clientFocusOrder.set(clientId, ++this.focusSequence);
            }
        }
        sendEvent(res, "hello", { ok: true, protocolVersion: AGENT_PROTOCOL_VERSION, clientId, connectionId, pendingToolRequests: [...this.toolReceipts.values()].filter((item) => item.clientId === clientId && (item.status === "pending" || item.status === "unknown")).map(({ requestId, connectionId, name }) => ({ requestId, connectionId, name })), workspace: { activeThreadId }, conversation: this.conversationStateSnapshot, codex: this.codexState, pendingApprovals: this.codexPendingApprovals });
        if (!statusOnly && activeThreadId && this.codexState.threadId === activeThreadId) this.codexReplayEvents.forEach((event) => sendEvent(res, event.type, event.payload));
        const timer = setInterval(() => sendEvent(res, "ping", { time: Date.now() }), 15000);
        res.on("close", () => {
            clearInterval(timer);
            logger.info("SSE client disconnected", { clientId, statusOnly });
            if (statusOnly || this.clients.get(clientId) !== res) return;
            this.clients.delete(clientId);
            this.connectionIds.delete(clientId);
            this.stateRevisions.delete(clientId);
            this.clientFocusOrder.delete(clientId);
            this.canvasStates.delete(clientId);
            if (this.activeClientId === clientId) this.activeClientId = [...this.clients.keys()].sort((a, b) => (this.clientFocusOrder.get(b) || 0) - (this.clientFocusOrder.get(a) || 0))[0] || "";
        });
    }

    private updateConversation(patch: Partial<Omit<ConversationState, "revision">>) {
        this.conversationState = { ...this.conversationState, ...patch, revision: this.conversationState.revision + 1 };
        const snapshot = this.conversationStateSnapshot;
        this.emitAll("conversation_changed", snapshot);
        return snapshot;
    }

    /** 保存指定网页上报的最新画布快照。 */
    updateState(body: unknown, clientId?: string, connectionId?: string, stateRevision?: number) {
        const targetClientId = clientId || this.activeClientId;
        if (!targetClientId || !this.clients.has(targetClientId) || connectionId !== undefined && !this.hasConnection(targetClientId, connectionId)) return false;
        if (connectionId !== undefined) {
            if (!Number.isSafeInteger(stateRevision) || stateRevision! <= (this.stateRevisions.get(targetClientId) || 0)) return false;
            this.stateRevisions.set(targetClientId, stateRevision!);
        }
        const state = { ...((body && typeof body === "object" && !Array.isArray(body) ? body : {}) as Record<string, unknown>), clientId: targetClientId } as CanvasSnapshot;
        this.canvasStates.set(targetClientId, state);
        logger.debug("Canvas state updated", { clientId: targetClientId, nodes: state.nodes?.length || 0, connections: state.connections?.length || 0 });
        return true;
    }

    /** 将指定网页设为最近激活的工具目标。 */
    activateClient(clientId: string, connectionId?: string) {
        if (connectionId !== undefined && !this.hasConnection(clientId, connectionId)) return false;
        if (!this.clients.has(clientId)) throw new Error("当前网页未连接");
        this.activeClientId = clientId;
        this.clientFocusOrder.set(clientId, ++this.focusSequence);
        logger.debug("Canvas client activated", { clientId });
        return true;
    }

    /** 将当前 Agent turn 固定绑定到指定网页。 */
    bindClient(clientId: string) {
        if (!this.clients.has(clientId)) throw new Error("当前网页未连接");
        this.boundClientId = clientId;
        logger.debug("Canvas client bound to turn", { clientId });
    }

    /** 解除当前 Agent turn 的网页绑定。 */
    releaseClient(clientId: string) {
        if (this.boundClientId === clientId) this.boundClientId = "";
        logger.debug("Canvas client released from turn", { clientId });
    }

    /** 保存当前 turn 可用的图片附件并返回安全引用。 */
    setTurnAttachments(clientId: string, attachments: AgentAttachment[]) {
        this.turnAttachments.clear();
        return attachments.flatMap((item, index) => {
            if (!item.dataUrl?.startsWith("data:image/")) return [];
            const id = item.id?.trim() || `attachment-${crypto.randomUUID()}`;
            const attachment: TurnAttachment = {
                clientId,
                id,
                name: item.name?.trim() || `图片 ${index + 1}`,
                type: item.type?.startsWith("image/") ? item.type : item.dataUrl.match(/^data:([^;]+)/)?.[1] || "image/png",
                size: positiveNumber(item.size, 0),
                width: positiveNumber(item.width, 1024),
                height: positiveNumber(item.height, 1024),
                dataUrl: item.dataUrl,
            };
            this.turnAttachments.set(id, attachment);
            return [{ id, name: attachment.name, type: attachment.type, size: attachment.size, width: attachment.width, height: attachment.height }];
        });
    }

    /** 清理指定网页或全部 turn 附件。 */
    clearTurnAttachments(clientId?: string) {
        this.turnAttachments.forEach((item, id) => {
            if (!clientId || item.clientId === clientId) this.turnAttachments.delete(id);
        });
    }

    /** 获取属于指定网页 turn 的图片附件。 */
    getTurnAttachment(clientId: string, attachmentId: string) {
        if (attachmentId.startsWith("canvas:")) throw new Error(`该图片已是画布现有节点（nodeId=${attachmentId.slice(7)}），请直接复用该 nodeId，无需调用 canvas_create_attachment_nodes`);
        const attachment = this.turnAttachments.get(attachmentId);
        if (!attachment) throw new Error(`找不到本轮图片附件：${attachmentId}。图片附件 ID 仅在上传当轮有效；如图片已在画布上，请调用 canvas_get_state 使用现有节点 ID。`);
        if (attachment.clientId !== clientId) throw new Error("图片附件不属于当前 turn 的发起标签页");
        return attachment;
    }

    /** 接收网页返回的工具调用结果。 */
    resolveResult(clientId: string, body: { requestId?: string; connectionId: string; error?: string; result?: unknown; outcome?: "unknown" }) {
        const receipt = body.requestId ? this.toolReceipts.get(body.requestId) : null;
        if (!receipt || receipt.clientId !== clientId || receipt.connectionId !== body.connectionId) return false;
        if (receipt.status !== "pending" && receipt.status !== "unknown") return receipt.status === (body.error ? "failed" : "completed") && JSON.stringify(receipt.error ?? receipt.result) === JSON.stringify(body.error ?? body.result);
        const item = body.requestId ? this.pending.get(body.requestId) : null;
        if (body.outcome === "unknown") {
            this.toolReceipts.set({ ...receipt, status: "unknown" });
            if (item) {
                this.pending.delete(body.requestId!);
                item.reject(new CanvasToolOutcomeUnknownError(body.requestId!));
            }
            return true;
        }
        this.toolReceipts.set({ ...receipt, status: body.error ? "failed" : "completed", error: body.error, result: body.result });
        if (item) this.pending.delete(body.requestId!);
        logger.debug("Canvas tool result received", { clientId, requestId: body.requestId, error: body.error, result: body.result });
        if (item) body.error ? item.reject(new Error(body.error)) : item.resolve(body.result);
        return true;
    }

    toolResult(clientId: string, connectionId: string, requestId: string) {
        const receipt = this.toolReceipts.get(requestId);
        if (!receipt || receipt.clientId !== clientId || receipt.connectionId !== connectionId) return { status: "not_found" as const, requestId };
        const { status, result, error } = receipt;
        return { status, requestId, ...(status === "completed" ? { result } : {}), ...(status === "failed" ? { error } : {}) };
    }

    private markToolOutcomeUnknown(requestId: string) {
        const receipt = this.toolReceipts.get(requestId);
        if (receipt?.status !== "pending") return;
        try {
            this.toolReceipts.set({ ...receipt, status: "unknown" });
        } catch (error) {
            // The durable pending intent also restores as unknown after restart.
            receipt.status = "unknown";
            logger.warn("Failed to persist unknown canvas tool outcome", { requestId, error: String(error) });
        }
    }

    /** 向全部已连接网页广播事件。 */
    emitAll(type: string, payload: unknown) {
        this.clients.forEach((client) => sendEvent(client, type, payload));
    }

    /** 向全部网页广播带线程归属的事件。 */
    emitThread(type: string, threadId: string, payload: Record<string, unknown> = {}) {
        const data: Record<string, unknown> = { ...payload, threadId };
        const replayKey = codexReplayKey(type, data);
        const eventTurnId = String(data.turnId || data.turn_id || "");
        const currentScope = threadId === this.codexState.threadId && (!this.codexState.turnId || !eventTurnId || eventTurnId === this.codexState.turnId);
        if (this.codexState.busy && currentScope && replayKey) {
            const item = recordValue(data.item);
            const eventType = String(data.type || "");
            if (type === "agent_event" && item.id && (eventType === "item.started" || eventType === "item.updated")) this.codexReplayActiveItems.add(replayKey);
            if (type === "agent_event" && item.id && eventType === "item.completed") this.codexReplayActiveItems.delete(replayKey);
            if (type === "agent_event" && (eventType === "turn.completed" || eventType === "error")) this.clearReplayActiveTurn(threadId, eventTurnId);
            const replayData = this.replaySnapshot(replayKey, data);
            this.codexReplayEvents.set(replayKey, { type, payload: { ...replayData, replayed: true } });
            while (this.codexReplayEvents.size > 240) {
                const evictable = [...this.codexReplayEvents.keys()].find((key) => !this.codexReplayActiveItems.has(key));
                if (!evictable) break;
                this.codexReplayEvents.delete(evictable);
            }
        }
        this.emitAll(type, data);
    }

    /** 为断线重连保存完整的最新文本快照，实时连接仍只接收增量。 */
    private replaySnapshot(replayKey: string, data: Record<string, unknown>) {
        if (data.type !== "item.updated" && data.type !== "item.completed") return data;
        const item = recordValue(data.item);
        if (!item.id) return data;
        const previous = recordValue(recordValue(this.codexReplayEvents.get(replayKey)?.payload).item);
        const delta = String(item.delta || "");
        if (!delta) return data;
        const previousText = String(previous.text || "");
        const { delta: _delta, ...snapshotItem } = item;
        return { ...data, item: { ...previous, ...snapshotItem, text: `${previousText}${delta}` } };
    }

    private clearReplayActiveTurn(threadId: string, turnId: string) {
        const prefix = `item:${turnId}:`;
        this.codexReplayActiveItems.forEach((key) => {
            if (key.startsWith(prefix)) this.codexReplayActiveItems.delete(key);
        });
        if (!turnId) return;
        this.codexReplayActiveItems.forEach((key) => {
            const event = this.codexReplayEvents.get(key);
            const eventThreadId = String(event?.payload.threadId || event?.payload.thread_id || "");
            const eventTurnId = String(event?.payload.turnId || event?.payload.turn_id || "");
            if (eventThreadId === threadId && eventTurnId === turnId) this.codexReplayActiveItems.delete(key);
        });
    }

    /** 校验工具参数并将调用分派到当前目标网页。 */
    async callTool(name: unknown, rawInput: unknown) {
        if (!isToolName(name)) throw new Error(`未知工具：${String(name)}`);
        logger.info("MCP tool called", { name, input: rawInput, targetClientId: this.targetClientId });
        const input = parseToolInput(name, rawInput) as Record<string, unknown>;
        if (name === "canvas_get_tool_result") {
            const requestId = String(input.requestId);
            const receipt = this.toolReceipts.get(requestId);
            return receipt
                ? this.toolResult(receipt.clientId, receipt.connectionId, requestId)
                : { status: "not_found", requestId };
        }
        if (SITE_TOOLS.has(name)) {
            if (!this.clients.size) throw new Error("当前没有已连接网页");
            return await this.requestCanvasTool(name, input);
        }
        if (!this.clients.size) throw new Error(`当前没有已连接的网页标签页，无法执行 ${name}。请确认浏览器已打开 Infinite Canvas 且助手已连接。`);
        const state = this.canvasState;
        if (!state) throw new Error(`当前没有已连接画布（当前网页未打开画布编辑器），无法执行 ${name}。请先用 canvas_list_projects 查找目标画布，再调用 site_navigate 打开 /canvas/:id。`);
        if (name === "canvas_get_state" || name === "canvas_export_snapshot") return compactCanvasState(state);
        if (name === "canvas_get_selection") {
            const ids = new Set(state.selectedNodeIds || []);
            return { nodes: (state.nodes || []).filter((node) => ids.has(node.id)).map(compactNode) };
        }
        if (name === "canvas_director_scene" || name === "canvas_director_orbit") {
            const nodeId = String(input.nodeId);
            if (!state.nodes?.some((node) => node.id === nodeId && node.type === "director-desk:studio")) throw new Error("当前画布中没有此导演台节点");
            return await this.requestCanvasTool(name, input);
        }
        if (name === "canvas_create_attachment_nodes") return await this.createAttachmentNodes(input as { attachmentIds: string[]; x?: number; y?: number; gap?: number; direction?: "row" | "column" });
        if (name === "canvas_import_artifact") return await this.importArtifact(input as { path: string; mode?: "auto" | "image" | "text"; title?: string; x?: number; y?: number; gap?: number; direction?: "row" | "column" });
        if (name === "canvas_export_image") return await this.exportImage(input as { nodeId: string; imageId?: string });
        const request = buildCanvasToolRequest(name, input, state);
        const ops = request.input.ops as CanvasOp[];
        const beforeIds = new Set((state.nodes || []).map((node) => node.id));
        validateCanvasOpNodes(ops, state);
        const result = await this.requestCanvasTool(request.name, request.input);
        if (!hasSnapshotNodes(result)) return result;
        const dispatchedGenerations = ops.flatMap((op) => op.type === "run_generation"
            ? [{ nodeId: op.nodeId, mode: op.mode, ...(op.requestId ? { requestId: op.requestId } : {}) }]
            : []);
        return { ...compactCanvasState(result), createdNodeIds: newCanvasNodeIds(result, beforeIds), ...(dispatchedGenerations.length ? { dispatchedGenerations } : {}) };
    }

    /** 将当前 turn 的附件转换为画布图片节点。 */
    private async createAttachmentNodes(input: { attachmentIds: string[]; x?: number; y?: number; gap?: number; direction?: "row" | "column" }) {
        const clientId = this.targetClientId;
        if (!this.clients.has(clientId)) throw new Error("当前没有已连接画布");
        const attachments = input.attachmentIds.map((id) => this.getTurnAttachment(clientId, id));
        const x = Number(input.x ?? nextCanvasX(this.canvasState));
        const y = Number(input.y ?? 0);
        const gap = Number(input.gap ?? 40);
        const direction = input.direction || "row";
        let offset = 0;
        const nodes = attachments.map((attachment) => {
            const size = fitAttachmentNodeSize(attachment.width, attachment.height);
            const node = {
                id: `image-${crypto.randomUUID()}`,
                attachmentId: attachment.id,
                title: attachment.name,
                position: { x: direction === "row" ? x + offset : x, y: direction === "column" ? y + offset : y },
                width: size.width,
                height: size.height,
            };
            offset += (direction === "row" ? size.width : size.height) + gap;
            return node;
        });
        await this.requestCanvasTool("canvas_create_attachment_nodes", { nodes });
        return { nodes: nodes.map(({ id, attachmentId, title }) => ({ id, attachmentId, title })) };
    }

    /** 只通过发起网页的登录态读取图片，返回本工作区文件中心校验过的路径。 */
    private async exportImage(input: { nodeId: string; imageId?: string }) {
        if (!this.workspacePath) throw new Error("当前 Agent 没有工作区，无法导出图片");
        const node = this.canvasState?.nodes?.find((item) => item.id === input.nodeId);
        if (!node || node.type !== "image") throw new Error("只能导出当前画布中的图片节点");
        const threadId = this.codexState.threadId || this.conversationState.threadId;
        if (!threadId) throw new Error("当前 Agent 没有会话，无法导出图片");
        const result = recordValue(await this.requestCanvasTool("canvas_export_image", { ...input, threadId }));
        const fileId = String(result.fileId || "");
        if (!fileId) throw new Error("网页未返回导出的图片文件");
        const center = fileCenterFor(this.workspacePath);
        const { file } = await center.read(fileId);
        if (!file.type.startsWith("image/")) throw new Error("导出结果不是图片，未交给 Agent 处理");
        const [bound] = await center.bind([fileId], threadId);
        return { nodeId: input.nodeId, ...(input.imageId ? { imageId: input.imageId } : {}), file: bound };
    }

    /** 把模型产出的工作区文件导入当前画布，由网页读取内容后创建节点。 */
    private async importArtifact(input: { path: string; mode?: "auto" | "image" | "text"; title?: string; x?: number; y?: number; gap?: number; direction?: "row" | "column" }) {
        const clientId = this.targetClientId;
        if (!this.clients.has(clientId)) throw new Error("当前没有已连接画布");
        if (!this.workspacePath) throw new Error("当前 Agent 没有工作区，无法导入产物");
        const state = this.canvasState;
        const file = await fileCenterFor(this.workspacePath).registerArtifact(input.path, this.codexState.threadId || this.conversationState.threadId, input.mode || "auto");
        const files = [{ fileId: file.fileId, name: file.name, title: input.title || file.name, kind: file.kind, size: file.size, type: file.type, ...(input.x === undefined ? {} : { x: input.x }), ...(input.y === undefined ? {} : { y: input.y }), ...(input.gap === undefined ? {} : { gap: input.gap }), ...(input.direction ? { direction: input.direction } : {}) }];
        let result: unknown;
        try {
            result = await this.requestCanvasTool("canvas_import_artifact", { files });
        } catch (error) {
            // 用户拒绝或网页失败时不留无引用的副本。
            if (!(error instanceof CanvasToolOutcomeUnknownError)) await fileCenterFor(this.workspacePath).removeFile(file.fileId).catch(() => undefined);
            throw error;
        }
        const reportedIds = recordValue(result).createdNodeIds;
        const createdNodeIds = Array.isArray(reportedIds) ? reportedIds.map((id) => typeof id === "string" ? id : undefined)
            : hasSnapshotNodes(result) ? newCanvasNodeIds(result, new Set((state?.nodes || []).map((node) => node.id))) : [];
        return {
            files: files.map(({ fileId, name, kind }, i) => ({ fileId, name, kind, ...(createdNodeIds[i] ? { nodeId: createdNodeIds[i] } : {}) })),
            nodes: files.flatMap(({ fileId, name, kind }, i) => createdNodeIds[i] ? [{ id: createdNodeIds[i], fileId, name, kind }] : []),
        };
    }

    /** 向目标网页发送工具请求并等待调用结果。 */
    private async requestCanvasTool(name: ToolName, input: Record<string, unknown>) {
        const requestId = crypto.randomUUID();
        const clientId = this.targetClientId;
        const client = this.clients.get(clientId);
        if (!client) throw new Error("当前没有已连接画布");
        const state = this.canvasState;
        const connectionId = this.connectionIds.get(clientId)!;
        this.toolReceipts.set({ clientId, connectionId, requestId, name, status: "pending" });
        logger.debug("Canvas tool request sent", { requestId, name, input, clientId });
        return await new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                this.pending.delete(requestId);
                this.markToolOutcomeUnknown(requestId);
                logger.warn("Canvas tool request timed out", { requestId, name, clientId });
                reject(new CanvasToolOutcomeUnknownError(requestId));
            }, 30000);
            this.pending.set(requestId, { clientId, connectionId, name, resolve: (value) => {
                clearTimeout(timer);
                // The next tool may arrive before React publishes the updated snapshot.
                if ((name === "canvas_apply_ops" || name === "canvas_create_attachment_nodes" || name === "canvas_import_artifact") && state?.projectId && this.canvasStates.get(clientId) === state && hasSnapshotNodes(value) && value.projectId === state.projectId) {
                    this.canvasStates.set(clientId, { ...state, ...value, clientId });
                }
                resolve(value);
            }, reject: (error) => (clearTimeout(timer), reject(error)) });
            try {
                sendEvent(client, "tool_call", { requestId, connectionId, name, input, ...(this.codexState.busy && this.codexState.turnId ? { threadId: this.codexState.threadId, turnId: this.codexState.turnId } : {}) });
            } catch (error) {
                logger.warn("Canvas tool delivery unconfirmed", { requestId, error: String(error) });
                this.pending.delete(requestId);
                clearTimeout(timer);
                // A partial SSE write may already have reached the browser.
                this.markToolOutcomeUnknown(requestId);
                reject(new CanvasToolOutcomeUnknownError(requestId));
            }
        });
    }
}

function hasSnapshotNodes(value: unknown): value is CanvasSnapshot & { nodes: NonNullable<CanvasSnapshot["nodes"]> } {
    return Array.isArray(recordValue(value).nodes);
}

function newCanvasNodeIds(snapshot: CanvasSnapshot & { nodes: NonNullable<CanvasSnapshot["nodes"]> }, beforeIds: Set<string>) {
    return snapshot.nodes.map(({ id }) => id).filter((id) => !beforeIds.has(id));
}

/** Validate references in operation order before the browser applies any changes. */
function validateCanvasOpNodes(ops: CanvasOp[], state: CanvasSnapshot) {
    const knownNodes = new Map<string, unknown>((state.nodes || []).map(({ id, type }) => [id, type]));
    const hint = "请先调用 canvas_get_state 核对节点 ID。";
    for (const op of ops) {
        if (op.type === "add_node" && op.id) knownNodes.set(op.id, op.nodeType || "text");
        if (op.type === "update_node") {
            if (!knownNodes.has(op.id)) throw new Error(`画布中找不到节点：${op.id}。请先调用 canvas_get_state 获取真实节点 ID。`);
            const id = typeof op.patch?.id === "string" ? op.patch.id : op.id;
            const type = op.patch?.type ?? knownNodes.get(op.id);
            knownNodes.delete(op.id);
            knownNodes.set(id, type);
        }
        if (op.type === "connect_nodes") {
            const missing = [...new Set([op.fromNodeId, op.toNodeId])].filter((id) => !knownNodes.has(id));
            if (missing.length) throw new Error(`连线失败，画布中找不到节点：${missing.join(", ")}。${hint}`);
        }
        if (op.type === "delete_node") {
            const ids = op.ids || (op.id ? [op.id] : []);
            const missing = ids.filter((id) => !knownNodes.has(id));
            if (missing.length) throw new Error(`删除失败，画布中找不到节点：${missing.join(", ")}。${hint}`);
            ids.forEach((id) => knownNodes.delete(id));
            if (!op.ids && !op.id && op.nodeType) for (const [id, type] of knownNodes) {
                if (type === op.nodeType) knownNodes.delete(id);
            }
        }
        if (op.type === "run_generation" && !knownNodes.has(op.nodeId)) throw new Error(`触发生成失败，画布中找不到节点：${op.nodeId}。${hint}`);
    }
}

/** 为运行中 turn 的可重放事件生成稳定键。 */
function codexReplayKey(type: string, payload: Record<string, unknown>) {
    const turnId = String(payload.turnId || payload.turn_id || "");
    if (type === "chat_message") {
        const message = recordValue(payload.message);
        const clientMessageId = String(message.clientMessageId || "");
        if (clientMessageId) return `chat:${clientMessageId}`;
        const messageId = String(message.itemId || message.id || "");
        return messageId ? `chat:${turnId}:${messageId}` : "";
    }
    if (type === "agent_error") return `error:${turnId}`;
    if (type !== "agent_event") return "";
    const item = recordValue(payload.item);
    if (item.id) return `item:${turnId}:${String(item.id)}`;
    const eventType = String(payload.type || "");
    if (eventType === "plan.updated") return `plan:${turnId}`;
    if (eventType === "usage.updated") return `usage:${turnId}`;
    if (eventType === "turn.completed" || eventType === "error") return `${eventType}:${turnId}`;
    return "";
}

function recordValue(value: unknown) {
    return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

/** 向 SSE 连接写入一个事件。 */
function sendEvent(res: ServerResponse, type: string, payload: unknown) {
    res.write(`event: ${type}\ndata: ${JSON.stringify(payload)}\n\n`);
}
/** 将未知数值转换为正数，否则使用默认值。 */
function positiveNumber(value: unknown, fallback: number) {
    const number = Number(value);
    return Number.isFinite(number) && number > 0 ? number : fallback;
}
