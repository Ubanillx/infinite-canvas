import type { CanvasExtensionContribution, CanvasExtensionPoint } from "@/types/canvas-plugin";

type Registration = { pointId: string; id: string; value: unknown };
const registrations = new Map<string, { entries: Registration[]; controller: AbortController }>();

export function registerCanvasExtensions(pluginId: string, contributions: CanvasExtensionContribution[]) {
    const ids = new Set<string>();
    const entries = contributions.map(({ point, id, value }): Registration => {
        const pointId = typeof point === "string" ? point : point.id;
        const key = `${pointId}/${id}`;
        if (!pointId.includes(":") || !id.startsWith(`${pluginId}:`) || ids.has(key)) throw new Error(`插件扩展标识无效：${key}`);
        ids.add(key);
        if (typeof point !== "string") point.parse(value);
        return { pointId, id, value };
    });
    const registration = { entries, controller: new AbortController() };
    registrations.get(pluginId)?.controller.abort();
    registrations.set(pluginId, registration);
    return () => {
        registration.controller.abort();
        if (registrations.get(pluginId) === registration) registrations.delete(pluginId);
    };
}

export function listCanvasExtensions<T>(point: CanvasExtensionPoint<T>) {
    return [...registrations.values()].flatMap(({ entries, controller }) => entries.flatMap((entry) => {
        if (entry.pointId !== point.id) return [];
        try { return [{ id: entry.id, value: point.parse(entry.value), signal: controller.signal }]; }
        catch { return []; }
    }));
}
