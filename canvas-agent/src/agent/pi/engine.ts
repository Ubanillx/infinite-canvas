import crypto from "node:crypto";
import path from "node:path";

import { Agent, type AgentEvent, type AgentMessage } from "@earendil-works/pi-agent-core";
import { normalizeContext, type AssistantMessage, type Model } from "@earendil-works/pi-ai";
import { generateSummaryWithUsage } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

import type { CanvasSession } from "../../canvas/session.js";
import { PI_AGENT_PROMPT } from "../../config.js";
import { canvasPrivateValues, parseSkillDraft, skillDraftPrompt, SKILL_DRAFT_OUTPUT_SCHEMA, type SkillDraftSource } from "../../skills/draft.js";
import { logger } from "../../utils/logger.js";
import { errorMessage } from "../../utils/value.js";
import { envPositiveInt, KeyedConcurrencyPool } from "../../utils/concurrency.js";
import type { AgentAttachment, AgentEmit } from "../types.js";
import { readPiChannels, resolvePiModel, streamFor } from "./model.js";
import { createReadSkillTool, loadPiSkills, resolveExplicitSkill, skillsFingerprint, skillsPromptBlock, type PiSkillSummary } from "./skills.js";
import { piThreadStoreFor, type PiDisplayMessage, type PiStoredTurn, type PiThreadStore } from "./store.js";
import { buildPiTools } from "./tools.js";

export type PiRunOptions = {
    threadId?: string;
    cwd: string;
    session: CanvasSession;
    model?: string;
    effort?: string;
    messageText?: string;
    skill?: { name?: unknown; path?: unknown };
    onStart?: () => void;
    onThread?: (threadId: string) => void;
    onTurn?: (turnId: string) => void;
    onFinish?: () => void;
    reservation?: ReturnType<KeyedConcurrencyPool["reserve"]>;
    controller?: AbortController;
};

type PiRuntime = { agent: Agent; threadId: string; cwdKey: string; lastActiveAt: number; skillsFingerprint: string; contextWindow?: number };

const runtimes = new Map<string, PiRuntime>();
const skillDrafts = new Map<string, AbortController>();
/** 每轮从受理开始登记停止信号，覆盖准备运行时和等待首个 token 的阶段。 */
const activeTurns = new Map<string, Set<AbortController>>();
const activeCompactions = new Map<string, AbortController>();
const pool = new KeyedConcurrencyPool({ name: "pi", maxConcurrency: envPositiveInt("CANVAS_AGENT_PI_MAX_CONCURRENCY", 20), maxQueue: envPositiveInt("CANVAS_AGENT_PI_MAX_QUEUE", 50) });
const piMaxRuntimes = envPositiveInt("CANVAS_AGENT_PI_MAX_RUNTIMES", 50);
const piIdleTtlMs = envPositiveInt("CANVAS_AGENT_PI_IDLE_TTL_MS", 30 * 60 * 1000);

export function reservePiSlot(cwd: string, signal?: AbortSignal) {
    return pool.reserve(normalizeCwd(cwd), signal);
}

export function piRuntimeCount() { return runtimes.size; }

export function sweepIdlePiRuntimes(now = Date.now(), ttlMs = piIdleTtlMs, maxRuntimes = piMaxRuntimes) {
    const idle = () => [...runtimes.entries()].filter(([, runtime]) => !activeTurns.has(runtime.cwdKey) && !activeCompactions.has(runtime.cwdKey) && !runtime.agent.signal);
    for (const [key, runtime] of idle()) {
        if (now - runtime.lastActiveAt >= ttlMs) runtimes.delete(key);
    }
    if (runtimes.size <= maxRuntimes) return;
    for (const [key] of idle().sort((a, b) => a[1].lastActiveAt - b[1].lastActiveAt)) {
        if (runtimes.size <= maxRuntimes) break;
        runtimes.delete(key);
    }
}

setInterval(() => sweepIdlePiRuntimes(), 60_000).unref();

/** 串行执行一次 pi turn，事件形状与 Codex 引擎保持一致。 */
export async function runPiTurn(prompt: string, emit: AgentEmit, attachments: AgentAttachment[], options: PiRunOptions) {
    const reservation = options.reservation;
    if (!prompt.trim()) {
        reservation?.cancel();
        return;
    }
    const controller = options.controller || new AbortController();
    const key = normalizeCwd(options.cwd);
    const turns = activeTurns.get(key) || new Set<AbortController>();
    turns.add(controller);
    activeTurns.set(key, turns);
    if (reservation) {
        if (controller.signal.aborted) reservation.cancel();
        else controller.signal.addEventListener("abort", reservation.cancel, { once: true });
    }
    try {
        const task = () => runPiTurnNow(prompt, emit, attachments, options, controller);
        await (reservation ? reservation.run(task) : pool.run(key, task, controller.signal));
    } catch (error) {
        if ((error as Error)?.name === "AbortError") options.onFinish?.();
        else throw error;
    } finally {
        if (reservation) controller.signal.removeEventListener("abort", reservation.cancel);
        turns.delete(controller);
        if (!turns.size) activeTurns.delete(key);
        if (runtimes.size > piMaxRuntimes) sweepIdlePiRuntimes();
    }
}

/** 手动压缩 Pi 的模型上下文；完整对话展示历史仍留在原会话文件。 */
export async function compactPiThread(options: { cwd: string; threadId: string; model?: string; effort?: string }) {
    const key = normalizeCwd(options.cwd);
    if (activeCompactions.has(key)) throw new Error("Pi 上下文正在压缩，请等待完成");
    const controller = new AbortController();
    activeCompactions.set(key, controller);
    const task = async () => {
        controller.signal.throwIfAborted();
        const store = piThreadStoreFor(options.cwd);
        const thread = await store.read(options.threadId);
        if (!thread || !thread.turns.some((turn) => turn.status === "completed") || !thread.transcript.some((message) => message.role !== "system")) throw new Error("Pi 会话不存在或没有可压缩的已完成对话");
        const resolved = resolvePiModel(await readPiChannels(), options.model || "");
        const runtime = runtimes.get(runtimeKey(options.cwd, options.threadId));
        const messages = thread.transcript.filter((message) => message.role !== "system");
        const { text } = await generateSummaryWithUsage(
            messages, resolved.model, undefined, resolved.apiKey, undefined, controller.signal,
            "保留用户的当前目标、约束、工作区/画布/线程和节点标识、已完成及未完成的操作、生成任务与请求 ID、未确认的工具结果和下一步。不要把不确定的操作说成已成功。",
            undefined, thinkingLevel(options.effort, resolved.model),
            (model, context, streamOptions) => streamFor(model, context, { ...streamOptions, apiKey: resolved.apiKey }),
        );
        controller.signal.throwIfAborted();
        if (!text.trim()) throw new Error("Pi 压缩未生成有效摘要，原会话保持不变");
        // 摘要的文本序列化不会携带旧图片字节；保留含图片的用户消息供后续模型继续查看。
        const images = messages.filter((message) => message.role === "user" && Array.isArray(message.content) && message.content.some((item) => item.type === "image"));
        const compacted: AgentMessage[] = [{ role: "user", content: `以下是已完成对话的上下文摘要，请在后续请求中继续遵守其中目标和约束：\n${text.trim()}`, timestamp: Date.now() }, ...images];
        await store.replaceTranscript(options.threadId, compacted);
        if (runtime) {
            runtime.agent.state.messages = [...runtime.agent.state.messages.filter((message) => message.role === "system"), ...compacted];
            runtime.lastActiveAt = Date.now();
        }
        return { threadId: options.threadId };
    };
    try { return await pool.run(key, task, controller.signal); }
    finally { if (activeCompactions.get(key) === controller) activeCompactions.delete(key); }
}

/** 使用独立的只读上下文提炼草稿，不调用画布工具、不改写聊天历史。 */
export async function generatePiSkillDraft(cwd: string, input: SkillDraftSource & { model?: string; effort?: string }) {
    const key = normalizeCwd(cwd);
    const controller = new AbortController();
    skillDrafts.set(key, controller);
    const task = async () => {
        controller.signal.throwIfAborted();
        const resolved = resolvePiModel(await readPiChannels(), input.model || "");
        let prompt = skillDraftPrompt(input);
        let privateValues = input.source === "canvas" ? canvasPrivateValues(input.snapshot) : [];
        if (input.source === "conversation") {
            const thread = await piThreadStoreFor(cwd).read(input.threadId);
            const turns = thread?.turns.filter((turn) => turn.status === "completed") || [];
            if (!turns.length) throw new Error("当前对话还没有可提炼的已完成内容");
            const messages = turns.flatMap((turn) => turn.messages.filter((message) => message.role === "user" || message.role === "assistant").map(({ role, text }) => ({ role, text })));
            prompt += `\n\n已完成的对话：\n${JSON.stringify(messages)}`;
            privateValues = [input.threadId, ...turns.map((turn) => turn.turnId)];
        }
        const reasoning = thinkingLevel(input.effort, resolved.model);
        const stream = await streamFor(resolved.model, normalizeContext({
            systemPrompt: "你是 Pi 的 Skill 提炼助手。只生成可编辑草稿，通过 submit_skill_draft 提交结果，或直接返回符合该工具参数结构的 JSON。不得执行任何操作。",
            messages: [{ role: "user", content: prompt, timestamp: Date.now() }],
            tools: [{ name: "submit_skill_draft", description: "提交一个可编辑的 Skill 草稿，不保存文件。", parameters: Type.Unsafe(SKILL_DRAFT_OUTPUT_SCHEMA) }],
        }), { apiKey: resolved.apiKey, signal: controller.signal, reasoning: reasoning === "off" ? undefined : reasoning });
        const result = await stream.result();
        if (controller.signal.aborted || result.stopReason === "aborted") throw new Error("Skill 草稿生成已取消");
        if (result.stopReason === "error") throw new Error(result.errorMessage || "Pi 生成 Skill 草稿失败");
        const submitted = result.content.find((item) => item.type === "toolCall" && item.name === "submit_skill_draft");
        let value: unknown;
        if (submitted?.type === "toolCall") value = submitted.argumentsError ? undefined : submitted.arguments;
        else {
            try { value = JSON.parse(textOf(result)); }
            catch { throw new Error("Pi 返回的 Skill 草稿不是有效 JSON"); }
        }
        return parseSkillDraft(value, "Pi", privateValues);
    };
    try { return await pool.run(key, task, controller.signal); }
    catch (error) {
        if (controller.signal.aborted) throw new Error("Skill 草稿生成已取消");
        throw error;
    }
    finally { if (skillDrafts.get(key) === controller) skillDrafts.delete(key); }
}

/** 中断指定工作区正在运行的 pi turn。 */
export function interruptPiTurn(cwd?: string) {
    const key = cwd ? normalizeCwd(cwd) : undefined;
    // 聊天 turn 优先于 Skill 草稿，避免停止按钮只取消了另一项任务。
    const turns = key ? activeTurns.get(key) : activeTurns.values().next().value;
    if (turns) {
        for (const controller of turns) controller.abort();
        return true;
    }
    const compaction = key ? activeCompactions.get(key) : activeCompactions.values().next().value;
    if (compaction) {
        compaction.abort();
        return true;
    }
    const draft = key ? skillDrafts.get(key) : skillDrafts.values().next().value;
    if (!draft) return false;
    draft.abort();
    return true;
}

/** 删除会话时释放运行时，避免下次续聊复用已归档的上下文。 */
export function releasePiRuntime(cwd: string, threadId: string) {
    runtimes.delete(runtimeKey(cwd, threadId));
}

async function runPiTurnNow(prompt: string, emit: AgentEmit, attachments: AgentAttachment[], options: PiRunOptions, controller: AbortController) {
    const turnId = crypto.randomUUID();
    const display: PiDisplayMessage[] = [{ itemId: "synthetic:user", turnId, role: "user", text: options.messageText || prompt }];
    const turn: PiStoredTurn = { turnId, userText: options.messageText || prompt, startedAt: Date.now(), status: "running", messages: display };
    const store = piThreadStoreFor(options.cwd);
    let runtime: PiRuntime | undefined;
    let threadId = options.threadId || "";
    try {
        controller.signal.throwIfAborted();
        options.onStart?.();
        if (threadId) {
            options.onThread?.(threadId);
            options.onTurn?.(turnId);
        }
        runtime = await ensureRuntime(emit, options, store);
        controller.signal.throwIfAborted();
        if (!threadId) {
            threadId = runtime.threadId;
            options.onThread?.(threadId);
            options.onTurn?.(turnId);
        }
        // 和 Codex 引擎一致：生命周期事件统一包在 agent_event 里，前端只订阅这一个通道。
        emit("agent_event", { agent: "pi", type: "turn.started", thread_id: runtime.threadId, turn_id: turnId });

        const owner = runtime;
        const seq = { assistant: 0 };
        let terminalError: Error | undefined;
        const skills = await loadPiSkills(options.cwd).then((result) => result.skills);
        // 用户点名的 Skill 无条件加载，等价于 Codex 的 {type:"skill"} 输入。
        const explicit = options.skill ? await resolveExplicitSkill(options.cwd, options.skill) : "";
        controller.signal.throwIfAborted();
        const unsubscribe = owner.agent.subscribe((event) => {
            if (event.type === "message_end" && event.message.role === "assistant") {
                const message = event.message as AssistantMessage;
                if (message.stopReason === "error" || message.stopReason === "aborted") {
                    terminalError = new Error(message.errorMessage || "Pi 请求失败");
                    if (message.stopReason === "aborted") terminalError.name = "AbortError";
                }
            }
            handleAgentEvent(event, { emit, threadId: owner.threadId, turnId, display, seq, contextWindow: owner.contextWindow });
        });
        const abort = () => owner.agent.abort();
        controller.signal.addEventListener("abort", abort, { once: true });
        try {
            owner.agent.state.tools = [...buildPiTools(options.session), createReadSkillTool(skills)];
            await owner.agent.prompt(promptMessage(explicit ? `${explicit}\n\n---\n\n${prompt}` : prompt, attachments));
            await owner.agent.waitForIdle();
            controller.signal.throwIfAborted();
            if (terminalError) throw terminalError;
        } finally {
            controller.signal.removeEventListener("abort", abort);
            unsubscribe();
        }
        turn.status = "completed";
    } catch (error) {
        const message = errorMessage(error);
        turn.status = interrupted(error) ? "interrupted" : "failed";
        turn.error = message;
        if (turn.status === "failed") {
            logger.error("Pi turn failed", error);
            display.push({ itemId: "synthetic:error", turnId, role: "error", title: "任务失败", text: message });
            emit("agent_event", { agent: "pi", type: "error", message, thread_id: threadId, turn_id: turnId });
        }
    } finally {
        if (runtime) runtime.lastActiveAt = Date.now();
        turn.finishedAt = Date.now();
        if (threadId) {
            const transcript = runtime?.agent.state.messages || (await store.read(threadId))?.transcript;
            if (transcript) {
                try {
                    await store.saveTurn(threadId, turn, transcript);
                } catch (saveError) {
                    const saveMessage = `保存对话记录失败：${errorMessage(saveError)}`;
                    logger.error("Failed to save pi turn", { threadId, turnId, error: errorMessage(saveError) });
                    runtimes.delete(runtimeKey(options.cwd, threadId));
                    if (turn.status === "completed") {
                        turn.status = "failed";
                        turn.error = saveMessage;
                        display.push({ itemId: "synthetic:error", turnId, role: "error", title: "保存失败", text: saveMessage });
                        emit("agent_event", { agent: "pi", type: "error", message: saveMessage, thread_id: threadId, turn_id: turnId });
                    }
                }
            }
        }
        emit("agent_event", { agent: "pi", type: "turn.completed", thread_id: threadId, turn_id: turnId, status: turn.status, ...(turn.status === "failed" ? { error: { message: turn.error } } : {}), usage: null });
        options.onFinish?.();
    }
}

/**
 * 将 pi 事件翻译成网页已经消费的 agent_event 形状。
 *
 * 一轮里可能出现多条 assistant 消息（工具调用前后各一条），因此 assistant/reasoning 的 itemId
 * 必须带上自增序号，否则后一条会覆盖前一条已经在界面上渲染的内容。
 */
function handleAgentEvent(event: AgentEvent, context: { emit: AgentEmit; threadId: string; turnId: string; display: PiDisplayMessage[]; seq: { assistant: number }; contextWindow?: number }) {
    const { emit, threadId, turnId, display, seq, contextWindow } = context;
    const scope = { thread_id: threadId, turn_id: turnId };
    const send = (type: string, item: Record<string, unknown>) => emit("agent_event", { agent: "pi", type, item, ...scope });

    if (event.type === "message_start" && event.message.role === "assistant") {
        seq.assistant += 1;
        send("item.started", { id: assistantItemId(turnId, seq.assistant), type: "agent_message" });
        return;
    }
    if (event.type === "message_update") {
        const update = event.assistantMessageEvent;
        const index = Math.max(1, seq.assistant);
        if (update.type === "text_delta" && update.delta) send("item.updated", { id: assistantItemId(turnId, index), type: "agent_message", delta: update.delta });
        if (update.type === "thinking_delta" && update.delta) send("item.updated", { id: reasoningItemId(turnId, index), type: "reasoning", delta: update.delta });
        return;
    }
    if (event.type === "message_end" && event.message.role === "assistant") {
        const message = event.message as AssistantMessage;
        const index = Math.max(1, seq.assistant);
        const text = textOf(message);
        if (text.trim()) {
            send("item.completed", { id: assistantItemId(turnId, index), type: "agent_message", text });
            display.push({ itemId: assistantItemId(turnId, index), turnId, role: "assistant", title: "Pi", text });
        }
        const thinking = thinkingOf(message);
        if (thinking.trim()) send("item.completed", { id: reasoningItemId(turnId, index), type: "reasoning", summary: [{ text: thinking }] });
        emit("agent_event", { agent: "pi", type: "usage.updated", usage: { ...usageOf(message), ...(contextWindow ? { context_window: contextWindow } : {}) }, ...scope });
        return;
    }
    if (event.type === "tool_execution_start") {
        send("item.started", { id: event.toolCallId, type: "mcp_tool_call", tool: event.toolName, arguments: event.args, status: "inProgress" });
        return;
    }
    if (event.type === "tool_execution_end") {
        const result = toolResultText(event.result);
        send("item.completed", { id: event.toolCallId, type: "mcp_tool_call", tool: event.toolName, status: event.isError ? "failed" : "completed", result, ...(event.isError ? { error: { message: result } } : {}) });
        display.push({ itemId: event.toolCallId, turnId, role: "tool", title: event.toolName, text: event.isError ? result : "已完成", detail: { kind: "tool", status: event.isError ? "failed" : "completed", ...(event.isError ? { output: result } : {}) } });
    }
}

/** 获取或创建指定线程的 pi 运行时；已有历史时把 transcript 追加到种子化 system message 之后。 */
async function ensureRuntime(emit: AgentEmit, options: PiRunOptions, store: PiThreadStore): Promise<PiRuntime> {
    const threadId = options.threadId || crypto.randomUUID();
    const key = runtimeKey(options.cwd, threadId);
    const stored = options.threadId ? await store.read(threadId) : await store.create(threadId);
    if (!stored) throw new Error("Pi 会话不存在或无法读取，未恢复或覆盖原文件");
    const channels = await readPiChannels();
    const resolved = resolvePiModel(channels, options.model || "");
    const skills = await loadPiSkills(options.cwd).then((result) => result.skills);
    const fingerprint = skillsFingerprint(skills);
    let existing = runtimes.get(key);
    // Skill 启停或增删后系统提示词已过期，重建运行时（历史 transcript 会在下面从磁盘恢复）。
    if (existing && existing.skillsFingerprint !== fingerprint) {
        runtimes.delete(key);
        emit("agent_log", { text: "Skill 列表已变化，已重建 Pi 会话上下文" });
        existing = undefined;
    }
    if (existing) {
        existing.lastActiveAt = Date.now();
        existing.contextWindow = resolved.contextWindow;
        existing.agent.state.model = resolved.model as Model<any>;
        existing.agent.streamFunction = (model, context, streamOptions) => streamFor(model, context, { ...streamOptions, apiKey: resolved.apiKey });
        existing.agent.state.thinkingLevel = thinkingLevel(options.effort, resolved.model);
        return existing;
    }
    const agent = new Agent({
        initialState: { systemPrompt: `${PI_AGENT_PROMPT}${skillsPromptBlock(skills)}`, model: resolved.model, tools: [], thinkingLevel: thinkingLevel(options.effort, resolved.model) },
        streamFn: (model, context, streamOptions) => streamFor(model, context, { ...streamOptions, apiKey: resolved.apiKey }),
        toolExecution: "sequential",
        identity: { attribution: null },
    });
    // 追加而不是赋值，保留构造函数种子化在队首的 system message。
    if (stored?.transcript.length) agent.state.messages.push(...stored.transcript.filter((message: AgentMessage) => message.role !== "system"));
    logger.debug("Pi runtime ready", { threadId, cwd: options.cwd, restored: Boolean(stored?.transcript.length), skills: skills.length });
    sweepIdlePiRuntimes(Date.now(), piIdleTtlMs, Math.max(0, piMaxRuntimes - 1));
    const runtime: PiRuntime = { agent, threadId, cwdKey: normalizeCwd(options.cwd), lastActiveAt: Date.now(), skillsFingerprint: fingerprint, contextWindow: resolved.contextWindow };
    runtimes.set(key, runtime);
    return runtime;
}

function promptMessage(prompt: string, attachments: AgentAttachment[]): AgentMessage {
    const images = imagesOf(attachments);
    return { role: "user", content: images.length ? [{ type: "text", text: prompt }, ...images] : prompt, timestamp: Date.now() } as AgentMessage;
}

function thinkingLevel(effort: string | undefined, model: Model<any>) {
    if (!model.reasoning || effort === "none") return "off";
    return effort === "minimal" || effort === "low" || effort === "high" || effort === "xhigh" || effort === "max" ? effort : "medium";
}

function assistantItemId(turnId: string, index: number) {
    return `${turnId}:assistant:${index}`;
}

function reasoningItemId(turnId: string, index: number) {
    return `${turnId}:reasoning:${index}`;
}

function textOf(message: AssistantMessage) {
    return message.content.filter((item) => item.type === "text").map((item) => item.text).join("");
}

function thinkingOf(message: AssistantMessage) {
    return message.content.filter((item) => item.type === "thinking").map((item) => item.thinking).join("\n");
}

function usageOf(message: AssistantMessage) {
    const input = message.usage?.input || 0;
    const cached = message.usage?.cacheRead || 0;
    return {
        input_tokens: input,
        cached_input_tokens: cached,
        context_tokens: input + cached + (message.usage?.cacheWrite || 0),
        output_tokens: message.usage?.output || 0,
        reasoning_output_tokens: message.usage?.reasoning || 0,
    };
}

function toolResultText(result: unknown) {
    const content = (result as { content?: Array<{ type?: string; text?: string }> } | undefined)?.content;
    return Array.isArray(content) ? content.map((item) => item.text || "").join("\n") : errorMessage(result);
}

function imagesOf(attachments: AgentAttachment[]) {
    return attachments.flatMap((item) => {
        const match = item.dataUrl?.match(/^data:([^;]+);base64,(.+)$/);
        return match ? [{ type: "image" as const, data: match[2], mimeType: match[1] }] : [];
    });
}

function interrupted(error: unknown) {
    if (error instanceof Error && error.name === "AbortError") return true;
    const text = errorMessage(error).toLowerCase();
    return text.includes("abort") || text.includes("cancel");
}

function runtimeKey(cwd: string, threadId: string) {
    return `${normalizeCwd(cwd)}\0${threadId}`;
}

function normalizeCwd(cwd: string) {
    const resolved = path.resolve(cwd);
    return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}
