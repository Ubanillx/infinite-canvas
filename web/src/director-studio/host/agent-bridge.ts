import { z } from "zod";

import type { CanvasPluginProject } from "@/types/canvas-plugin";
import { useAgentStore } from "@/stores/use-agent-store";
import { cameraLayouts, layoutResultSchema, sceneSummarySchema, type LayoutResult, type SceneSummary } from "../api/camera-layouts";
import type { LayoutRequest } from "../lib/desk-messages";

const summary = {
    id: "director-desk:scene-summary",
    parseInput: (value: unknown) => z.undefined().parse(value),
    parseOutput: (value: unknown) => sceneSummarySchema.parse(value),
};
const applyLayout = {
    id: "director-desk:apply-layout", write: true,
    parseInput: (value: unknown) => layoutResultSchema.parse(value),
    parseOutput: (value: unknown) => z.number().int().nonnegative().parse(value),
};
export const orbitInput = z.object({
    targetObjectId: z.string().min(1), distance: z.number().finite().positive(),
    height: z.number().finite(), count: z.number().int().positive(),
}).strict();
export type OrbitInput = z.infer<typeof orbitInput>;

type Session = { project: CanvasPluginProject; sceneId: string; token: string };
const active = new Map<string, Session>();

export function directorSessionToken(nodeId: string, projectId: string, workspaceId: string) {
    const entry = active.get(nodeId);
    return entry?.project.projectId === projectId && entry.project.workspaceId === workspaceId ? entry.token : undefined;
}

function session(nodeId: string, projectId: string, workspaceId: string) {
    const entry = active.get(nodeId);
    if (!entry || entry.project.workspaceId !== workspaceId || entry.project.projectId !== projectId || entry.project.signal.aborted) throw new Error("请先打开当前画布中的导演台节点");
    entry.project.getNode(); // Revalidate the live workspace, canvas, and node before every command.
    return entry;
}

export function bindDirectorSession(project: CanvasPluginProject, request: LayoutRequest, sceneId: string) {
    const disposeSummary = project.registerCommand(summary, async (_, signal) => {
        const value = sceneSummarySchema.parse(await request({ action: "summary" }, signal));
        if (value.sceneId !== sceneId) throw new Error("导演台场景已切换");
        return value;
    });
    const disposeLayout = project.registerCommand(applyLayout, async (value, signal) => {
        if (value.sceneId !== sceneId) throw new Error("导演台场景已切换");
        await request({ action: "apply-layout", result: value }, signal);
        return value.shots.length;
    });
    const entry = { project, sceneId, token: crypto.randomUUID() };
    active.set(project.nodeId, entry);
    return () => {
        if (active.get(project.nodeId) === entry) {
            active.delete(project.nodeId);
            const pending = useAgentStore.getState().pendingTool;
            if (pending?.name === "canvas_director_orbit" && pending.directorSessionToken === entry.token) window.dispatchEvent(new CustomEvent("canvas-director-tool-decision", { detail: { requestId: pending.requestId, decision: "reject" } }));
        }
        disposeSummary();
        disposeLayout();
    };
}

export async function readDirectorScene(nodeId: string, projectId: string, workspaceId: string): Promise<SceneSummary> {
    const entry = session(nodeId, projectId, workspaceId);
    return entry.project.executeCommand(summary, undefined);
}

export async function applyDirectorLayout(nodeId: string, projectId: string, workspaceId: string, result: LayoutResult, signal?: AbortSignal) {
    const entry = session(nodeId, projectId, workspaceId);
    if (entry.project.readOnly) throw new Error("当前工作区为只读权限");
    return entry.project.executeCommand(applyLayout, result, signal);
}

export async function directorOrbit(nodeId: string, projectId: string, workspaceId: string, input: OrbitInput & { apply?: boolean }, onBeforeApply?: () => void, signal?: AbortSignal) {
    const entry = session(nodeId, projectId, workspaceId);
    const { targetObjectId, distance, height, count, apply } = input;
    const parameters = orbitInput.parse({ targetObjectId, distance, height, count });
    if (apply && entry.project.readOnly) throw new Error("当前工作区为只读权限");
    const orbit = entry.project.listExtensions(cameraLayouts).find((item) => item.id === "director-desk:orbit");
    if (!orbit) throw new Error("环绕布局不可用");
    const activeSignal = signal ? AbortSignal.any([entry.project.signal, orbit.signal, signal]) : AbortSignal.any([entry.project.signal, orbit.signal]);
    const scene = await readDirectorScene(nodeId, projectId, workspaceId);
    const result: LayoutResult = layoutResultSchema.parse(await orbit.value.generate({ scene, parameters: orbit.value.parametersSchema.parse(parameters) }, { signal: activeSignal }));
    activeSignal.throwIfAborted();
    const current = session(nodeId, projectId, workspaceId);
    if (!apply) return { target: scene.objects.find((object) => object.id === parameters.targetObjectId)?.name, ...result };
    if (current.project.readOnly) throw new Error("当前工作区为只读权限");
    onBeforeApply?.();
    const added = await applyDirectorLayout(nodeId, projectId, workspaceId, result, activeSignal);
    return { target: scene.objects.find((object) => object.id === parameters.targetObjectId)?.name, count: added, sceneId: result.sceneId };
}
