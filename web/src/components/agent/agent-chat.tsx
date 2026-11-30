import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { motion, useSpring, useTransform } from "motion/react";
import { Button } from "antd";
import { useTranslation } from "react-i18next";
import { LoaderCircle, MessageSquare, Minimize2 } from "lucide-react";

import { canvasThemes } from "@/lib/canvas-theme";
import { summarizeCanvasAgentOps } from "@/lib/canvas/canvas-agent-ops";
import { useAgentStore, type AgentChatItem, type AgentPendingApproval, type AgentPendingToolCall, type AgentTokenUsage } from "@/stores/use-agent-store";
import { AgentApprovalCard, AgentChatMessage, AgentCommandGroup, AgentPendingToolCard, AgentToolCard, AgentWorkingMessage } from "./agent-chat-message";
import { agentMessageToChatMessage, currentPlanMessage, isPlanMessage, latestPlanMessage, toolCallDetail, toolName, workingActivity } from "./agent-event-formatters";
import { AgentScrollToBottom } from "./agent-scroll-to-bottom";
import { contextUsagePercent } from "./agent-usage";

const SCROLL_BOTTOM_THRESHOLD = 48;
const historyMessageStyle = { contentVisibility: "auto", containIntrinsicSize: "0 80px" } as const;

export function AgentChatTimeline({
    theme,
    pendingTool,
    pendingApprovals,
    sending,
    waiting,
    onRejectTool,
    onApproveTool,
    onApprovalDecision,
}: {
    theme: (typeof canvasThemes)[keyof typeof canvasThemes];
    pendingTool: AgentPendingToolCall | null;
    pendingApprovals: AgentPendingApproval[];
    sending: boolean;
    waiting: boolean;
    onRejectTool: () => void;
    onApproveTool: () => void;
    onApprovalDecision: (approval: AgentPendingApproval, decision: "accept" | "acceptForSession" | "decline") => void;
}) {
    const { t } = useTranslation();
    const messages = useAgentStore((state) => state.messages);
    const bootstrapStatus = useAgentStore((state) => state.bootstrapStatus);
    const mcpStartupStatuses = useAgentStore((state) => state.mcpStartupStatuses);
    const timeline = useMemo(() => groupTimelineMessages(messages), [messages]);
    const listRef = useRef<HTMLDivElement>(null);
    const contentRef = useRef<HTMLDivElement>(null);
    const followMessagesRef = useRef(true);
    const [showScrollToBottom, setShowScrollToBottom] = useState(false);
    const streaming = messages.some((message) => message.streamId);
    const showBootstrap = Boolean(bootstrapStatus && !messages.some((message) => message.role === "user" || message.role === "assistant"));
    const working = showBootstrap ? bootstrapStatus! : workingActivity(messages.at(-1));
    const updateScrollState = useCallback(() => {
        const list = listRef.current;
        if (!list) return;
        const atBottom = list.scrollHeight - list.scrollTop - list.clientHeight <= SCROLL_BOTTOM_THRESHOLD;
        followMessagesRef.current = atBottom;
        setShowScrollToBottom(!atBottom);
    }, []);
    const scrollToBottom = useCallback((behavior: ScrollBehavior = "smooth") => {
        const list = listRef.current;
        if (!list) return;
        followMessagesRef.current = true;
        list.scrollTo({ top: list.scrollHeight, behavior });
        setShowScrollToBottom(false);
    }, []);
    useEffect(() => {
        const frame = requestAnimationFrame(() => (followMessagesRef.current ? scrollToBottom("auto") : updateScrollState()));
        return () => cancelAnimationFrame(frame);
    }, [messages, pendingApprovals, pendingTool, scrollToBottom, updateScrollState, waiting]);
    useEffect(() => {
        const content = contentRef.current;
        if (!content) return;
        let frame = 0;
        const observer = new ResizeObserver(() => {
            cancelAnimationFrame(frame);
            frame = requestAnimationFrame(() => (followMessagesRef.current ? scrollToBottom("auto") : updateScrollState()));
        });
        observer.observe(content);
        return () => {
            observer.disconnect();
            cancelAnimationFrame(frame);
        };
    }, [scrollToBottom, updateScrollState]);
    return (
        <div className="relative min-h-0 flex-1">
            <div ref={listRef} className="thin-scrollbar h-full select-text overflow-y-auto" onScroll={updateScrollState}>
                <div ref={contentRef} className="space-y-5 px-6 pb-6 pt-6 [&_svg.lucide]:stroke-[1.6]">
                    {!timeline.length && !sending && !waiting && !showBootstrap && !pendingTool && !pendingApprovals.length ? (
                        <div className="flex flex-col items-start gap-3 py-10" style={{ color: theme.node.muted }}>
                            <MessageSquare className="size-6" strokeWidth={1.4} />
                            <div className="text-base font-medium" style={{ color: theme.node.text }}>{t("agent.chat.emptyTitle")}</div>
                            <div className="text-xs leading-6">{t("agent.chat.emptyDescription")}</div>
                        </div>
                    ) : null}
                    {timeline.map((entry) => entry.type === "commands"
                        ? <AgentCommandGroupRow key={entry.id} items={entry.items} theme={theme} />
                        : <AgentChatMessageRow key={entry.item.id} item={entry.item} theme={theme} />)}
                    {pendingTool ? (
                        <AgentPendingToolCard
                            summary={summarizeCanvasAgentOps(pendingTool.input?.ops || []) || toolName(pendingTool.name)}
                            detail={toolCallDetail(pendingTool.name, pendingTool.name === "canvas_director_orbit" ? { ...pendingTool.input, targetName: pendingTool.directorTargetName, projectId: pendingTool.canvasProjectId } : pendingTool.input, "pending")}
                            theme={theme}
                            onReject={onRejectTool}
                            onApprove={onApproveTool}
                        />
                    ) : null}
                    {pendingApprovals.map((approval) => <AgentApprovalCard key={approval.requestId} approval={approval} theme={theme} onDecision={(decision) => onApprovalDecision(approval, decision)} />)}
                    {(sending || waiting || showBootstrap) && !streaming && !pendingTool && !pendingApprovals.length ? <AgentWorkingMessage text={working.text} detail={"detail" in working && typeof working.detail === "string" ? working.detail : undefined} status={showBootstrap ? bootstrapStatus?.status : undefined} mcpStatuses={showBootstrap ? Object.entries(mcpStartupStatuses).map(([name, item]) => ({ name, ...item })) : []} activityKey={working.key} theme={theme} /> : null}
                </div>
            </div>
            {showScrollToBottom ? (
                <AgentScrollToBottom theme={theme} title={t("agent.chat.latestMessages")} onClick={() => scrollToBottom()} />
            ) : null}
        </div>
    );
}

export function AgentTaskProgress({ theme, busy }: { theme: (typeof canvasThemes)[keyof typeof canvasThemes]; busy: boolean }) {
    const { t } = useTranslation();
    const plan = useAgentStore((state) => busy ? currentPlanMessage(state.messages) : latestPlanMessage(state.messages));
    if (!plan) return null;
    return (
        <div className="shrink-0 px-6 pt-2">
            <AgentToolCard key={plan.id} title={plan.title || t("agent.events.progress")} text={plan.text} detail={plan.detail} theme={theme} />
        </div>
    );
}

const AgentChatMessageRow = memo(function AgentChatMessageRow({ item, theme }: { item: AgentChatItem; theme: (typeof canvasThemes)[keyof typeof canvasThemes] }) {
    const endpoint = useAgentStore((state) => state.url);
    const token = useAgentStore((state) => state.token);
    return (
        <div style={item.streamId ? undefined : historyMessageStyle}>
            <AgentChatMessage item={agentMessageToChatMessage(item, endpoint, token)} theme={theme} />
        </div>
    );
});

const AgentCommandGroupRow = memo(function AgentCommandGroupRow({ items, theme }: { items: AgentChatItem[]; theme: (typeof canvasThemes)[keyof typeof canvasThemes] }) {
    return (
        <div style={items.some((item) => item.streamId) ? undefined : historyMessageStyle}>
            <AgentCommandGroup items={items} theme={theme} />
        </div>
    );
});

type AgentTimelineEntry = { type: "message"; item: AgentChatItem } | { type: "commands"; id: string; items: AgentChatItem[] };

function groupTimelineMessages(messages: AgentChatItem[]) {
    const timeline: AgentTimelineEntry[] = [];
    let commands: AgentChatItem[] = [];
    let commandScope = "";
    const flushCommands = () => {
        if (!commands.length) return;
        timeline.push({ type: "commands", id: `commands:${commands[0].id}`, items: commands });
        commands = [];
        commandScope = "";
    };
    messages.forEach((item) => {
        if (isPlanMessage(item)) return;
        if (isCommandMessage(item)) {
            const scope = item.threadId && item.turnId ? `${item.threadId}\0${item.turnId}` : item.id;
            if (commands.length && scope !== commandScope) flushCommands();
            commands.push(item);
            commandScope = scope;
            return;
        }
        flushCommands();
        timeline.push({ type: "message", item });
    });
    flushCommands();
    return timeline;
}

function isCommandMessage(item: AgentChatItem) {
    return item.role === "tool" && item.detail && typeof item.detail === "object" && (item.detail as { kind?: unknown }).kind === "command";
}

export function AgentUsageBar({ usage, theme, onCompactContext, compactContextDisabled, compactingContext }: { usage: AgentTokenUsage | null; theme: (typeof canvasThemes)[keyof typeof canvasThemes]; onCompactContext?: () => void; compactContextDisabled?: boolean; compactingContext?: boolean }) {
    const { t } = useTranslation();
    const percent = contextUsagePercent(usage);
    if (!usage && !onCompactContext) return null;
    return (
        <div className="shrink-0 px-6 pt-2 text-[10px] tabular-nums" style={{ color: theme.node.muted }}>
            <div className="flex min-h-7 items-center justify-between gap-2">
                {usage ? (
                    <div className="flex min-w-0 flex-1 items-center gap-2" aria-label={percent === null
                        ? t("agent.chat.contextTokensOnly", { count: usage.contextTokens.toLocaleString() })
                        : t("agent.chat.contextUsage", { used: usage.contextTokens.toLocaleString(), total: usage.contextWindow?.toLocaleString(), percent })}>
                        <span className="shrink-0">{t("agent.chat.contextUsageLabel")}</span>
                        {percent !== null ? (
                            <div className="h-1 min-w-8 flex-1 overflow-hidden rounded-full" style={{ background: theme.node.stroke }} role="meter" aria-valuemin={0} aria-valuemax={usage.contextWindow} aria-valuenow={Math.min(usage.contextTokens, usage.contextWindow || 0)}>
                                <div className="h-full rounded-full" style={{ width: `${percent}%`, background: theme.node.text }} />
                            </div>
                        ) : null}
                        <span className="shrink-0 font-medium" style={{ color: theme.node.text }}>
                            {percent === null
                                ? t("agent.chat.contextTokensOnly", { count: usage.contextTokens.toLocaleString() })
                                : t("agent.chat.contextUsage", { used: usage.contextTokens.toLocaleString(), total: usage.contextWindow?.toLocaleString(), percent })}
                        </span>
                    </div>
                ) : null}
                {onCompactContext ? (
                    <Button type="text" size="small" disabled={compactContextDisabled} icon={compactingContext ? <LoaderCircle className="size-3.5 animate-spin" strokeWidth={1.6} /> : <Minimize2 className="size-3.5" strokeWidth={1.6} />} style={{ color: theme.node.text }} className="!h-7 !shrink-0 !px-1.5 !text-[11px]" onClick={onCompactContext}>
                        {t(compactingContext ? "agent.composer.compactingContext" : "agent.composer.compactContext")}
                    </Button>
                ) : null}
            </div>
            {usage ? <div className="mt-1 flex flex-wrap items-center justify-end gap-x-3 gap-y-1">
                <span className="opacity-70">{t("agent.chat.latestCall")}</span>
                <UsageNumber label={t("agent.chat.input")} value={usage.input} color={theme.node.text} />
                <UsageNumber label={t("agent.chat.cached")} value={usage.cached} color={theme.node.text} />
                <UsageNumber label={t("agent.chat.output")} value={usage.output} color={theme.node.text} />
            </div> : null}
        </div>
    );
}

function UsageNumber({ label, value, color }: { label: string; value: number; color: string }) {
    const spring = useSpring(value, { stiffness: 110, damping: 24, mass: 0.7 });
    const text = useTransform(spring, (current) => Math.round(current).toLocaleString());
    useEffect(() => spring.set(value), [spring, value]);
    return (
        <span className="inline-flex items-baseline gap-1" aria-label={`${label} ${value.toLocaleString()}`}>
            <span>{label}</span>
            <motion.span aria-hidden className="font-medium" style={{ color }}>
                {text}
            </motion.span>
        </span>
    );
}
