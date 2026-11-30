import { getActiveWorkspace } from "@/lib/workspace";

export type WorkspaceDomain = "canvas" | "canvas-templates" | "assets" | "image-workbench" | "video-workbench" | "create-workbench" | "agent-sessions";
type StoredDomain<T> = { payload: T | null; revision: number; updatedAt: string | null; updatedBy: string | null; restoredAt?: string | null };
type ConflictDetail = { domain: WorkspaceDomain; workspaceId: string; payload: unknown; revision: number; restoredAt?: string | null };
export type WorkspaceDataCommit = { workspaceId: string; domain: WorkspaceDomain; revision: number; updatedAt: string | null };

const revisions = new Map<string, number>();
const restoredAtByKey = new Map<string, string | null>();
const writes = new Map<string, Promise<WorkspaceDataCommit>>();
const failedWrites = new Map<string, { domain: WorkspaceDomain; payload: unknown }>();
const errors = new Map<string, { message: string; mode: "read" | "write" | "conflict" }>();
const listeners = new Set<() => void>();
let errorSnapshot: { key: string; message: string; mode: "read" | "write" | "conflict" } | null = null;

export function getWorkspaceDataError() {
    return errorSnapshot?.key.startsWith(`${getActiveWorkspace()?.id}:`) ? errorSnapshot : null;
}
export function subscribeWorkspaceDataError(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; }
export function retryWorkspaceData() {
    if (!errorSnapshot) return;
    const failed = failedWrites.get(errorSnapshot.key);
    if (!failed) return window.location.reload();
    if (errorSnapshot.key !== `${getActiveWorkspace()?.id}:${failed.domain}`) return window.location.reload();
    void saveWorkspaceData(failed.domain, failed.payload).catch(() => undefined);
}
function setWorkspaceError(key: string, message: string, mode: "read" | "write" | "conflict") {
    errors.set(key, { message, mode });
    errorSnapshot = { key, message, mode };
    listeners.forEach((listener) => listener());
}
function clearWorkspaceError(key: string) {
    errors.delete(key);
    failedWrites.delete(key);
    const latest = [...errors].at(-1);
    errorSnapshot = latest ? { key: latest[0], ...latest[1] } : null;
    listeners.forEach((listener) => listener());
}

export async function loadWorkspaceData<T>(domain: WorkspaceDomain, options: { reportError?: boolean } = {}): Promise<T | null> {
    const workspaceId = getActiveWorkspace()?.id;
    return workspaceId ? loadWorkspaceDataFor<T>(domain, workspaceId, options.reportError) : null;
}

/** Verify a commit without advancing the editor's optimistic revision. */
export async function readWorkspaceDataReceipt<T>(domain: WorkspaceDomain, workspaceId: string, signal?: AbortSignal) {
    if (getActiveWorkspace()?.id !== workspaceId) throw new Error("工作区已切换，无法核对保存结果");
    const response = await fetch(`/api/data/${encodeURIComponent(domain)}`, { headers: { "x-infinite-canvas-workspace": workspaceId }, cache: "no-store", signal });
    if (!response.ok) throw new Error("无法核对服务器保存结果");
    const data = await response.json() as StoredDomain<T>;
    signal?.throwIfAborted();
    if (getActiveWorkspace()?.id !== workspaceId || !data || !Number.isSafeInteger(data.revision) || data.revision < 0) throw new Error("工作区保存回执无效");
    return { payload: data.payload, restoredAt: data.restoredAt || null, commit: { workspaceId, domain, revision: data.revision, updatedAt: data.updatedAt } };
}

async function loadWorkspaceDataFor<T>(domain: WorkspaceDomain, workspaceId: string, reportError = true): Promise<T | null> {
    const key = `${workspaceId}:${domain}`;
    try {
        const response = await fetch(`/api/data/${encodeURIComponent(domain)}`, { headers: { "x-infinite-canvas-workspace": workspaceId } });
        if (!response.ok) throw new Error((await response.json().catch(() => ({})) as { error?: string }).error || "无法读取工作区数据");
        const data = await response.json() as StoredDomain<T>;
        revisions.set(key, data.revision);
        restoredAtByKey.set(key, data.restoredAt || null);
        if (!failedWrites.has(key) && errors.get(key)?.mode !== "conflict") clearWorkspaceError(key);
        return data.payload;
    } catch (error) {
        if (reportError) setWorkspaceError(key, error instanceof Error ? error.message : "无法读取工作区数据", "read");
        throw error;
    }
}

export function saveWorkspaceData(domain: WorkspaceDomain, payload: unknown, options: { retryable?: boolean; reconcileLostResponse?: boolean } = {}) {
    const workspace = getActiveWorkspace();
    if (!workspace) return Promise.reject(new Error("未选择工作区，数据未保存"));
    const workspaceId = workspace.id;
    // 只读工作区不接受写入，忽略自动保存，避免每次视口或面板变化都触发 403 提示。
    if (workspace.role === "viewer") return Promise.resolve({ workspaceId, domain, revision: revisions.get(`${workspaceId}:${domain}`) || 0, updatedAt: null });
    const key = `${workspaceId}:${domain}`;
    const previous = writes.get(key) || Promise.resolve();
    const write = previous.catch(() => undefined).then(async () => {
        if (errors.get(key)?.mode === "conflict") {
            const conflict = new Error("工作区数据发生冲突，请刷新后处理") as Error & { code?: string };
            conflict.code = "conflict";
            throw conflict;
        }
        if (!revisions.has(key)) await loadWorkspaceDataFor(domain, workspaceId);
        const baseRevision = revisions.get(key) || 0;
        const restoredAt = restoredAtByKey.get(key) || null;
        const body = JSON.stringify({ revision: baseRevision, payload });
        let response: Response;
        let data: StoredDomain<unknown> & { error?: string };
        try {
            response = await fetch(`/api/data/${encodeURIComponent(domain)}`, {
                method: "PUT",
                headers: { "content-type": "application/json", "x-infinite-canvas-workspace": workspaceId },
                body,
            });
            data = await response.json().catch(() => ({}));
            if (response.ok && !Number.isSafeInteger(data?.revision)) throw new Error("工作区保存回执无效");
        } catch (error) {
            if (options.reconcileLostResponse) {
                // Check the exact payload while this write still owns the queue.
                const receipt = await readWorkspaceDataReceipt(domain, workspaceId).catch(() => null);
                if (receipt && receipt.commit.revision > baseRevision && revisions.get(key) === baseRevision
                    && receipt.restoredAt === restoredAt && (restoredAtByKey.get(key) || null) === restoredAt
                    && JSON.stringify({ revision: baseRevision, payload: receipt.payload }) === body) {
                    revisions.set(key, receipt.commit.revision);
                    clearWorkspaceError(key);
                    return receipt.commit;
                }
            }
            throw error;
        }
        if (response.status === 409) {
            revisions.set(key, data.revision);
            window.dispatchEvent(new CustomEvent<ConflictDetail>("infinite-canvas:workspace-conflict", { detail: { domain, workspaceId, payload: data.payload, revision: data.revision, restoredAt: data.restoredAt || null } }));
            // The modal compares against the pre-conflict value; only then adopt the server value.
            restoredAtByKey.set(key, data.restoredAt || null);
            const conflict = new Error(data.error || "工作区数据发生冲突") as Error & { code?: string };
            conflict.code = "conflict";
            throw conflict;
        }
        if (!response.ok) throw new Error(data.error || "工作区数据保存失败");
        revisions.set(key, data.revision);
        clearWorkspaceError(key);
        return { workspaceId, domain, revision: data.revision, updatedAt: data.updatedAt || null };
    }).catch((error) => {
        const conflict = (error as { code?: string })?.code === "conflict";
        if (conflict) failedWrites.delete(key);
        else if (options.retryable !== false) failedWrites.set(key, { domain, payload });
        // Explicit commands keep their draft and retry UI in the caller; conflicts still need global handling.
        if (conflict || options.retryable !== false) setWorkspaceError(key, error instanceof Error ? error.message : "工作区数据保存失败", conflict ? "conflict" : "write");
        throw error;
    });
    writes.set(key, write);
    return write;
}

/** 等待 store 本次已排队的保存，保留失败结果，不能把返回本地 ID 当作已提交。 */
export async function waitForWorkspaceDataSave(domain: WorkspaceDomain, workspaceId: string): Promise<WorkspaceDataCommit> {
    if (getActiveWorkspace()?.id !== workspaceId) throw new Error("工作区已切换，无法确认保存结果");
    const write = writes.get(`${workspaceId}:${domain}`);
    if (!write) throw new Error("没有可确认的工作区保存请求");
    const commit = await write;
    return commit;
}

export function resetWorkspaceDataRevision(domain: WorkspaceDomain) {
    revisions.delete(`${getActiveWorkspace()?.id || "unselected"}:${domain}`);
}

export function getLoadedRestoredAt(domain: WorkspaceDomain, workspaceId = getActiveWorkspace()?.id) {
    if (!workspaceId) return null;
    return restoredAtByKey.get(`${workspaceId}:${domain}`) ?? null;
}

export async function saveCanvasConflictCopy(workspaceId: string, createPayload: (latest: unknown) => { payload: unknown; alreadyExists: boolean }) {
    const workspace = getActiveWorkspace();
    const key = `${workspaceId}:canvas`;
    if (!workspace || workspace.id !== workspaceId || workspace.role === "viewer" || errors.get(key)?.mode !== "conflict") throw new Error("工作区已切换或没有写入权限，无法另存画布");
    await writes.get(key)?.catch(() => undefined);
    const headers = { "x-infinite-canvas-workspace": workspaceId };
    const read = await fetch("/api/data/canvas", { headers });
    if (!read.ok) throw new Error("无法读取服务器画布，请重试");
    const latest = await read.json() as StoredDomain<unknown>;
    if (!Number.isSafeInteger(latest.revision) || latest.revision < 0) throw new Error("服务器画布版本无效");
    if ((latest.restoredAt || null) !== (restoredAtByKey.get(key) || null)) throw new Error("工作区已恢复备份，请刷新后处理");
    if (getActiveWorkspace()?.id !== workspaceId || getActiveWorkspace()?.role === "viewer") throw new Error("工作区已切换或没有写入权限，无法另存画布");
    const copy = createPayload(latest.payload);
    if (copy.alreadyExists) return;
    const response = await fetch("/api/data/canvas", {
        method: "PUT",
        headers: { ...headers, "content-type": "application/json" },
        body: JSON.stringify({ revision: latest.revision, payload: copy.payload }),
    });
    if (response.status === 409) throw new Error("服务器画布再次发生变化，请重试另存");
    if (!response.ok) throw new Error((await response.json().catch(() => ({})) as { error?: string }).error || "另存画布失败");
}
