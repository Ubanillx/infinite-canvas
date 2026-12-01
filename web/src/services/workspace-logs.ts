import type localforage from "localforage";

import { getActiveWorkspace } from "@/lib/workspace";
import { loadWorkspaceData, saveWorkspaceData, type WorkspaceDomain } from "@/services/workspace-data";

type LogStore = ReturnType<typeof localforage.createInstance>;

export async function readWorkspaceLogs<T extends { id: string }>(domain: WorkspaceDomain, store: LogStore, options?: { reportError?: boolean }) {
    const workspaceId = getActiveWorkspace()?.id;
    const remote = await loadWorkspaceData<{ logs: T[] }>(domain, options);
    if (remote?.logs) {
        await store.clear();
        await Promise.all(remote.logs.map((log) => store.setItem(log.id, log)));
        return remote.logs;
    }
    const local: T[] = [];
    await store.iterate<T, void>((log) => { local.push(log); });
    if (local.length && getActiveWorkspace()?.id === workspaceId) await saveWorkspaceData(domain, { logs: local }, { retryable: options?.reportError });
    return local;
}
