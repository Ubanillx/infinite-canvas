import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { canvasPrivateValues, parseSkillDraft, skillDraftPrompt, SKILL_DRAFT_OUTPUT_SCHEMA, type AgentSkillDraft, type SkillDraftSource } from "../skills/draft.js";
import { logger } from "../utils/logger.js";
import { errorMessage, field } from "../utils/value.js";
import { CodexAppClient, CodexReportedError, runtimeScopeFromCwd } from "./codex-client.js";
import { codexEventHistory, CodexEventHistory } from "./codex-event-history.js";
import { settledTurnIds, summarizeCodexThread, threadMessages } from "./codex-history.js";
import { messageMetadataStoreForWorkspace } from "./message-metadata.js";
import type { CodexReasoningEffort, CodexSkillMetadata, CodexSkillSelector, CodexSkillsListEntry } from "./codex-protocol.js";
import type { AgentAttachment, AgentEmit, AgentPermissionMode } from "./types.js";
import { AgentConcurrencyError, envPositiveInt, KeyedConcurrencyPool, type PoolReservation } from "../utils/concurrency.js";

type CodexRunOptions = { threadId?: string; cwd?: string; permissionMode?: AgentPermissionMode; model?: string; effort?: CodexReasoningEffort; skill?: CodexSkillSelector; messageText?: string; appEmit?: AgentEmit; onStart?: () => void; onThread?: (threadId: string) => void; onTurn?: (turnId: string) => void; onFinish?: () => void; reservation?: PoolReservation; controller?: AbortController };
type CodexSkillDraftInput = SkillDraftSource & { model?: string; effort?: CodexReasoningEffort };

export class CodexSkillLookupError extends Error {
    override name = "CodexSkillLookupError";
    constructor(message: string, readonly statusCode: 400 | 404 | 409) {
        super(message);
    }
}

type ActiveCodexTurnRecord = { threadId?: string; controller: AbortController };

const codexMaxConcurrency = envPositiveInt("CANVAS_AGENT_CODEX_MAX_CONCURRENCY", 8);
const codexMaxApps = Math.max(codexMaxConcurrency, envPositiveInt("CANVAS_AGENT_CODEX_MAX_APPS", 16));
const codexPool = new KeyedConcurrencyPool({ name: "codex", maxConcurrency: codexMaxConcurrency, maxQueue: envPositiveInt("CANVAS_AGENT_CODEX_MAX_QUEUE", 24) });
const codexApps = new Map<string, CodexAppClient>();
const codexAppStarts = new Map<string, Promise<CodexAppClient>>();
const activeCodexTurns = new Map<string, ActiveCodexTurnRecord>();
/** 仅表示最近主动加载/选择的线程；运行中的 turn 身份由 CodexAppClient 自己维护。 */
const loadedThreadIds = new Map<string, string>();
/** 记录本工作区/用户已创建但尚未落盘物化的空草稿线程，避免子进程重载或空闲回收后误判为跨用户会话。 */
const draftThreadIds = new Map<string, Set<string>>();
const eventHistories = new Map<string, CodexEventHistory>();

function rememberDraftThread(cwd: string | undefined, threadId: string) {
    if (!threadId) return;
    const key = cwdKey(cwd);
    const set = draftThreadIds.get(key) || new Set<string>();
    set.add(threadId);
    draftThreadIds.set(key, set);
}

function isKnownDraftThread(cwd: string | undefined, threadId: string) {
    return Boolean(threadId && draftThreadIds.get(cwdKey(cwd))?.has(threadId));
}

function clearDraftThread(cwd: string | undefined, threadId: string) {
    const key = cwdKey(cwd);
    const set = draftThreadIds.get(key);
    if (!set) return;
    set.delete(threadId);
    if (!set.size) draftThreadIds.delete(key);
}

export { summarizeCodexThread } from "./codex-history.js";

export function reserveCodexSlot(cwd?: string, signal?: AbortSignal): PoolReservation {
    return codexPool.reserve(cwdKey(cwd), signal);
}

/** 按最久未用回收空闲 Codex 实例；仅在新建实例达到上限时调用，活跃对话不因空闲时长被关闭。 */
export function evictLruIdleCodexApp(apps = codexApps, loaded = loadedThreadIds, histories = eventHistories) {
    const idle = [...apps.entries()].filter(([, client]) => !client.isBusy()).sort(([, left], [, right]) => left.lastActiveAt - right.lastActiveAt)[0];
    if (!idle) return false;
    const [key, client] = idle;
    apps.delete(key);
    loaded.delete(key);
    histories.delete(key);
    client.close();
    return true;
}

/** 将 Codex turn 加入并发池并在同工作区用户内串行执行。 */
export async function runCodexTurn(prompt: string, lifecycleEmit: AgentEmit, attachments: AgentAttachment[] = [], options: CodexRunOptions = {}) {
    if (!prompt.trim()) {
        options.reservation?.cancel();
        return;
    }
    const key = cwdKey(options.cwd);
    const controller = options.controller || new AbortController();
    const reservation = options.reservation || reserveCodexSlot(options.cwd, controller.signal);
    const tracked: ActiveCodexTurnRecord = { threadId: options.threadId, controller };
    activeCodexTurns.set(key, tracked);
    try {
        await reservation.run(() => {
            controller.signal.throwIfAborted();
            return runCodexTurnNow(prompt, lifecycleEmit, attachments, options, controller, tracked);
        });
    } catch (error) {
        if ((error as Error)?.name === "AbortError") options.onFinish?.();
        else throw error;
    } finally {
        if (activeCodexTurns.get(key) === tracked) activeCodexTurns.delete(key);
    }
}

/** 从当前对话或指定网页画布生成可编辑草稿，不写入 Skill 文件。 */
export async function generateCodexSkillDraft(emit: AgentEmit, cwd: string, input: CodexSkillDraftInput): Promise<AgentSkillDraft> {
    return await codexPool.run(cwdKey(cwd), () => generateCodexSkillDraftNow(emit, cwd, input));
}

/** 中断当前线程正在排队、准备或执行的 Codex turn。 */
export async function interruptCodexTurn(threadId?: string, cwd?: string, apps = codexApps, trackedTurns = activeCodexTurns) {
    const key = cwd ? cwdKey(cwd) : "";
    const app = cwd ? apps.get(key) : [...apps.values()].find((candidate) => !threadId || candidate.isThreadActive(threadId));
    if (cwd) {
        const tracked = trackedTurns.get(key);
        if (tracked) {
            if (threadId && tracked.threadId && tracked.threadId !== threadId) {
                if (!app || !app.isThreadActive(threadId)) return false;
                return await app.interruptCurrentTurn(threadId);
            }
            tracked.controller.abort();
            if (app && (!threadId || app.isThreadActive(threadId))) await app.interruptCurrentTurn(threadId);
            return true;
        }
    }
    if (!app || (threadId && !app.isThreadActive(threadId))) return false;
    return await app.interruptCurrentTurn(threadId);
}

/** 回复当前 app-server 的待处理权限请求。 */
export async function resolveCodexApproval(requestId: string, decision: string, cwd?: string) {
    const app = cwd ? codexApps.get(cwdKey(cwd)) : undefined;
    return Boolean(app?.resolveApproval(requestId, decision));
}

/** 创建新的 Codex 线程并记录当前线程 ID。 */
export async function startCodexThread(emit: AgentEmit, cwd?: string, permissionMode: AgentPermissionMode = "request", preheat = false) {
    const app = await getCodexApp(emit, cwd);
    const thread = await app.startThread(cwd, permissionMode, preheat);
    const threadId = String(field(thread, "id") || "");
    loadedThreadIds.set(cwdKey(cwd), threadId);
    rememberDraftThread(cwd, threadId);
    return thread;
}

/** 恢复指定 Codex 线程并返回聊天历史。 */
export async function resumeCodexThread(emit: AgentEmit, threadId: string, cwd?: string, permissionMode: AgentPermissionMode = "request", preheat = false) {
    const app = await getCodexApp(emit, cwd);
    const thread = await resumeLoadedThread(app, threadId, cwd, permissionMode, true, preheat);
    const history = await loadCodexHistory(emit, threadId, cwd);
    const supplementalItems = await eventHistoryFor(cwd).readThread(threadId);
    const messages = await mergeMessageMetadata(cwd, threadId, threadMessages(history.thread, app.planUpdates(threadId), supplementalItems));
    return { thread, messages, settledTurnIds: settledTurnIds(history.thread, supplementalItems), historyReady: history.historyReady };
}

/** 查询当前工作空间中的 Codex 线程。 */
export async function listCodexThreads(emit: AgentEmit, options: { cwd: string; searchTerm?: string; limit?: number }) {
    const app = await getCodexApp(emit, options.cwd);
    const result = await app.listThreads({
        limit: options.limit || 40,
        sortKey: "updated_at",
        sortDirection: "desc",
        sourceKinds: ["cli", "vscode", "appServer", "exec"],
        cwd: options.cwd,
        ...(options.searchTerm ? { searchTerm: options.searchTerm } : {}),
    });
    const data = Array.isArray(field(result, "data")) ? (field(result, "data") as unknown[]).map(summarizeCodexThread).filter((thread) => threadInWorkspace(thread, options.cwd)) : [];
    return { data, nextCursor: field(result, "nextCursor") || null, backwardsCursor: field(result, "backwardsCursor") || null };
}

/** 查询当前账号可用于新任务的 Codex 模型。 */
export async function listCodexModels(emit: AgentEmit, cwd?: string) {
    return await (await getCodexApp(emit, cwd)).listModels();
}

/** 压缩现有 Codex 线程，等待 contextCompaction 轮次结束后返回。 */
export async function compactCodexThread(emit: AgentEmit, threadId: string, cwd?: string, onTurn?: (turnId: string) => void) {
    await (await getCodexApp(emit, cwd)).compactThread(threadId, onTurn);
}

/** 查询当前工作空间的原生 Skill 列表。 */
export async function listCodexSkills(emit: AgentEmit, cwd: string, forceReload = false): Promise<CodexSkillsListEntry> {
    const result = await (await getCodexApp(emit, cwd)).listSkills(cwd, forceReload);
    return result.data.find((entry) => samePath(entry.cwd, cwd)) || { cwd, skills: [], errors: [] };
}

/** 从原生 Skill 列表中解析并校验浏览器提交的选择器。 */
export async function resolveCodexSkill(emit: AgentEmit, cwd: string, selector: CodexSkillSelector, requireEnabled = false): Promise<CodexSkillMetadata> {
    const name = String(selector?.name || "");
    const requestedPath = String(selector?.path || "");
    if (!name || !requestedPath || !path.isAbsolute(requestedPath)) throw new CodexSkillLookupError("Skill 选择无效", 400);
    const { skills } = await listCodexSkills(emit, cwd, true);
    const skill = skills.find((item) => item.name === name && samePath(item.path, requestedPath));
    if (!skill) throw new CodexSkillLookupError("找不到指定 Skill，请刷新列表后重试", 404);
    if (requireEnabled && !skill.enabled) throw new CodexSkillLookupError("该 Skill 已停用，请先启用后再使用", 409);
    return skill;
}

/** 修改经过原生列表校验的 Skill 启用状态。 */
export async function configureCodexSkill(emit: AgentEmit, cwd: string, selector: CodexSkillSelector, enabled: boolean) {
    const skill = await resolveCodexSkill(emit, cwd, selector);
    const result = await (await getCodexApp(emit, cwd)).setSkillEnabled(skill.path, enabled);
    return { ...result, skill: { ...skill, enabled: result.effectiveEnabled } };
}

/** 读取指定 Codex 线程及其聊天历史。 */
export async function readCodexThread(emit: AgentEmit, threadId: string, cwd?: string) {
    const app = await getCodexApp(emit, cwd);
    try {
        const history = await loadCodexHistory(emit, threadId, cwd);
        const supplementalItems = await eventHistoryFor(cwd).readThread(threadId);
        const messages = await mergeMessageMetadata(cwd, threadId, threadMessages(history.thread, app.planUpdates(threadId), supplementalItems));
        return { thread: summarizeCodexThread(history.thread), messages, settledTurnIds: settledTurnIds(history.thread, supplementalItems), historyReady: history.historyReady };
    } catch (error) {
        if (isRecoverableThreadError(error) && isKnownDraftThread(cwd, threadId)) {
            return { thread: summarizeCodexThread({ id: threadId, cwd }), messages: [], settledTurnIds: [], historyReady: false };
        }
        throw error;
    }
}

/** 归档指定 Codex 线程。 */
export async function archiveCodexThread(emit: AgentEmit, threadId: string, cwd?: string) {
    const app = await getCodexApp(emit, cwd);
    try {
        await loadCodexThread(emit, threadId, cwd, false);
    } catch (error) {
        if (!isRecoverableThreadError(error)) throw error;
        await resumeLoadedThread(app, threadId, cwd, "request", false);
    }
    await app.archiveThread(threadId);
    app.clearPlanUpdates(threadId);
    await eventHistoryFor(cwd).removeThread(threadId);
    await messageMetadataStoreForWorkspace(cwd).removeThread(threadId).catch((error) => logger.warn("Failed to remove archived thread message metadata", { threadId, error }));
    const key = cwdKey(cwd);
    clearDraftThread(cwd, threadId);
    if (loadedThreadIds.get(key) === threadId) loadedThreadIds.delete(key);
}

async function mergeMessageMetadata<T extends { role: string; threadId: string; turnId: string }>(cwd: string | undefined, threadId: string, messages: T[]) {
    try {
        return await messageMetadataStoreForWorkspace(cwd).mergeThread(threadId, messages);
    } catch (error) {
        logger.warn("Failed to read thread message metadata", { threadId, error });
        return messages;
    }
}

/** 判断线程异常是否允许恢复原线程后重试。 */
export function isRecoverableThreadError(error: unknown) {
    return /thread not loaded|no rollout found/i.test(errorMessage(error));
}

/** 线程没有持久化 rollout（多为从未发过消息的空草稿），新建空线程不会丢失历史。 */
export function isMissingCodexThreadError(error: unknown) {
    return /no rollout found/i.test(errorMessage(error));
}

/** 对外暴露当前进程内已登记但尚未落盘的空草稿判断，供 prepare 与启动恢复复用。 */
export function isCodexDraftThread(cwd: string | undefined, threadId: string) {
    return isKnownDraftThread(cwd, threadId);
}

/** 分类线程恢复失败：空草稿可安全新建，已有线程只重载一次，其余终止。 */
export function classifyCodexThreadRecovery(error: unknown, draft: boolean): "new-thread" | "reload" | "fail" {
    if (!isRecoverableThreadError(error)) return "fail";
    return draft || isMissingCodexThreadError(error) ? "new-thread" : "reload";
}

/** 对外统一的恢复失败文案，避免把 Codex 英文原文直接返回网页。 */
export function codexThreadRecoveryError(error: unknown) {
    return new Error(`Codex 会话恢复失败，原历史仍保留，请重试：${errorMessage(error)}`);
}

/** 执行一次 Codex turn，并负责附件临时目录和线程恢复。 */
async function runCodexTurnNow(prompt: string, lifecycleEmit: AgentEmit, attachments: AgentAttachment[], options: CodexRunOptions, controller: AbortController, tracked: ActiveCodexTurnRecord) {
    let attachmentDir = "";
    let files: string[] = [];
    let releaseApp: (() => void) | undefined;
    try {
        controller.signal.throwIfAborted();
        options.onStart?.();
        const written = await writeAttachmentFiles(attachments);
        attachmentDir = written.dir;
        files = written.files;
        controller.signal.throwIfAborted();
        const app = await getCodexApp(options.appEmit || lifecycleEmit, options.cwd);
        // 覆盖“取到实例但尚未发出 RPC”的空档，避免满额时被其它工作区 LRU 关闭。
        releaseApp = app.acquireLease();
        controller.signal.throwIfAborted();
        let threadId = await ensureCodexThread(app, options, lifecycleEmit);
        tracked.threadId = threadId;
        controller.signal.throwIfAborted();
        options.onThread?.(threadId);
        let turnStarted = false;
        const onTurn = (turnId: string) => {
            turnStarted = true;
            clearDraftThread(options.cwd, threadId);
            options.onTurn?.(turnId);
        };
        const startFreshThread = async (reason: unknown) => {
            lifecycleEmit("agent_log", { text: `Codex 会话不可用，正在新建空会话：${errorMessage(reason)}` });
            loadedThreadIds.delete(cwdKey(options.cwd));
            clearDraftThread(options.cwd, threadId);
            threadId = await ensureCodexThread(app, { cwd: options.cwd, permissionMode: options.permissionMode }, lifecycleEmit);
            tracked.threadId = threadId;
            controller.signal.throwIfAborted();
            options.onThread?.(threadId);
        };
        try {
            await app.startTurn(threadId, prompt, files, options.permissionMode || "request", options.model, options.effort, onTurn, options.skill, options.messageText, undefined, controller.signal);
        } catch (error) {
            // 只有 turn 尚未真正开始时才允许恢复重试，已开始的失败绝不重发同一提示词。
            if (turnStarted || controller.signal.aborted || (error as Error)?.name === "AbortError") throw error;
            const action = classifyCodexThreadRecovery(error, isKnownDraftThread(options.cwd, threadId));
            if (action === "fail") throw error;
            if (action === "reload") {
                lifecycleEmit("agent_log", { text: `正在重新加载原 Codex 会话：${errorMessage(error)}` });
                try {
                    await resumeLoadedThread(app, threadId, options.cwd, options.permissionMode || "request", true);
                    tracked.threadId = threadId;
                    controller.signal.throwIfAborted();
                    await app.startTurn(threadId, prompt, files, options.permissionMode || "request", options.model, options.effort, onTurn, options.skill, options.messageText, undefined, controller.signal);
                    return;
                } catch (retryError) {
                    if (turnStarted || controller.signal.aborted || (retryError as Error)?.name === "AbortError") throw retryError;
                    if (classifyCodexThreadRecovery(retryError, isKnownDraftThread(options.cwd, threadId)) !== "new-thread") throw codexThreadRecoveryError(retryError);
                }
            }
            await startFreshThread(error);
            await app.startTurn(threadId, prompt, files, options.permissionMode || "request", options.model, options.effort, onTurn, options.skill, options.messageText, undefined, controller.signal);
        }
    } catch (error) {
        if ((error as Error)?.name !== "AbortError") {
            logger.error("Codex turn failed", error);
            if (!(error instanceof CodexReportedError)) lifecycleEmit("agent_error", { message: errorMessage(error) });
        }
    } finally {
        releaseApp?.();
        options.onFinish?.();
        if (attachmentDir) await fs.rm(attachmentDir, { recursive: true, force: true }).catch(() => undefined);
    }
}

/** 恢复请求线程或创建新的 Codex 线程。 */
async function ensureCodexThread(app: CodexAppClient, options: CodexRunOptions, emit: AgentEmit) {
    const key = cwdKey(options.cwd);
    const loadedThreadId = loadedThreadIds.get(key) || "";
    if (options.threadId) {
        if (options.threadId === loadedThreadId) return loadedThreadId;
        try {
            await resumeLoadedThread(app, options.threadId, options.cwd, options.permissionMode || "request", true);
            return loadedThreadIds.get(key) || options.threadId;
        } catch (error) {
            if (classifyCodexThreadRecovery(error, isKnownDraftThread(options.cwd, options.threadId)) !== "new-thread") {
                logger.error("Codex thread resume failed", error);
                throw codexThreadRecoveryError(error);
            }
            emit("agent_log", { text: `Codex 会话不可用，正在新建空会话：${errorMessage(error)}` });
            loadedThreadIds.delete(key);
        }
    }
    if (!loadedThreadIds.get(key)) {
        const thread = await app.startThread(options.cwd, options.permissionMode || "request");
        const threadId = String(field(thread, "id") || "");
        loadedThreadIds.set(key, threadId);
        rememberDraftThread(options.cwd, threadId);
    }
    return loadedThreadIds.get(key) || "";
}

/** 从 app-server 读取线程并校验工作空间。 */
async function loadCodexThread(emit: AgentEmit, threadId: string, cwd: string | undefined, includeTurns: boolean) {
    const app = await getCodexApp(emit, cwd);
    const result = await app.readThread(threadId, includeTurns);
    const thread = field(result, "thread") || {};
    assertThreadWorkspace(thread, cwd);
    return thread;
}

async function generateCodexSkillDraftNow(emit: AgentEmit, cwd: string, input: CodexSkillDraftInput) {
    const app = await getCodexApp(emit, cwd);
    let threadId = "";
    try {
        if (input.source === "conversation") await verifyThreadOwnership(app, input.threadId, cwd);
        const thread = input.source === "conversation" ? await app.forkSkillDraftThread(input.threadId, cwd) : await app.startSkillDraftThread(cwd);
        threadId = String(field(thread, "id") || "");
        const raw = await app.generateSkillDraft(threadId, skillDraftPrompt(input), SKILL_DRAFT_OUTPUT_SCHEMA, input.model, input.effort);
        let value: unknown;
        try {
            value = JSON.parse(raw);
        } catch {
            throw new Error("Codex 返回的 Skill 草稿不是有效 JSON");
        }
        return parseSkillDraft(value, "Codex", input.source === "canvas" ? canvasPrivateValues(input.snapshot) : []);
    } finally {
        if (threadId) await app.closeSkillDraftThread(threadId).catch((error) => logger.warn("Failed to release Skill draft thread", { threadId, error }));
    }
}

/** 在发出有副作用的 resume/fork 之前，通过只读元数据核验线程归属。 */
export async function verifyThreadOwnership(app: Pick<CodexAppClient, "readThread" | "listThreads">, threadId: string, cwd?: string) {
    if (!cwd) return;
    try {
        const result = await app.readThread(threadId, false);
        assertThreadWorkspace(field(result, "thread") || {}, cwd);
        return;
    } catch (error) {
        if (!isRecoverableThreadError(error)) throw error;
        let cursor: string | undefined;
        const seenCursors = new Set<string>();
        for (let page = 0; page < 20; page += 1) {
            const listed = await app.listThreads({
                limit: 100,
                sortKey: "updated_at",
                sortDirection: "desc",
                sourceKinds: ["cli", "vscode", "appServer", "exec"],
                cwd,
                ...(cursor ? { cursor } : {}),
            });
            const entries = Array.isArray(field(listed, "data")) ? (field(listed, "data") as unknown[]) : [];
            const match = entries.find((entry) => String(field(entry, "id") || "") === threadId);
            if (match && threadInWorkspace(match, cwd)) return;
            const nextCursor = String(field(listed, "nextCursor") || "");
            if (!nextCursor || seenCursors.has(nextCursor)) break;
            seenCursors.add(nextCursor);
            cursor = nextCursor;
        }
        if (isKnownDraftThread(cwd, threadId) || /no rollout found/i.test(errorMessage(error))) throw error;
        throw new Error("该 Codex 会话不属于当前画布工作空间");
    }
}

/** 读取线程历史，并显式标记 Codex 是否已经物化 turns。 */
async function loadCodexHistory(emit: AgentEmit, threadId: string, cwd?: string) {
    try {
        return { thread: await loadCodexThread(emit, threadId, cwd, true), historyReady: true };
    } catch (error) {
        if (/not materialized yet.*includeTurns/i.test(errorMessage(error))) return { thread: await loadCodexThread(emit, threadId, cwd, false), historyReady: false };
        if (!isRecoverableThreadError(error)) throw error;
        const app = await getCodexApp(emit, cwd);
        const thread = await resumeLoadedThread(app, threadId, cwd, "request", false);
        try {
            return { thread: await loadCodexThread(emit, threadId, cwd, true), historyReady: true };
        } catch (historyError) {
            if (/not materialized yet.*includeTurns/i.test(errorMessage(historyError))) return { thread, historyReady: false };
            throw historyError;
        }
    }
}

/** 恢复线程并统一校验工作空间与进程内活动线程。 */
export async function resumeLoadedThread(app: Pick<CodexAppClient, "readThread" | "listThreads" | "resumeThread">, threadId: string, cwd?: string, permissionMode: AgentPermissionMode = "request", updateLoaded = true, preheat = false) {
    await verifyThreadOwnership(app, threadId, cwd);
    const thread = await app.resumeThread(threadId, cwd, permissionMode, preheat);
    assertThreadWorkspace(thread, cwd);
    if (updateLoaded) loadedThreadIds.set(cwdKey(cwd), String(field(thread, "id") || threadId));
    return thread;
}

/** 获取已启动的 Codex app-server 客户端；配置或模型目录更新且空闲时自动重启。 */
async function getCodexApp(emit: AgentEmit, cwd?: string) {
    const key = cwdKey(cwd);
    const existing = codexApps.get(key);
    if (existing) {
        if (existing.isClosed()) {
            if (codexApps.get(key) === existing) {
                codexApps.delete(key);
                loadedThreadIds.delete(key);
                eventHistories.delete(key);
            }
        } else {
            const release = existing.acquireLease();
            try {
                if (!existing.hasActiveWork() && await existing.hasConfigChanged()) {
                    if (codexApps.get(key) === existing) {
                        if (!existing.hasActiveWork()) {
                            codexApps.delete(key);
                            loadedThreadIds.delete(key);
                            eventHistories.delete(key);
                            existing.close();
                        } else if (!existing.isClosed()) {
                            return existing;
                        }
                    }
                } else if (codexApps.get(key) === existing && !existing.isClosed()) {
                    return existing;
                }
            } finally {
                release();
            }
        }
    }
    let codexAppStart = codexAppStarts.get(key);
    if (!codexAppStart) {
        if (codexApps.size + codexAppStarts.size >= codexMaxApps) {
            if (!evictLruIdleCodexApp()) {
                throw new AgentConcurrencyError("当前 Codex 实例已达上限，请稍后重试");
            }
        }
        const startPromise = CodexAppClient.start(emit, (exitedClient) => {
            if (codexApps.get(key) === exitedClient) {
                codexApps.delete(key);
                loadedThreadIds.delete(key);
                eventHistories.delete(key);
            }
            if (codexAppStarts.get(key) === startPromise) codexAppStarts.delete(key);
        }, eventHistoryFor(cwd), runtimeScopeFromCwd(cwd));
        codexAppStart = startPromise;
        codexAppStarts.set(key, codexAppStart);
    }
    try {
        const codexApp = await codexAppStart;
        if (codexApp.isClosed()) throw new CodexReportedError("Codex app-server 在初始化完成前已退出");
        codexApps.set(key, codexApp);
        return codexApp;
    } finally {
        if (codexAppStarts.get(key) === codexAppStart) codexAppStarts.delete(key);
    }
}

function eventHistoryFor(cwd?: string) {
    const key = cwdKey(cwd);
    if (cwd && path.basename(path.resolve(cwd)) === "site") return codexEventHistory;
    const existing = eventHistories.get(key);
    if (existing) return existing;
    const history = new CodexEventHistory(path.join(cwd || process.cwd(), ".infinite-canvas", "codex-event-history.json"));
    eventHistories.set(key, history);
    return history;
}

function cwdKey(cwd?: string) {
    return cwd ? (process.platform === "win32" ? path.resolve(cwd).toLowerCase() : path.resolve(cwd)) : "__default__";
}

/** 校验线程是否属于指定工作空间。 */
function assertThreadWorkspace(thread: unknown, cwd?: string) {
    if (!cwd || threadInWorkspace(thread, cwd)) return;
    throw new Error("该 Codex 会话不属于当前画布工作空间");
}

/** 判断线程工作目录是否与当前工作空间一致。 */
function threadInWorkspace(thread: unknown, cwd: string) {
    const threadCwd = String(field(thread, "cwd") || "");
    return Boolean(threadCwd && samePath(threadCwd, cwd));
}

/** 比较跨平台绝对路径；Windows 路径不区分大小写。 */
function samePath(left: string, right: string) {
    const normalize = (value: string) => process.platform === "win32" ? path.resolve(value).toLowerCase() : path.resolve(value);
    return normalize(left) === normalize(right);
}

/** 将图片附件写入本轮独立临时目录供 Codex 读取，部分失败时清理已写文件。 */
export async function writeAttachmentFiles(attachments: AgentAttachment[]) {
    const images = attachments.filter((item) => item.dataUrl?.startsWith("data:image/"));
    if (!images.length) return { dir: "", files: [] as string[] };
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "infinite-canvas-attachments-"));
    const results = await Promise.allSettled(images.map((item, index) => writeAttachmentFile(item, dir, index)));
    const rejected = results.find((result): result is PromiseRejectedResult => result.status === "rejected");
    if (rejected) {
        await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
        throw rejected.reason;
    }
    return { dir, files: results.map((result) => (result as PromiseFulfilledResult<string>).value) };
}

/** 将单个 Data URL 图片附件写入临时目录。 */
async function writeAttachmentFile(item: AgentAttachment, dir: string, index: number) {
    const [, meta = "", data = ""] = item.dataUrl?.match(/^data:([^;]+);base64,(.+)$/) || [];
    if (!data) throw new Error(`图片附件无效：${item.name || "未命名图片"}`);
    const file = path.join(dir, `attachment-${index + 1}.${imageExt(meta || item.type)}`);
    await fs.writeFile(file, Buffer.from(data, "base64"));
    return file;
}

/** 根据图片 MIME 类型返回临时文件扩展名。 */
function imageExt(type = "") {
    if (type.includes("png")) return "png";
    if (type.includes("webp")) return "webp";
    return "jpg";
}
