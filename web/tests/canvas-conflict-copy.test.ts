import { expect, test } from "bun:test";
import type { CanvasProject } from "../src/stores/canvas/use-canvas-store";

globalThis.localStorage = { getItem: () => null } as Storage;
const { addCanvasConflictCopy, snapshotCanvasConflictCopy } = await import("../src/lib/canvas/canvas-conflict-copy");

test("conflict copy keeps the server projects and copies local edits", () => {
    const server = { id: "original", title: "服务器版本", folderId: null } as CanvasProject;
    const local = { ...server, id: "copy", title: "本地版本（副本）", nodes: [{ id: "local-node" }] } as CanvasProject;
    const deletedProjects = [{ id: "deleted", deletedAt: "2026-01-01" }];
    const result = addCanvasConflictCopy({ version: 0, state: { projects: [server], folders: [], deletedProjects } }, local);
    expect(result.payload.state.projects).toHaveLength(2);
    expect(result.payload.state.projects[1]).toEqual(server);
    expect(result.payload.state.projects[0]).toEqual(local);
    expect(result.alreadyExists).toBe(false);
    expect(result.payload.state.deletedProjects).toEqual(deletedProjects);
});

test("retry adopts the identical copy and rejects a conflicting identifier", () => {
    const copy = { id: "copy", title: "本地", folderId: null, nodes: [] } as unknown as CanvasProject;
    const latest = { version: 0, state: { projects: [copy], folders: [], deletedProjects: [] } };
    expect(addCanvasConflictCopy(latest, copy).alreadyExists).toBe(true);
    expect(() => addCanvasConflictCopy(latest, { ...copy, title: "不同内容" })).toThrow();
});

test("conflict copy refuses invalid server data", () => {
    expect(() => addCanvasConflictCopy({ version: 9, state: { projects: [] } }, { title: "本地" } as CanvasProject)).toThrow();
});

test("copy retains media but cannot resume the original canvas's running jobs", () => {
    const project = { id: "origin", title: "画布", nodes: [
        { id: "video", type: "video", metadata: { status: "loading", videoTaskId: "paid", videoTaskProvider: "openai" } },
        { id: "image", type: "image", metadata: { status: "success", storageKey: "image:saved", generationTask: { requestId: "pending" } } },
    ] } as CanvasProject;
    const copy = snapshotCanvasConflictCopy(project, "copy", "now");
    expect(copy.nodes[0].metadata?.status).toBe("error");
    expect(copy.nodes[0].metadata?.videoTaskId).toBeUndefined();
    expect(copy.nodes[1].metadata?.storageKey).toBe("image:saved");
    expect(copy.nodes[1].metadata?.generationTask).toBeUndefined();
    expect(project.nodes[0].metadata?.videoTaskId).toBe("paid");
});
