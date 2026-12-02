import type { ReactNode } from "react";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { Alert, App, Button, Modal, Result } from "antd";
import { useTranslation } from "react-i18next";

import { applyServerConfig, createAppConfigSnapshot } from "@/services/config-file";
import { getServerConfigSaveStatus, loadServerConfig, retryServerConfigSave, saveServerConfig, startServerConfigAutoSave, subscribeServerConfigSaveStatus } from "@/services/server-config";
import { applyUserPreferences, getUserPreferencesSaveStatus, loadUserPreferences, retryUserPreferencesSave, setUserPreferenceDefaults, startUserPreferencesAutoSave, subscribeUserPreferencesSaveStatus } from "@/services/user-preferences";
import { getLoadedRestoredAt, getWorkspaceDataError, retryWorkspaceData, subscribeWorkspaceDataError, type WorkspaceDomain } from "@/services/workspace-data";
import { useConfigStore } from "@/stores/use-config-store";
import { usePromptSourceScheduler } from "@/hooks/use-prompt-source-scheduler";
import { useAppLoadingStore } from "@/stores/use-app-loading-store";
import { useAssetStore } from "@/stores/use-asset-store";
import { useCanvasStore } from "@/stores/canvas/use-canvas-store";
import { useIsAdmin, useSessionStore } from "@/stores/use-session-store";
import { copyCanvasAfterConflict } from "@/lib/canvas/canvas-conflict-copy";
import { getActiveWorkspace } from "@/lib/workspace";

export function ClientRootInit({ children }: { children: ReactNode }) {
    const { t } = useTranslation();
    const [attempt, setAttempt] = useState(0);
    const isAdmin = useIsAdmin();
    const { ready, error } = useServerConfigSync(attempt, isAdmin);
    const finishAppLoading = useAppLoadingStore((state) => state.finish);
    const startAppLoading = useAppLoadingStore((state) => state.start);
    const canvasHydrated = useCanvasStore((state) => state.hydrated);
    const assetsHydrated = useAssetStore((state) => state.hydrated);
    const pathname = window.location.pathname;
    const routeHydrated = (!pathname.startsWith("/canvas") || canvasHydrated) && (pathname !== "/assets" || assetsHydrated);

    useEffect(() => {
        if (error || (ready && routeHydrated)) finishAppLoading();
    }, [error, finishAppLoading, ready, routeHydrated]);

    if (error) {
        return <Result status="error" title={t("config.loadFailedTitle")} subTitle={error} extra={<Button type="primary" onClick={() => { startAppLoading(); setAttempt((value) => value + 1); }}>{t("common.retry")}</Button>} />;
    }
    if (!ready) return null;
    return <ReadyClientRoot>{children}</ReadyClientRoot>;
}

function ReadyClientRoot({ children }: { children: ReactNode }) {
    const { message } = App.useApp();
    const { t } = useTranslation();
    const isAdmin = useIsAdmin();
    const handledConfigParams = useRef(false);
    const importChannelCredentials = useConfigStore((state) => state.importChannelCredentials);
    const openConfigDialog = useConfigStore((state) => state.openConfigDialog);
    const saveError = useSyncExternalStore(subscribeServerConfigSaveStatus, getServerConfigSaveStatus).error;
    const preferenceSaveError = useSyncExternalStore(subscribeUserPreferencesSaveStatus, getUserPreferencesSaveStatus).error;
    const workspaceError = useSyncExternalStore(subscribeWorkspaceDataError, getWorkspaceDataError);
    const [conflict, setConflict] = useState<{ label: string; forceRefresh: boolean; domain?: WorkspaceDomain } | null>(null);
    const [conflictOpen, setConflictOpen] = useState(false);
    const [copying, setCopying] = useState(false);
    const canSaveCopy = conflict?.domain === "canvas" && !conflict.forceRefresh && /^\/canvas\/[^/]+/.test(window.location.pathname) && getActiveWorkspace()?.role !== "viewer";

    usePromptSourceScheduler();

    useEffect(() => {
        const onConflict = (event: Event) => {
            const detail = (event as CustomEvent<{ domain?: WorkspaceDomain; workspaceId?: string; restoredAt?: string | null }>).detail;
            if (detail?.workspaceId && detail.workspaceId !== getActiveWorkspace()?.id) return;
            const labels: Record<WorkspaceDomain, string> = { canvas: t("conflict.canvas"), "canvas-templates": t("conflict.canvasTemplates"), assets: t("conflict.assets"), "image-workbench": t("conflict.imageWorkbench"), "video-workbench": t("conflict.videoWorkbench"), "create-workbench": t("conflict.createWorkbench"), "agent-sessions": t("conflict.agentSessions") };
            const loaded = detail?.domain ? getLoadedRestoredAt(detail.domain, detail.workspaceId) : null;
            setConflict({ label: (detail?.domain && labels[detail.domain]) || t("conflict.workspaceData"), forceRefresh: Boolean(detail?.restoredAt && detail.restoredAt !== loaded), domain: detail?.domain });
            setConflictOpen(true);
        };
        window.addEventListener("infinite-canvas:workspace-conflict", onConflict);
        return () => window.removeEventListener("infinite-canvas:workspace-conflict", onConflict);
    }, [t]);

    useEffect(() => {
        if (handledConfigParams.current) return;
        const searchParams = new URLSearchParams(window.location.search);
        const baseUrl = searchParams.get("baseUrl") || searchParams.get("baseurl");
        const apiKey = searchParams.get("apiKey") || searchParams.get("apikey");
        if (!baseUrl && !apiKey) return;
        handledConfigParams.current = true;
        searchParams.delete("baseUrl");
        searchParams.delete("baseurl");
        searchParams.delete("apiKey");
        searchParams.delete("apikey");
        window.history.replaceState(null, "", `${window.location.pathname}${searchParams.size ? `?${searchParams}` : ""}${window.location.hash}`);
        if (!isAdmin) {
            message.info(t("config.adminOnly"));
            return;
        }
        const result = importChannelCredentials({ baseUrl, apiKey });
        openConfigDialog(false, "channels");
        if (result.status === "created") message.success(t("config.importedChannelCreated", { name: result.channelName }));
        else if (result.status === "updated") message.success(t("config.importedChannelUpdated", { name: result.channelName }));
        else if (result.status === "missing-base-url") message.error(t("config.importedChannelBaseUrlRequired"));
        else message.error(t("config.importedChannelBaseUrlInvalid"));
    }, [importChannelCredentials, isAdmin, message, openConfigDialog, t]);

    if (workspaceError?.mode === "read") return <Result status="error" title={t("conflict.readFailed")} subTitle={workspaceError.message} extra={<Button type="primary" onClick={retryWorkspaceData}>{t("common.retry")}</Button>} />;

    return <>
        {children}
        {saveError || preferenceSaveError || workspaceError ? <div className="fixed left-4 right-4 top-28 z-[900] flex flex-col gap-2 sm:left-1/2 sm:right-auto sm:top-20 sm:w-[28rem] sm:max-w-[calc(100vw-2rem)] sm:-translate-x-1/2">
            {saveError ? <Alert type="error" showIcon message={t("config.serverStorage.saveFailed")} description={saveError} action={<Button size="small" onClick={retryServerConfigSave}>{t("common.retry")}</Button>} /> : null}
            {preferenceSaveError ? <Alert type="error" showIcon message={t("config.personalPreferences.saveFailed")} description={preferenceSaveError} action={<Button size="small" onClick={retryUserPreferencesSave}>{t("common.retry")}</Button>} /> : null}
            {workspaceError ? <Alert type="error" showIcon message={workspaceError.mode === "conflict" ? t("conflict.dataConflict") : t("conflict.dataUnsaved")} description={workspaceError.message} action={<Button size="small" onClick={canSaveCopy ? () => setConflictOpen(true) : retryWorkspaceData}>{canSaveCopy ? t("conflict.resolve") : workspaceError.mode === "conflict" ? t("conflict.refresh") : t("common.retry")}</Button>} /> : null}
        </div> : null}
        <Modal
            open={Boolean(conflict) && conflictOpen}
            title={t("conflict.title")}
            okText={t("conflict.refreshAndLoad")}
            cancelText={t("conflict.keepLocal")}
            closable={!conflict?.forceRefresh && !copying}
            mask={{ closable: !conflict?.forceRefresh && !copying }}
            keyboard={!conflict?.forceRefresh && !copying}
            confirmLoading={copying}
            footer={(_, { OkBtn, CancelBtn }) => <>
                {canSaveCopy ? <Button loading={copying} onClick={() => {
                    setCopying(true);
                    void copyCanvasAfterConflict().catch((error) => message.error(error instanceof Error ? error.message : t("conflict.copyFailed"))).finally(() => setCopying(false));
                }}>{t("conflict.saveCopy")}</Button> : null}
                <CancelBtn /><OkBtn />
            </>}
            cancelButtonProps={conflict?.forceRefresh ? { style: { display: "none" } } : { disabled: copying }}
            onOk={() => { if (!copying) window.location.reload(); }}
            onCancel={() => setConflictOpen(false)}
        >{conflict ? <><p>{t("conflict.description", { name: conflict.label })}</p>{canSaveCopy && <p className="mt-2 text-xs text-muted-foreground">{t("conflict.copyScope")}</p>}</> : null}</Modal>
    </>;
}

function useServerConfigSync(attempt: number, isAdmin: boolean) {
    const { t } = useTranslation();
    const userId = useSessionStore((state) => state.user?.id || "");
    const [state, setState] = useState<{ ready: boolean; error: string }>({ ready: false, error: "" });
    const translationRef = useRef(t);
    translationRef.current = t;

    useEffect(() => {
        let active = true;
        let stopAutoSave: (() => void) | undefined;

        setState({ ready: false, error: "" });
        clearLegacyClientConfig();

        void (async () => {
            try {
                const serverConfig = await loadServerConfig({ force: attempt > 0, runtime: !isAdmin });
                if (!active) return;
                if (serverConfig) applyServerConfig(serverConfig);
                if (!isAdmin) {
                    if (userId) {
                        setUserPreferenceDefaults(useConfigStore.getState().config);
                        const preferences = await loadUserPreferences();
                        if (!active) return;
                        applyUserPreferences(preferences);
                        stopAutoSave = startUserPreferencesAutoSave();
                    }
                    setState({ ready: true, error: "" });
                    return;
                }
                if (!serverConfig || serverConfig.promptSources.sources.some((source) => source.builtIn)) await saveServerConfig(createAppConfigSnapshot());
                if (!active) return;
                stopAutoSave = startServerConfigAutoSave();
                setState({ ready: true, error: "" });
            } catch (reason) {
                if (!active) return;
                setState({ ready: false, error: reason instanceof Error ? reason.message : translationRef.current("config.serverStorage.loadFailed") });
            }
        })();

        return () => {
            active = false;
            stopAutoSave?.();
        };
    }, [attempt, isAdmin, userId]);

    return state;
}

function clearLegacyClientConfig() {
    try {
        window.localStorage.removeItem("infinite-canvas:ai_config_store");
        window.localStorage.removeItem("infinite-canvas:prompt_source_store_v2");
    } catch {
        // Storage may be unavailable in private or restricted browser contexts.
    }
}
