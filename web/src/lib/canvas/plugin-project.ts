import { nanoid } from "nanoid";

import { getActiveWorkspace } from "@/lib/workspace";
import { listCanvasExtensions } from "@/lib/canvas/plugin-extensions";
import { readWorkspaceMediaBlob, saveMediaBlob } from "@/services/workspace-media";
import type { CanvasNodeData, CanvasNodeMetadata } from "@/types/canvas";
import type { CanvasPluginCommit, CanvasPluginProject } from "@/types/canvas-plugin";

export type PluginProjectHost = {
    workspaceId: string;
    projectId: string;
    getNode: (id: string) => CanvasNodeData | null;
    getUpstream: (id: string) => CanvasNodeData[];
    isActive: () => boolean;
    saveScene: (nodeId: string, scene: NonNullable<CanvasNodeMetadata["pluginScene"]>) => Promise<CanvasPluginCommit>;
    importMedia: (nodeId: string, files: File[], importId: string, check: () => void, signal: AbortSignal) => ReturnType<CanvasPluginProject["importMedia"]>;
};

export function openPluginProject(host: PluginProjectHost, nodeId: string, pluginId: string, signal: AbortSignal): CanvasPluginProject {
    const { workspaceId, projectId } = host;
    const commands = new Map<string, (input: unknown, active: AbortSignal) => unknown>();
    const staged = new Map<string, string>();
    const nodeType = host.getNode(nodeId)?.type;
    const inScope = (option?: AbortSignal) => option ? AbortSignal.any([signal, option]) : signal;
    function current(write = false) {
        signal.throwIfAborted();
        const workspace = getActiveWorkspace();
        const node = host.getNode(nodeId);
        if (workspace?.id !== workspaceId || !host.isActive() || !node || node.type !== nodeType) throw new Error("工作区、画布或插件节点已切换");
        if (write && workspace.role === "viewer") throw new Error("当前工作区为只读权限");
        return node;
    }
    let saving = false;

    return {
        workspaceId, projectId, nodeId, signal,
        get readOnly() { return getActiveWorkspace()?.role === "viewer"; },
        getNode: () => structuredClone(current()),
        getUpstream: () => { current(); return structuredClone(host.getUpstream(nodeId)); },
        listExtensions: (point) => { current(); return listCanvasExtensions(point); },
        registerCommand(command, run) {
            current();
            if (!command.id.startsWith(`${pluginId}:`) || commands.has(command.id)) throw new Error("插件命令标识无效或已注册");
            const controller = new AbortController();
            const handle = async (value: unknown, caller: AbortSignal) => {
                const active = AbortSignal.any([caller, controller.signal]);
                current(command.write);
                active.throwIfAborted();
                const result = await run(command.parseInput(value), active);
                active.throwIfAborted();
                current(command.write);
                return command.parseOutput(result);
            };
            commands.set(command.id, handle);
            return () => {
                controller.abort();
                if (commands.get(command.id) === handle) commands.delete(command.id);
            };
        },
        async executeCommand(command, input, option) {
            current();
            const run = commands.get(command.id);
            if (!run) throw new Error("当前插件面板未注册此命令");
            return command.parseOutput(await run(input, inScope(option)));
        },
        async readMedia(storageKey, option) {
            const node = current();
            const saved = node.metadata?.pluginScene?.attachments.some((item) => item.storageKey === storageKey);
            const upstream = host.getUpstream(nodeId).some((item) => item.type === "image" && item.metadata?.storageKey === storageKey);
            if (!/^(image|file):[A-Za-z0-9_-]+$/.test(storageKey) || !saved && !upstream) throw new Error("此媒体未被当前插件节点引用");
            const blob = await readWorkspaceMediaBlob(workspaceId, storageKey, inScope(option));
            current();
            return blob;
        },
        async saveScene(value, keys, files, option) {
            const node = current(true);
            if (saving) throw new Error("插件场景正在保存");
            if (!value || typeof value !== "object" || !Array.isArray(keys) || !Array.isArray(files)) throw new Error("插件场景格式无效");
            const data = JSON.parse(JSON.stringify(value));
            const requested = new Set(keys);
            if (requested.size !== keys.length || keys.some((key) => typeof key !== "string" || !key)) throw new Error("插件场景附件标识无效");
            const committed = new Map(node.metadata?.pluginScene?.attachments.map(({ slot, storageKey }) => [slot, storageKey]));
            const added = new Map(files.map(({ key, file }) => [key, file]));
            if (added.size !== files.length || files.some(({ key, file }) => !requested.has(key) || !(file instanceof Blob) || !file.size) || keys.some((key) => !added.has(key) && !committed.has(key))) throw new Error("插件场景附件不完整");

            const active = inScope(option);
            saving = true;
            try {
                const attachments = [];
                for (const slot of keys) {
                    active.throwIfAborted();
                    current(true);
                    let storageKey = committed.get(slot) || staged.get(slot);
                    if (!storageKey) {
                        const file = added.get(slot)!;
                        storageKey = `file:${nanoid()}`;
                        const mime = ["image/png", "image/jpeg", "image/webp"].includes(file.type) ? file.type : "application/octet-stream";
                        await saveMediaBlob(storageKey, file.slice(0, file.size, mime), { workspaceId, signal: active });
                        staged.set(slot, storageKey);
                    }
                    attachments.push({ slot, storageKey });
                }
                active.throwIfAborted();
                current(true);
                const commit = await host.saveScene(nodeId, { data, attachments });
                staged.clear();
                active.throwIfAborted();
                current(true);
                return commit;
            } finally {
                saving = false;
            }
        },
        async importMedia(files, importId, option) {
            const active = inScope(option);
            const check = () => { active.throwIfAborted(); current(true); };
            check();
            if (typeof importId !== "string" || !importId) throw new Error("媒体导入操作标识无效");
            if (!Array.isArray(files) || !files.length || files.some((file) => !(file instanceof File) || !file.size || !["image/png", "image/jpeg", "image/webp", "video/mp4", "video/webm"].includes(file.type.split(";")[0]))) throw new Error("仅支持导入有效的截图或视频");
            const commit = await host.importMedia(nodeId, files, importId, check, active);
            check();
            return commit;
        },
    };
}
