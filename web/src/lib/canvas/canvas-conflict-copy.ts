import { normalizeCanvasStorageValue, type CanvasProject } from "@/stores/canvas/use-canvas-store";
import { resetInterruptedGeneration } from "@/lib/canvas/canvas-generation-helpers";

let copyCurrent: (() => Promise<void>) | null = null;

export function registerCanvasConflictCopy(copy: () => Promise<void>) {
    copyCurrent = copy;
    return () => { if (copyCurrent === copy) copyCurrent = null; };
}

export function copyCanvasAfterConflict() {
    if (!copyCurrent) return Promise.reject(new Error("当前画布尚未加载完成"));
    return copyCurrent();
}

export function snapshotCanvasConflictCopy(project: CanvasProject, id: string, time: string): CanvasProject {
    const copy = structuredClone({ ...project, id, title: `${project.title}（副本）`, folderId: null, createdAt: time, updatedAt: time });
    copy.nodes = resetInterruptedGeneration(copy.nodes.map((node) => {
        if (node.metadata) {
            delete node.metadata.generationTask;
            delete node.metadata.videoTaskId;
            delete node.metadata.videoTaskProvider;
        }
        return node;
    }));
    return copy;
}

export function addCanvasConflictCopy(latest: unknown, copy: CanvasProject) {
    const data = normalizeCanvasStorageValue(latest);
    if (!data) throw new Error("服务器画布数据格式无效，无法另存");
    const existing = data.state.projects.find((project) => project.id === copy.id);
    if (existing) {
        if (stableJson(existing) !== stableJson(copy)) throw new Error("画布副本标识冲突，无法确认另存结果");
        return { payload: data, alreadyExists: true };
    }
    return { payload: { ...data, state: { ...data.state, projects: [copy, ...data.state.projects] } }, alreadyExists: false };
}

function stableJson(value: unknown): string {
    if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
    if (value && typeof value === "object") return `{${Object.entries(value).filter(([, item]) => item !== undefined).sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => `${JSON.stringify(key)}:${stableJson(item)}`).join(",")}}`;
    return JSON.stringify(value) ?? "null";
}
