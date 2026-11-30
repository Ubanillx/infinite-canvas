import localforage from "localforage";

import { getActiveWorkspace } from "@/lib/workspace";
import type { PluginStorage } from "@/types/canvas-plugin";

// Lightweight canvas event bus for communication between nodes and plugins.
type Handler = (payload: unknown) => void;
const handlers = new Map<string, Set<Handler>>();

export function emitCanvasEvent(event: string, payload?: unknown) {
    handlers.get(event)?.forEach((handler) => {
        try {
            handler(payload);
        } catch (error) {
            console.error(`[canvas-event] handler for "${event}" failed`, error);
        }
    });
}

export function onCanvasEvent(event: string, handler: Handler) {
    let set = handlers.get(event);
    if (!set) {
        set = new Set();
        handlers.set(event, set);
    }
    set.add(handler);
    return () => set!.delete(handler);
}

// Private plugin storage isolated by pluginId namespace.
const storage = localforage.createInstance({ name: "infinite-canvas-plugins", storeName: "workspace_data" });

export function createPluginStorage(pluginId: string): PluginStorage {
    const workspaceId = getActiveWorkspace()?.id;
    function scopedKey(key: string, write = false) {
        const workspace = getActiveWorkspace();
        if (!workspaceId || workspace?.id !== workspaceId || write && workspace.role === "viewer") throw new Error("插件数据不可访问");
        return JSON.stringify([workspaceId, pluginId, key]);
    }
    return {
        async get<T>(key: string) {
            const value = await storage.getItem<T>(scopedKey(key));
            scopedKey(key);
            return value;
        },
        set: async (key, value) => {
            await storage.setItem(scopedKey(key, true), value);
        },
        remove: async (key) => {
            await storage.removeItem(scopedKey(key, true));
        },
    };
}
