import { Component, useCallback, useEffect, useLayoutEffect, useMemo, useState, type Dispatch, type MutableRefObject, type ReactNode, type SetStateAction } from "react";
import { Modal } from "antd";
import { useTranslation } from "react-i18next";

import { requestEdit, requestGeneration, requestImageQuestion, type AiTextMessage } from "@/services/api/image";
import { imageToDataUrl } from "@/services/image-storage";
import { requestVideoGeneration, storeGeneratedVideo } from "@/services/api/video";
import { decodeChannelModel, selectableModelsByCapability, type AiConfig, type ModelCapability } from "@/stores/use-config-store";
import { buildGenerationConfig } from "@/lib/canvas/canvas-generation-helpers";
import { buildNodeContext } from "@/lib/canvas/plugin-node-context";
import { getCanvasConnectionIndex, getCanvasNodeIndex } from "@/lib/canvas/canvas-graph-index";
import { getNodeDefinition, getNodePluginId } from "@/lib/canvas/node-registry";
import { ensurePluginsLoaded } from "@/lib/canvas/plugin-loader";
import { openPluginProject, type PluginProjectHost } from "@/lib/canvas/plugin-project";
import { getActiveWorkspace } from "@/lib/workspace";
import { canvasThemes } from "@/lib/canvas-theme";
import type { CanvasNodeToolbarItem, CanvasPluginAi, CanvasPluginHost, CanvasPluginProject } from "@/types/canvas-plugin";
import type { ReferenceImage } from "@/types/image";
import type { CanvasAgentOp } from "@/lib/canvas/canvas-agent-ops";
import type { CanvasConnection, CanvasNodeData, ViewportTransform } from "@/types/canvas";

type CanvasTheme = (typeof canvasThemes)[keyof typeof canvasThemes];

type PluginHostParams = {
    effectiveConfig: AiConfig;
    isAiConfigReady: (config: AiConfig, model: string) => boolean;
    openConfigDialog: (open: boolean) => void;
    theme: CanvasTheme;
    nodesRef: MutableRefObject<CanvasNodeData[]>;
    connectionsRef: MutableRefObject<CanvasConnection[]>;
    viewportRef: MutableRefObject<ViewportTransform>;
    setNodes: Dispatch<SetStateAction<CanvasNodeData[]>>;
    setDialogNodeId: Dispatch<SetStateAction<string | null>>;
    applyAgentOps: (ops?: CanvasAgentOp[]) => unknown;
    workspaceId: string;
    isActive: () => boolean;
};

/**
 * Plugin node host capabilities: expose host-side AI generation, canvas access, and panel controls
 * through plugin-callable host/ai objects. Loads installed remote plugins on mount and returns renderers for plugin panels and toolbars.
 */
export function usePluginHost(params: PluginHostParams) {
    const { t } = useTranslation();
    const { effectiveConfig, isAiConfigReady, openConfigDialog, theme, nodesRef, connectionsRef, viewportRef, setNodes, setDialogNodeId, applyAgentOps, workspaceId, isActive } = params;
    const closePanel = useCallback(() => setDialogNodeId(null), [setDialogNodeId]);
    const assertWrite = useCallback(() => {
        const workspace = getActiveWorkspace();
        if (!workspace || workspace.id !== workspaceId || workspace.role === "viewer" || !isActive()) throw new Error("当前画布或工作区不可写");
    }, [workspaceId, isActive]);

    // Host capabilities available to plugin nodes; methods receive nodeId and are not bound to a specific node.
    const pluginAi = useMemo<CanvasPluginAi>(() => {
        // Convert plugin reference images (data URLs or URLs) into the ReferenceImage[] expected by the host generation API.
        const toReferences = (refs?: string[]): ReferenceImage[] => (refs || []).filter(Boolean).map((src, index) => ({ id: `plugin-ref-${index}`, name: `ref-${index}.png`, type: "image/png", dataUrl: src }));
        // Open the configuration dialog and throw when AI is not configured, allowing the plugin to handle the error.
        const ensureReady = (config: AiConfig) => {
            assertWrite();
            if (!isAiConfigReady(config, config.model)) {
                openConfigDialog(true);
                throw new Error(t("canvas.plugins.aiConfigRequired"));
            }
        };
        return {
            generateImage: async (prompt, options) => {
                const config = { ...buildGenerationConfig(effectiveConfig, undefined, "image"), count: String(options?.count || 1), ...(options?.model ? { model: options.model } : {}), ...(options?.size ? { size: options.size } : {}) };
                ensureReady(config);
                const references = toReferences(options?.references);
                const items = references.length ? await requestEdit(config, prompt, references, { signal: options?.signal }) : await requestGeneration(config, prompt, { signal: options?.signal });
                const images = await Promise.all(items.map(async (item) => {
                    try {
                        return await imageToDataUrl({ dataUrl: item.dataUrl }, { signal: options?.signal });
                    } catch (error) {
                        if (options?.signal?.aborted) throw error;
                        return item.dataUrl;
                    }
                }));
                assertWrite();
                return { images };
            },
            generateVideo: async (prompt, options) => {
                const config = {
                    ...buildGenerationConfig(effectiveConfig, undefined, "video"),
                    ...(options?.model ? { model: options.model } : {}),
                    ...(options?.size ? { size: options.size } : {}),
                    ...(options?.seconds ? { videoSeconds: options.seconds } : {}),
                };
                ensureReady(config);
                const result = await requestVideoGeneration(config, prompt, toReferences(options?.references), { signal: options?.signal });
                assertWrite();
                const file = await storeGeneratedVideo(result);
                assertWrite();
                return { url: file.url, mimeType: file.mimeType, width: file.width, height: file.height, durationMs: file.durationMs };
            },
            generateText: async (prompt, options) => {
                const config = { ...buildGenerationConfig(effectiveConfig, undefined, "text"), ...(options?.model ? { model: options.model } : {}) };
                ensureReady(config);
                const messages: AiTextMessage[] = [...(options?.system ? [{ role: "system" as const, content: options.system }] : []), { role: "user" as const, content: prompt }];
                const text = await requestImageQuestion(config, messages, (delta) => options?.onDelta?.(delta), { signal: options?.signal });
                assertWrite();
                return { text };
            },
            // List configured models for a capability; labels use the model name without the channel prefix.
            listModels: (capability) => selectableModelsByCapability(effectiveConfig, capability as ModelCapability | undefined).map((value) => ({ value, label: decodeChannelModel(value)?.model || value })),
            defaultModel: (capability) => buildGenerationConfig(effectiveConfig, undefined, capability).model,
        };
    }, [assertWrite, effectiveConfig, isAiConfigReady, openConfigDialog, t]);

    const pluginHost = useMemo<CanvasPluginHost>(
        () => ({
            getNode: (id) => getCanvasNodeIndex(nodesRef.current).byId.get(id) || null,
            getNodes: () => nodesRef.current,
            getConnections: () => connectionsRef.current,
            getUpstream: (nodeId) =>
                (getCanvasConnectionIndex(connectionsRef.current).incoming.get(nodeId) || [])
                    .map((conn) => getCanvasNodeIndex(nodesRef.current).byId.get(conn.fromNodeId))
                    .filter((node): node is CanvasNodeData => Boolean(node)),
            getDownstream: (nodeId) =>
                (getCanvasConnectionIndex(connectionsRef.current).outgoing.get(nodeId) || [])
                    .map((conn) => getCanvasNodeIndex(nodesRef.current).byId.get(conn.toNodeId))
                    .filter((node): node is CanvasNodeData => Boolean(node)),
            updateNode: (nodeId, patch) => { assertWrite(); setNodes((prev) => prev.map((node) => (node.id === nodeId ? { ...node, ...patch } : node))); },
            updateMetadata: (nodeId, patch) => { assertWrite(); setNodes((prev) => prev.map((node) => (node.id === nodeId ? { ...node, metadata: { ...node.metadata, ...patch } } : node))); },
            applyOps: (ops) => { assertWrite(); applyAgentOps(ops); },
            ai: pluginAi,
            openPanel: (nodeId) => setDialogNodeId(nodeId),
            closePanel,
        }),
        [applyAgentOps, assertWrite, closePanel, connectionsRef, nodesRef, pluginAi, setDialogNodeId, setNodes],
    );

    const renderPluginPanel = useCallback(
        (panelNode: CanvasNodeData) => {
            const Panel = getNodeDefinition(panelNode.type)?.Panel;
            if (!Panel) return null;
            const ctx = buildNodeContext(pluginHost, panelNode, theme, viewportRef.current.k);
            return <Panel ctx={ctx} onClose={closePanel} />;
        },
        [closePanel, pluginHost, theme, viewportRef],
    );

    // Build the node toolbar from plugin items and a host-provided interaction/move toggle when enabled.
    const buildNodeToolbarItems = useCallback(
        (node: CanvasNodeData, scale: number): CanvasNodeToolbarItem[] => {
            const definition = getNodeDefinition(node.type);
            const custom = definition?.toolbar?.(buildNodeContext(pluginHost, node, theme, scale)) || [];
            // Show the interaction/move toggle only for nodes with content that are not forced into an interactive state.
            if (!definition?.interactionToggle || !node.metadata?.content || definition.forceInteractive?.(node)) return custom;
            const interactive = Boolean(node.metadata?.interactive);
            const toggle: CanvasNodeToolbarItem = {
                id: "node-interaction-toggle",
                title: t(interactive ? "canvas.plugins.interactiveTitle" : "canvas.plugins.movableTitle"),
                label: t(interactive ? "canvas.plugins.move" : "canvas.plugins.interact"),
                icon: interactive ? "✋" : "🖐",
                active: interactive,
                onClick: () => pluginHost.updateMetadata(node.id, { interactive: !interactive }),
            };
            return [toggle, ...custom];
        },
        [pluginHost, t, theme],
    );

    // Load installed remote plugins on startup.
    useEffect(() => {
        void ensurePluginsLoaded();
    }, []);

    return { pluginHost, renderPluginPanel, buildNodeToolbarItems, closePanel };
}

export function FullscreenPluginPanel({ node, host, projectHost, theme, onClose }: { node: CanvasNodeData; host: CanvasPluginHost; projectHost: PluginProjectHost; theme: CanvasTheme; onClose: () => void }) {
    const [project, setProject] = useState<CanvasPluginProject>();
    const definition = getNodeDefinition(node.type);
    const owner = getNodePluginId(node.type);
    const { id } = node;
    useLayoutEffect(() => {
        const controller = new AbortController();
        setProject(openPluginProject(projectHost, id, owner, controller.signal));
        return () => controller.abort();
    }, [id, owner, projectHost]);

    const Panel = definition?.Panel;
    return <Modal open centered footer={null} width="100vw" title={<span className="sr-only">{definition?.title || node.title}</span>}
        closable={false} keyboard={false} mask={{ closable: false }} onCancel={onClose}
        style={{ maxWidth: "none", margin: 0, padding: 0 }}
        styles={{
            wrapper: { padding: 0, overflow: "hidden" },
            header: { position: "absolute", margin: 0 },
            container: { height: "100dvh", padding: 0, borderRadius: 0, boxShadow: "none", background: theme.canvas.background },
            body: { height: "100dvh", overflow: "hidden", position: "relative" },
        }}>
        {Panel && project && !project.signal.aborted && <PluginPanelErrorBoundary onClose={onClose}>
            <Panel ctx={{ ...buildNodeContext(host, node, theme, 1, true), project }} onClose={onClose} />
        </PluginPanelErrorBoundary>}
    </Modal>;
}

class PluginPanelErrorBoundary extends Component<{ children: ReactNode; onClose: () => void }, { failed: boolean }> {
    state = { failed: false };
    static getDerivedStateFromError() { return { failed: true }; }
    render() {
        return this.state.failed ? <div className="space-y-3 p-6 text-foreground">
            <p role="alert">插件面板加载失败。</p>
            <button type="button" className="rounded px-2 py-1 hover:bg-muted focus-visible:outline-2" onClick={this.props.onClose}>返回画布</button>
        </div> : this.props.children;
    }
}
