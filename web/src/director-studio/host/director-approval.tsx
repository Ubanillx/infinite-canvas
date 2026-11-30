import { useEffect, useRef } from "react";

import { AgentPendingToolCard } from "@/components/agent/agent-chat-message";
import { toolCallDetail } from "@/components/agent/agent-event-formatters";
import { canvasThemes } from "@/lib/canvas-theme";
import { useAgentStore } from "@/stores/use-agent-store";
import { useThemeStore } from "@/stores/use-theme-store";
import { directorSessionToken } from "./agent-bridge";

export function DirectorApproval({ nodeId, projectId, workspaceId, inline }: { nodeId: string; projectId: string; workspaceId: string; inline?: boolean }) {
    const pending = useAgentStore((state) => state.pendingTool);
    const theme = canvasThemes[useThemeStore((state) => state.theme)];
    const card = useRef<HTMLDivElement>(null);
    const visible = pending?.name === "canvas_director_orbit" && pending.input?.nodeId === nodeId && pending.canvasProjectId === projectId && pending.workspaceId === workspaceId && Boolean(pending.directorSessionToken) && pending.directorSessionToken === directorSessionToken(nodeId, projectId, workspaceId);
    useEffect(() => {
        if (visible) card.current?.querySelector("button")?.focus();
    }, [visible, pending?.requestId]);
    if (!visible || !pending) return null;
    const decide = (decision: "approve" | "reject") => window.dispatchEvent(new CustomEvent("canvas-director-tool-decision", { detail: { requestId: pending.requestId, decision } }));
    return <div ref={card} className={inline ? "min-w-0" : "absolute bottom-4 right-4 z-10 max-h-[min(70dvh,520px)] w-[min(360px,calc(100vw-32px))] overflow-auto rounded-xl border p-2"} style={{ borderColor: theme.node.stroke, background: theme.node.panel, color: theme.node.text }}>
        <AgentPendingToolCard
            summary="添加环绕机位"
            detail={toolCallDetail(pending.name, { ...pending.input, targetName: pending.directorTargetName, projectId: pending.canvasProjectId }, "pending")}
            theme={theme}
            expanded
            onApprove={() => decide("approve")}
            onReject={() => decide("reject")}
        />
    </div>;
}

