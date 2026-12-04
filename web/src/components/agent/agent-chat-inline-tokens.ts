import type { AgentCanvasReference, AgentSkillReference } from "@/stores/use-agent-store";

export const agentInlineTokenClass = "mx-0.5 inline-block max-w-full whitespace-nowrap rounded-md border px-1.5 align-baseline text-xs leading-6";
export const agentMentionClass = "mx-0.5 inline-flex max-w-full items-center gap-1 rounded-md border bg-[var(--mention-bg)] px-1.5 py-0.5 align-middle text-xs font-medium leading-5 text-[var(--mention-text)] hover:bg-[var(--mention-hover-bg)]";
export const agentMentionMediaClass = "size-4 shrink-0 rounded object-cover";
export const agentMentionIconClass = "size-3.5 shrink-0";
export const agentMentionLabelClass = "max-w-[11rem] min-w-0 truncate";

export function agentMentionStyle(mention: import("@/lib/canvas-theme").CanvasTheme["mention"]) {
    return {
        "--mention-bg": mention.bg, "--mention-hover-bg": mention.hoverBg,
        "--mention-text": mention.text, "--mention-at": mention.atText, borderColor: mention.border,
    };
}

export type AgentInlineToken =
    | { type: "text"; value: string }
    | { type: "skill"; skill: AgentSkillReference }
    | { type: "reference"; reference: AgentCanvasReference };

export function agentSkillMarker(skill: Pick<AgentSkillReference, "name">) {
    return `$${skill.name}`;
}

export function agentReferenceMarker(reference: Pick<AgentCanvasReference, "label">) {
    return `@${reference.label}`;
}

export function parseAgentInlineTokens(text: string, references: AgentCanvasReference[], skill?: AgentSkillReference): AgentInlineToken[] {
    const markers = [
        ...(skill ? [{ marker: agentSkillMarker(skill), token: { type: "skill", skill } as AgentInlineToken }] : []),
        ...references.map((reference) => ({ marker: agentReferenceMarker(reference), token: { type: "reference", reference } as AgentInlineToken })),
    ].sort((a, b) => b.marker.length - a.marker.length);
    if (!markers.length) return [{ type: "text", value: text }];

    const tokens: AgentInlineToken[] = [];
    let cursor = 0;
    while (cursor < text.length) {
        let nextIndex = -1;
        let nextMarker: (typeof markers)[number] | undefined;
        markers.forEach((item) => {
            let index = text.indexOf(item.marker, cursor);
            while (item.token.type === "reference" && index >= 0 && /^(?:[\p{L}\p{N}_]| #\d)/u.test(text.slice(index + item.marker.length))) {
                index = text.indexOf(item.marker, index + item.marker.length);
            }
            if (index >= 0 && (nextIndex < 0 || index < nextIndex)) {
                nextIndex = index;
                nextMarker = item;
            }
        });
        if (!nextMarker || nextIndex < 0) {
            tokens.push({ type: "text", value: text.slice(cursor) });
            break;
        }
        if (nextIndex > cursor) tokens.push({ type: "text", value: text.slice(cursor, nextIndex) });
        tokens.push(nextMarker.token);
        cursor = nextIndex + nextMarker.marker.length;
    }
    return tokens.length ? tokens : [{ type: "text", value: "" }];
}
