import { useEffect, useId, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type MouseEvent, type PointerEvent, type Ref } from "react";
import { Popover } from "antd";
import { Check, LayoutGrid, X } from "lucide-react";
import { useTranslation } from "react-i18next";

import { canvasThemes } from "@/lib/canvas-theme";
import { buildAgentCanvasReferences, type CanvasResourceReference } from "@/lib/canvas/canvas-resource-references";
import { isImeComposing, isPlainEnterKey } from "@/lib/keyboard-event";
import type { AgentSkillSummary } from "@/services/api/canvas-agent";
import { useAgentSkillStore } from "@/stores/use-agent-skill-store";
import { useAgentStore, type AgentCanvasReference, type AgentSkillReference } from "@/stores/use-agent-store";
import { AgentCanvasReferencePreview, canvasReferenceIconKey, canvasReferenceIcons, canvasReferenceKindLabel } from "./agent-canvas-reference-preview";
import { agentInlineTokenClass, agentMentionClass, agentMentionIconClass, agentMentionLabelClass, agentMentionMediaClass, agentMentionStyle, agentReferenceMarker, agentSkillMarker, parseAgentInlineTokens } from "./agent-chat-inline-tokens";

type ComposerCommand = { type: "skill" | "resource"; query: string; length: number };
type ComposerCandidate = { type: "skill"; skill: AgentSkillSummary } | { type: "resource"; reference: CanvasResourceReference; selected: boolean };
type ReferenceHover = { reference: CanvasResourceReference; left: number; top: number; width: number; height: number };

export type AgentChatPromptInputRef = { focus: () => void; openSkills: () => void; openResources: () => void };

export function AgentChatPromptInput({ ref, value, disabled, placeholder, theme, onChange, onSubmit, onAddFiles }: {
    ref?: Ref<AgentChatPromptInputRef>;
    value: string;
    disabled?: boolean;
    placeholder: string;
    theme: (typeof canvasThemes)[keyof typeof canvasThemes];
    onChange: (value: string) => void;
    onSubmit: () => void;
    onAddFiles?: (files: FileList | File[] | null) => void | Promise<void>;
}) {
    const { t } = useTranslation();
    const menuId = useId();
    const containerRef = useRef<HTMLDivElement>(null);
    const editorRef = useRef<HTMLDivElement>(null);
    const composingRef = useRef(false);
    const lastEmittedRef = useRef(value);
    const handledFocusRef = useRef(0);
    const previewCloseRef = useRef<number | undefined>(undefined);
    const skills = useAgentSkillStore((state) => state.skills);
    const skillsLoading = useAgentSkillStore((state) => state.loading);
    const selectedSkill = useAgentSkillStore((state) => state.selectedSkill);
    const canvasReferences = useAgentStore((state) => state.canvasReferences);
    const composerFocusNonce = useAgentStore((state) => state.composerFocusNonce);
    const [command, setCommand] = useState<ComposerCommand | null>(null);
    const [activeIndex, setActiveIndex] = useState(0);
    const [referenceHover, setReferenceHover] = useState<ReferenceHover | null>(null);
    const pickingResources = command?.type === "resource";
    const nodes = useAgentStore((state) => pickingResources ? state.canvasContext?.snapshot.nodes : undefined);
    const connections = useAgentStore((state) => pickingResources ? state.canvasContext?.snapshot.connections : undefined);
    const selectedNodeIds = useAgentStore((state) => pickingResources ? state.canvasContext?.snapshot.selectedNodeIds : undefined);
    const resourceCandidates = useMemo(() => buildAgentCanvasReferences(nodes || [], connections, canvasReferences), [nodes, connections, canvasReferences, t]);

    const messageSkill = useMemo<AgentSkillReference | undefined>(() => selectedSkill ? {
        name: selectedSkill.name,
        path: selectedSkill.path,
        displayName: selectedSkill.interface?.displayName || undefined,
    } : undefined, [selectedSkill]);
    const tokens = useMemo(() => parseAgentInlineTokens(value, canvasReferences, messageSkill), [canvasReferences, messageSkill, value]);
    const selectedReferenceIds = useMemo(() => new Set(canvasReferences.map((item) => item.nodeId)), [canvasReferences]);
    const candidates = useMemo<ComposerCandidate[]>(() => {
        if (!command) return [];
        const query = command.query.trim().toLowerCase();
        if (command.type === "skill") {
            return skills
                .filter((skill) => skill.enabled && (!query || [skill.name, skill.description, skill.interface?.displayName, skill.interface?.shortDescription, skill.shortDescription].some((item) => item?.toLowerCase().includes(query))))
                .map((skill) => ({ type: "skill", skill }));
        }
        const selectedIds = new Set(selectedNodeIds);
        return resourceCandidates
            .filter((reference) => !selectedReferenceIds.has(reference.nodeId) && (!query || [reference.label, reference.title, reference.kind, reference.nodeType, canvasReferenceKindLabel(reference), reference.text].some((value) => value?.toLowerCase().includes(query))))
            .map((reference) => ({ type: "resource" as const, reference, selected: selectedIds.has(reference.nodeId) }))
            .sort((left, right) => Number(right.selected) - Number(left.selected));
    }, [command, resourceCandidates, selectedNodeIds, selectedReferenceIds, skills]);

    useLayoutEffect(() => {
        const editor = editorRef.current;
        const focusRequested = composerFocusNonce > handledFocusRef.current;
        if (!editor || !focusRequested && document.activeElement === editor && value === lastEmittedRef.current) return;
        editor.replaceChildren(...tokens.map((token) => {
            if (token.type === "text") return document.createTextNode(token.value);
            return token.type === "skill"
                ? createSkillToken(token.skill, theme, t("agent.composer.mentions.removeSkill"), disabled)
                : createReferenceToken(token.reference, theme, menuId, t("agent.composer.mentions.removeReference", { title: token.reference.title }));
        }));
        if (focusRequested) {
            handledFocusRef.current = composerFocusNonce;
            setCommand(null);
            setActiveIndex(0);
            setReferenceHover(null);
            editor.focus();
        }
        if (document.activeElement === editor) moveCaretToEnd(editor);
        lastEmittedRef.current = value;
    }, [composerFocusNonce, disabled, menuId, t, theme, tokens, value]);

    useLayoutEffect(() => {
        editorRef.current?.querySelectorAll<HTMLElement>("[data-agent-token-kind='resource']").forEach((token) => styleReferenceToken(token, theme));
    }, [theme]);

    useEffect(() => {
        editorRef.current?.querySelectorAll<HTMLButtonElement>("[data-agent-remove-skill]").forEach((button) => { button.disabled = Boolean(disabled); });
    }, [disabled]);

    useEffect(() => () => window.clearTimeout(previewCloseRef.current), []);

    const emit = (next: string) => {
        lastEmittedRef.current = next;
        onChange(next);
    };

    const closeCommand = () => {
        setCommand(null);
        setActiveIndex(0);
    };

    const syncCommand = () => {
        const text = textBeforeCaret(editorRef.current);
        const match = /(^|\s)([/@])([^\s/@]*)$/.exec(text);
        if (!match) return closeCommand();
        const type = match[2] === "/" ? "skill" : "resource";
        if (type === "skill" && disabled) return closeCommand();
        setCommand({ type, query: match[3] || "", length: (match[3] || "").length + 1 });
        setActiveIndex(0);
        if (type === "skill") {
            const agent = useAgentStore.getState();
            const skillState = useAgentSkillStore.getState();
            if (agent.connected && !skillState.loaded && !skillState.loading) void skillState.loadSkills(agent.url.trim().replace(/\/$/, ""), agent.token);
            return;
        }
    };

    const syncFromEditor = () => {
        const editor = editorRef.current;
        if (!editor) return;
        const next = serializeEditor(editor);
        emit(next);
        syncSelectedMetadata(editor, value);
        syncCommand();
    };

    const insertCandidate = (candidate: ComposerCandidate) => {
        const editor = editorRef.current;
        if (!editor || !command) return;
        if (candidate.type === "skill") editor.querySelector<HTMLElement>("[data-agent-token-kind='skill']")?.remove();
        removeTextBeforeCaret(command.length);

        if (candidate.type === "skill") {
            const base = serializeEditor(editor);
            const defaultPrompt = candidate.skill.interface?.defaultPrompt?.trim();
            if (!base.trim() && defaultPrompt) {
                emit("");
                useAgentSkillStore.getState().selectSkill(candidate.skill);
                closeCommand();
                return;
            }
            insertTokenAtCaret(editor, createSkillToken({ name: candidate.skill.name, path: candidate.skill.path, displayName: candidate.skill.interface?.displayName || undefined }, theme, t("agent.composer.mentions.removeSkill")));
            const next = serializeEditor(editor);
            emit(next);
            useAgentSkillStore.getState().selectSkill(candidate.skill);
        } else {
            const current = useAgentStore.getState().canvasReferences;
            if (!current.some((item) => item.nodeId === candidate.reference.nodeId)) useAgentStore.getState().setAgentState({ canvasReferences: [...current, candidate.reference] });
            insertTokenAtCaret(editor, createReferenceToken(candidate.reference, theme, menuId, t("agent.composer.mentions.removeReference", { title: candidate.reference.title })));
            emit(serializeEditor(editor));
        }
        closeCommand();
    };

    useImperativeHandle(ref, () => ({
        focus: () => editorRef.current?.focus(),
        openSkills: () => {
            const editor = editorRef.current;
            if (!editor || disabled) return;
            editor.focus();
            moveCaretToEnd(editor);
            setCommand({ type: "skill", query: "", length: 0 });
            setActiveIndex(0);
            const agent = useAgentStore.getState();
            const skillState = useAgentSkillStore.getState();
            if (agent.connected && !skillState.loaded && !skillState.loading) void skillState.loadSkills(agent.url.trim().replace(/\/$/, ""), agent.token);
        },
        openResources: () => {
            const editor = editorRef.current;
            if (!editor) return;
            editor.focus();
            const currentSelection = window.getSelection();
            if (!currentSelection?.isCollapsed || !editor.contains(currentSelection.anchorNode)) moveCaretToEnd(editor);
            setCommand({ type: "resource", query: "", length: 0 });
            setActiveIndex(0);
        },
    }));

    const handleCommandKey = (event: KeyboardEvent<HTMLDivElement>) => {
        if (!command || isImeComposing(event)) return false;
        if (event.key === "ArrowDown" || event.key === "ArrowUp") {
            event.preventDefault();
            if (candidates.length) setActiveIndex((index) => (index + (event.key === "ArrowDown" ? 1 : candidates.length - 1)) % candidates.length);
            return true;
        }
        if (event.key === "Enter" || event.key === "Tab") {
            event.preventDefault();
            if (candidates.length) insertCandidate(candidates[Math.min(activeIndex, candidates.length - 1)]);
            return true;
        }
        if (event.key === "Escape") {
            event.preventDefault();
            closeCommand();
            return true;
        }
        return false;
    };

    const showReferencePreview = (event: MouseEvent<HTMLDivElement>) => {
        window.clearTimeout(previewCloseRef.current);
        const token = event.target instanceof Element ? event.target.closest<HTMLElement>("[data-agent-token-kind='resource']") : null;
        const container = containerRef.current;
        if (!token || !container?.contains(token)) return setReferenceHover(null);
        const reference = useAgentStore.getState().canvasReferences.find((item) => item.nodeId === token.dataset.nodeId);
        if (!reference) return setReferenceHover(null);
        const tokenRect = token.getBoundingClientRect();
        const containerRect = container.getBoundingClientRect();
        setReferenceHover({ reference, left: tokenRect.left - containerRect.left, top: tokenRect.top - containerRect.top, width: tokenRect.width, height: tokenRect.height });
    };

    const closeReferencePreview = () => {
        window.clearTimeout(previewCloseRef.current);
        previewCloseRef.current = window.setTimeout(() => setReferenceHover(null), 120);
    };

    return (
        <div ref={containerRef} className="relative">
            <svg aria-hidden className="absolute size-0 overflow-hidden">
                <defs>{Object.entries(canvasReferenceIcons).map(([kind, Icon]) => <symbol key={kind} id={`${menuId}-mention-${kind}`} viewBox="0 0 24 24"><Icon /></symbol>)}</defs>
            </svg>
            {selectedSkill && !tokens.some((token) => token.type === "skill") ? (
                <div className="mb-2 inline-flex max-w-full items-center gap-1.5 rounded-md px-2 py-1 text-xs" style={{ background: theme.toolbar.activeBg, color: theme.node.text }}>
                    <LayoutGrid className="size-3.5 shrink-0" strokeWidth={1.6} />
                    <span className="truncate" title={selectedSkill.interface?.shortDescription || selectedSkill.description}>{selectedSkill.interface?.displayName || selectedSkill.name}</span>
                    <button type="button" disabled={disabled} className="grid size-5 shrink-0 place-items-center rounded hover:bg-black/5 focus-visible:outline focus-visible:outline-1 dark:hover:bg-white/10" aria-label={t("agent.composer.mentions.removeSkill")} onClick={() => useAgentSkillStore.getState().clearSelection()}><X className="size-3" strokeWidth={1.6} /></button>
                </div>
            ) : null}
            <div className="relative">
                {!value.trim() ? <div className="pointer-events-none absolute left-1 top-1 text-sm leading-6" style={{ color: theme.node.placeholder }}>{placeholder}</div> : null}
                <div
                    ref={editorRef}
                    contentEditable
                    suppressContentEditableWarning
                    role="textbox"
                    aria-multiline="true"
                    aria-label={placeholder}
                    aria-autocomplete="list"
                    aria-controls={command ? menuId : undefined}
                    aria-activedescendant={command && candidates.length ? `${menuId}-${Math.min(activeIndex, candidates.length - 1)}` : undefined}
                    className="thin-scrollbar max-h-[min(12rem,30dvh)] min-h-24 w-full overflow-y-auto whitespace-pre-wrap break-words bg-transparent px-1 py-1 text-sm leading-7 outline-none"
                    style={{ color: theme.node.text }}
                    onInput={() => {
                        if (!composingRef.current) syncFromEditor();
                    }}
                    onCompositionStart={() => { composingRef.current = true; }}
                    onCompositionEnd={() => {
                        composingRef.current = false;
                        syncFromEditor();
                    }}
                    onPaste={(event) => {
                        const images = Array.from(event.clipboardData.files).filter((file) => file.type.startsWith("image/"));
                        if (images.length && onAddFiles && !disabled) {
                            event.preventDefault();
                            void onAddFiles(images);
                            return;
                        }
                        event.preventDefault();
                        insertTextAtCaret(event.clipboardData.getData("text/plain"));
                        syncFromEditor();
                    }}
                    onKeyDown={(event) => {
                        event.stopPropagation();
                        if (event.target !== event.currentTarget) return;
                        if (isImeComposing(event) || handleCommandKey(event)) return;
                        if ((event.key === "Backspace" || event.key === "Delete") && deleteAdjacentToken(event.key)) {
                            event.preventDefault();
                            requestAnimationFrame(syncFromEditor);
                            return;
                        }
                        if (isPlainEnterKey(event)) {
                            event.preventDefault();
                            onSubmit();
                            return;
                        }
                        requestAnimationFrame(syncCommand);
                    }}
                    onKeyUp={(event) => {
                        if (["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) syncCommand();
                    }}
                    onClick={(event) => {
                        const removeButton = event.target instanceof Element ? event.target.closest<HTMLButtonElement>("[data-agent-remove-skill], [data-agent-remove-reference]") : null;
                        if (!removeButton) return syncCommand();
                        if (removeButton.disabled) return;
                        const token = removeButton.closest("[data-agent-token-kind]");
                        const caret = document.createTextNode("");
                        token?.replaceWith(caret);
                        editorRef.current?.focus();
                        placeCaretAfter(caret);
                        setReferenceHover(null);
                        syncFromEditor();
                    }}
                    onMouseOver={showReferencePreview}
                    onMouseLeave={closeReferencePreview}
                    onBlur={(event) => {
                        if (event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget)) return;
                        if (event.relatedTarget instanceof HTMLElement && event.relatedTarget.closest("[data-agent-command-menu]")) return;
                        window.setTimeout(() => { if (!containerRef.current?.contains(document.activeElement)) closeCommand(); }, 120);
                    }}
                />
            </div>
            {referenceHover ? (
                <Popover
                    open
                    placement="top"
                    content={<div onMouseEnter={() => window.clearTimeout(previewCloseRef.current)} onMouseLeave={closeReferencePreview}>
                        <AgentCanvasReferencePreview reference={referenceHover.reference} previewUrl={referenceHover.reference.previewUrl} previewText={referenceHover.reference.text || referenceHover.reference.companionText} theme={theme} />
                    </div>}
                >
                    <span
                        aria-hidden
                        className="pointer-events-none absolute"
                        style={{ left: referenceHover.left, top: referenceHover.top, width: referenceHover.width, height: referenceHover.height }}
                    />
                </Popover>
            ) : null}
            {command ? <AgentCommandMenu id={menuId} command={command} candidates={candidates} activeIndex={Math.min(activeIndex, Math.max(candidates.length - 1, 0))} loading={command.type === "skill" && skillsLoading} theme={theme} onSelect={insertCandidate} /> : null}
        </div>
    );
}
function AgentCommandMenu({ id, command, candidates, activeIndex, loading, theme, onSelect }: { id: string; command: ComposerCommand; candidates: ComposerCandidate[]; activeIndex: number; loading: boolean; theme: (typeof canvasThemes)[keyof typeof canvasThemes]; onSelect: (candidate: ComposerCandidate) => void }) {
    const { t } = useTranslation();
    const activeItemRef = useRef<HTMLButtonElement | null>(null);
    useEffect(() => { activeItemRef.current?.scrollIntoView({ block: "nearest" }); }, [activeIndex]);
    const stopPropagation = (event: PointerEvent | MouseEvent) => event.stopPropagation();
    return (
        <div data-agent-command-menu className="absolute bottom-[calc(100%+12px)] left-0 z-[120] w-full overflow-hidden rounded-xl border shadow-sm" style={{ background: theme.node.panel, borderColor: theme.toolbar.border, color: theme.node.text }} onPointerDown={stopPropagation} onMouseDown={stopPropagation}>
            <div className="flex items-center justify-between gap-2 border-b px-3 py-3 text-xs" style={{ borderColor: theme.toolbar.border, color: theme.node.muted }}>
                <span>{t(command.type === "skill" ? "agent.composer.mentions.selectSkill" : "agent.composer.mentions.selectResource")}{command.query ? ` · ${command.query}` : ""}</span>
                <span className="shrink-0 text-[10px] opacity-65" aria-hidden>{t("agent.composer.mentions.keyboardHint")}</span>
            </div>
            <div id={id} role="listbox" aria-label={t(command.type === "skill" ? "agent.composer.mentions.selectSkill" : "agent.composer.mentions.selectResource")} className="thin-scrollbar max-h-[min(21rem,45dvh,calc(100dvh-18rem))] overflow-y-auto p-1.5">
                {candidates.length ? candidates.map((candidate, index) => {
                    const skill = candidate.type === "skill" ? candidate.skill : null;
                    const reference = candidate.type === "resource" ? candidate.reference : null;
                    const title = skill ? skill.interface?.displayName || skill.name : reference?.title || "";
                    const description = skill ? skill.interface?.shortDescription || skill.shortDescription || skill.description : reference ? `${agentReferenceMarker(reference)} · ${canvasReferenceKindLabel(reference)}` : "";
                    return (
                        <button key={skill ? `${skill.name}:${skill.path}` : reference?.nodeId} id={`${id}-${index}`} role="option" aria-selected={index === activeIndex} ref={index === activeIndex ? activeItemRef : undefined} type="button" className="flex w-full min-w-0 items-center gap-2.5 rounded-md px-2.5 py-2.5 text-left transition hover:bg-black/5 focus-visible:outline focus-visible:outline-1 focus-visible:outline-offset-[-1px] dark:hover:bg-white/10" style={{ background: index === activeIndex ? theme.toolbar.activeBg : undefined, color: index === activeIndex ? theme.toolbar.activeText : theme.node.text }} onPointerDown={(event) => { event.preventDefault(); onSelect(candidate); }} onClick={(event) => { if (event.detail === 0) onSelect(candidate); }}>
                            {skill ? <LayoutGrid className="size-4 shrink-0" strokeWidth={1.6} /> : reference ? <ReferencePreview reference={reference} /> : null}
                            <span className="min-w-0 flex-1"><span className="block truncate text-[13px] font-medium">{title}</span><span className="mt-0.5 line-clamp-2 text-xs leading-5" style={{ color: theme.node.muted }}>{description}</span></span>
                            {candidate.type === "resource" && candidate.selected ? <span className="shrink-0 rounded border px-1 text-[10px]" style={{ borderColor: theme.mention.border, color: theme.mention.text }}>{t("agent.composer.mentions.selected")}</span> : null}
                            {index === activeIndex ? <Check className="size-3.5 shrink-0" strokeWidth={1.6} /> : null}
                        </button>
                    );
                }) : <div className="px-3 py-6 text-center text-xs" style={{ color: theme.node.muted }}>{t(loading ? "agent.composer.mentions.loadingSkills" : command.type === "skill" ? "agent.composer.mentions.noSkills" : "agent.composer.mentions.noResources")}</div>}
            </div>
        </div>
    );
}

function ReferencePreview({ reference }: { reference: CanvasResourceReference }) {
    if (reference.kind === "image" && reference.previewUrl) return <img src={reference.previewUrl} alt="" className="size-9 rounded-md object-cover" />;
    const Icon = canvasReferenceIcons[canvasReferenceIconKey(reference)];
    return <span className="grid size-9 shrink-0 place-items-center"><Icon className="size-4" /></span>;
}

function createSkillToken(skill: AgentSkillReference, theme: (typeof canvasThemes)[keyof typeof canvasThemes], removeLabel: string, disabled?: boolean) {
    const token = createToken("skill", agentSkillMarker(skill), theme);
    token.dataset.skillName = skill.name;
    token.title = `/${skill.name}`;
    token.classList.add("!inline-flex", "items-center", "align-middle");
    token.style.background = theme.toolbar.activeBg;
    const label = document.createElement("span");
    label.className = "min-w-0 max-w-[min(12rem,50vw)] truncate";
    label.textContent = `/${skill.displayName || skill.name}`;
    const remove = document.createElement("button");
    remove.type = "button";
    remove.disabled = Boolean(disabled);
    remove.dataset.agentRemoveSkill = "";
    remove.className = "ml-1 grid size-4 shrink-0 place-items-center rounded !leading-none opacity-60 hover:bg-black/5 hover:opacity-100 focus-visible:outline focus-visible:outline-1 dark:hover:bg-white/10";
    remove.setAttribute("aria-label", removeLabel);
    remove.textContent = "\u00d7";
    token.append(label, remove);
    return token;
}

function createReferenceToken(reference: AgentCanvasReference, theme: (typeof canvasThemes)[keyof typeof canvasThemes], menuId: string, removeLabel: string) {
    const token = createToken("resource", agentReferenceMarker(reference), theme);
    token.dataset.nodeId = reference.nodeId;
    token.className = agentMentionClass;
    styleReferenceToken(token, theme);
    if (reference.kind === "image" && reference.previewUrl) {
        const image = document.createElement("img");
        image.src = reference.previewUrl;
        image.alt = "";
        image.className = agentMentionMediaClass;
        token.append(image);
    } else {
        const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
        const use = document.createElementNS(svg.namespaceURI, "use");
        svg.setAttribute("class", agentMentionIconClass);
        svg.setAttribute("viewBox", "0 0 24 24");
        svg.setAttribute("aria-hidden", "true");
        use.setAttribute("href", `#${menuId}-mention-${canvasReferenceIconKey(reference)}`);
        svg.append(use);
        token.append(svg);
    }
    const label = document.createElement("span");
    label.className = agentMentionLabelClass;
    const at = document.createElement("span");
    at.className = "text-[var(--mention-at)]";
    at.textContent = "@";
    label.append(at, reference.label);
    const remove = document.createElement("button");
    remove.type = "button";
    remove.dataset.agentRemoveReference = "";
    remove.className = "grid size-4 shrink-0 place-items-center rounded leading-none opacity-65 hover:opacity-100 focus-visible:outline focus-visible:outline-1";
    remove.setAttribute("aria-label", removeLabel);
    remove.textContent = "×";
    token.append(label, remove);
    return token;
}

function styleReferenceToken(token: HTMLElement, theme: (typeof canvasThemes)[keyof typeof canvasThemes]) {
    const { borderColor, ...variables } = agentMentionStyle(theme.mention);
    token.style.borderColor = borderColor;
    for (const [name, value] of Object.entries(variables)) token.style.setProperty(name, value);
}

function createToken(kind: "skill" | "resource", marker: string, theme: (typeof canvasThemes)[keyof typeof canvasThemes]) {
    const token = document.createElement("span");
    token.contentEditable = "false";
    token.dataset.agentToken = marker;
    token.dataset.agentTokenKind = kind;
    token.className = agentInlineTokenClass;
    if (kind === "skill") Object.assign(token.style, { borderColor: theme.node.stroke, color: theme.node.text });
    return token;
}

function insertTokenAtCaret(editor: HTMLElement, token: HTMLElement) {
    const selection = window.getSelection();
    const range = selection?.rangeCount ? selection.getRangeAt(0) : null;
    const space = document.createTextNode(" ");
    if (!range || !editor.contains(range.startContainer)) {
        editor.append(token, space);
        placeCaretAfter(space);
        return;
    }
    range.deleteContents();
    range.insertNode(space);
    range.insertNode(token);
    placeCaretAfter(space);
}

function insertTextAtCaret(text: string) {
    const selection = window.getSelection();
    if (!selection?.rangeCount) return;
    const range = selection.getRangeAt(0);
    range.deleteContents();
    const node = document.createTextNode(text);
    range.insertNode(node);
    range.setStart(node, node.length);
    range.collapse(true);
    selection.removeAllRanges();
    selection.addRange(range);
}

function placeCaretAfter(node: Node) {
    const selection = window.getSelection();
    const range = document.createRange();
    range.setStartAfter(node);
    range.collapse(true);
    selection?.removeAllRanges();
    selection?.addRange(range);
}

function moveCaretToEnd(editor: HTMLElement) {
    const selection = window.getSelection();
    const range = document.createRange();
    range.selectNodeContents(editor);
    range.collapse(false);
    selection?.removeAllRanges();
    selection?.addRange(range);
}

function removeTextBeforeCaret(length: number) {
    if (!length) return;
    const selection = window.getSelection();
    if (!selection?.rangeCount) return;
    const range = selection.getRangeAt(0);
    if (range.startContainer.nodeType !== Node.TEXT_NODE || range.startOffset < length) return;
    range.setStart(range.startContainer, range.startOffset - length);
    range.deleteContents();
    range.collapse(true);
    selection.removeAllRanges();
    selection.addRange(range);
}

function deleteAdjacentToken(key: string) {
    const selection = window.getSelection();
    if (!selection?.rangeCount || !selection.isCollapsed) return false;
    const range = selection.getRangeAt(0);
    const previous = key === "Backspace";
    const target = adjacentToken(range, previous);
    if (!target) return false;
    const caret = document.createTextNode("");
    target.replaceWith(caret);
    const nextRange = document.createRange();
    nextRange.setStart(caret, 0);
    nextRange.collapse(true);
    selection.removeAllRanges();
    selection.addRange(nextRange);
    return true;
}

function adjacentToken(range: Range, previous: boolean) {
    const container = range.startContainer;
    const offset = range.startOffset;
    if (container.nodeType === Node.TEXT_NODE) {
        const text = container.textContent || "";
        if ((previous ? text.slice(0, offset) : text.slice(offset)).trim()) return null;
        return tokenSibling(container, previous);
    }
    const children = Array.from(container.childNodes);
    return findAdjacentToken(children[previous ? offset - 1 : offset], previous);
}

function tokenSibling(node: Node, previous: boolean) {
    return findAdjacentToken(previous ? node.previousSibling : node.nextSibling, previous);
}

function findAdjacentToken(node: Node | null | undefined, previous: boolean) {
    let current = node;
    while (current?.nodeType === Node.TEXT_NODE && !current.textContent?.trim()) current = previous ? current.previousSibling : current.nextSibling;
    return current instanceof HTMLElement && current.dataset.agentToken ? current : null;
}

function syncSelectedMetadata(editor: HTMLElement, previousPrompt: string) {
    const state = useAgentStore.getState();
    const nodeIds = new Set(Array.from(editor.querySelectorAll<HTMLElement>("[data-agent-token-kind='resource']")).map((item) => item.dataset.nodeId));
    const references = state.canvasReferences.filter((item) => nodeIds.has(item.nodeId));
    if (references.length !== state.canvasReferences.length) state.setAgentState({ canvasReferences: references });
    const selectedSkill = useAgentSkillStore.getState().selectedSkill;
    const skillName = editor.querySelector<HTMLElement>("[data-agent-token-kind='skill']")?.dataset.skillName;
    // Default prompts need not contain a marker; only token deletion clears an inline selection.
    if (selectedSkill && previousPrompt.includes(agentSkillMarker(selectedSkill)) && skillName !== selectedSkill.name) useAgentSkillStore.getState().clearSelection();
}

function textBeforeCaret(editor: HTMLElement | null) {
    const selection = window.getSelection();
    if (!editor || !selection?.rangeCount) return "";
    const range = selection.getRangeAt(0).cloneRange();
    if (!editor.contains(range.startContainer)) return "";
    range.setStart(editor, 0);
    return range.toString();
}

function serializeEditor(editor: HTMLElement) {
    return serializeNodes(editor.childNodes).replace(/﻿/g, "");
}

function serializeNodes(nodes: NodeListOf<ChildNode>) {
    let result = "";
    nodes.forEach((node) => {
        if (node.nodeType === Node.TEXT_NODE) {
            result += node.textContent || "";
            return;
        }
        if (!(node instanceof HTMLElement)) return;
        const marker = node.dataset.agentToken;
        if (marker) result += marker;
        else if (node.tagName === "BR") result += "\n";
        else {
            if (["DIV", "P"].includes(node.tagName) && result && !result.endsWith("\n")) result += "\n";
            result += serializeNodes(node.childNodes);
        }
    });
    return result;
}
