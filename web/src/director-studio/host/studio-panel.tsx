import { useEffect, useRef, useState } from "react";
import type { CanvasNodeContext } from "@/types/canvas-plugin";
import type { DeskAction, LayoutRequest, Scene } from "../lib/desk-messages";
import { cameraLayouts } from "../api/camera-layouts";
import { CameraLayouts } from "./camera-layouts";
import { DirectorApproval } from "./director-approval";
import { bindDirectorSession } from "./agent-bridge";
import studioDocument from "director-studio:document";

export default function StudioPanel({ ctx, onClose }: { ctx: CanvasNodeContext; onClose: () => void }) {
    const project = ctx.project;
    const container = useRef<HTMLDivElement>(null);
    const portRef = useRef<MessagePort>(null);
    const session = useRef({ project, onClose });
    session.current = { project, onClose };
    const [request, setRequest] = useState<LayoutRequest | null>(null);
    const [error, setError] = useState("");
    const [ready, setReady] = useState(false);
    const [layoutsOpen, setLayoutsOpen] = useState(false);
    const sceneId = project ? `canvas:${project.workspaceId}:${project.projectId}:${project.nodeId}` : "";
    useEffect(() => {
        const owner = session.current.project;
        if (!owner || !container.current) return;
        const controller = new AbortController();
        const signal = AbortSignal.any([owner.signal, controller.signal]);
        const frame = document.createElement("iframe");
        frame.title = "3D 导演台";
        frame.setAttribute("sandbox", "allow-scripts allow-downloads");
        frame.style.cssText = "display:block;width:100%;height:100%;border:0";
        const channel = new MessageChannel();
        const port = channel.port1;
        portRef.current = port;
        const pending = new Map<string, (data: { ok: boolean; value: unknown }) => void>();
        let loaded = false;
        let writes = Promise.resolve();
        const requestLayout: LayoutRequest = (action, callerSignal) => new Promise((resolve, reject) => {
            const active = AbortSignal.any([signal, callerSignal]);
            active.throwIfAborted();
            const requestId = crypto.randomUUID();
            const abort = () => { pending.delete(requestId); reject(active.reason); };
            active.addEventListener("abort", abort, { once: true });
            pending.set(requestId, (data) => {
                active.removeEventListener("abort", abort);
                pending.delete(requestId);
                data.ok ? resolve(data.value) : reject(new Error("镜头布局请求失败"));
            });
            port.postMessage({ ...action, requestId, sceneId });
        });
        async function handle(message: DeskAction) {
            signal.throwIfAborted();
            switch (message.action) {
                case "load": {
                    const stored = owner!.getNode().metadata?.pluginScene as { data: Scene; attachments: Array<{ slot: string; storageKey: string }> } | undefined;
                    const files = await Promise.all((stored?.attachments || []).map(async (item) => ({ key: item.slot, file: await owner!.readMedia(item.storageKey, signal) })));
                    if (stored?.data.keys.some((key) => !files.some((item) => item.key === key))) throw new Error("场景附件缺失");
                    signal.throwIfAborted();
                    loaded = true;
                    return { scene: stored?.data || null, files, sceneId, readOnly: owner!.readOnly, hasCameraLayouts: !owner!.readOnly && owner!.listExtensions(cameraLayouts).length > 0 };
                }
                case "save": {
                    if (!loaded || owner!.readOnly) throw new Error("场景不可写");
                    writes = writes.catch(() => undefined).then(async () => { await owner!.saveScene(message.scene, message.scene.keys, message.added, signal); });
                    return writes;
                }
                case "background": {
                    const image = owner!.getUpstream().find((item) => item.type === "image" && item.metadata?.storageKey);
                    if (!image?.metadata?.storageKey) throw new Error("请连接已保存的工作区图片");
                    return { name: image.title, file: await owner!.readMedia(image.metadata.storageKey, signal) };
                }
                case "open-layouts": {
                    if (!loaded || owner!.readOnly || !owner!.listExtensions(cameraLayouts).length) throw new Error("镜头布局不可用");
                    setLayoutsOpen(true);
                    return;
                }
                case "captures":
                case "recording": {
                    if (owner!.readOnly) throw new Error("当前工作区只读");
                    const items = message.action === "recording" ? [message] : message.items;
                    writes = writes.catch(() => undefined).then(async () => {
                        for (const item of items) await owner!.importMedia([new File([item.file], item.name, { type: item.file.type })], item.importId, signal);
                    });
                    return writes;
                }
                case "close": await writes; session.current.onClose(); return;
            }
        }
        port.onmessage = async ({ data }) => {
            if (signal.aborted) return;
            if (data.ready && data.sceneId === sceneId) { setReady(true); setRequest(() => requestLayout); return; }
            if (data.requestId) { if (data.sceneId === sceneId) pending.get(data.requestId)?.(data); return; }
            try {
                const value = await handle(data);
                if (!signal.aborted) port.postMessage({ id: data.id, ok: true, value });
            } catch {
                if (!signal.aborted) {
                    if (data.action === "load") setError("场景读取失败，请关闭后重试。");
                    port.postMessage({ id: data.id, ok: false });
                }
            }
        };
        const theme = () => port.postMessage({ theme: document.documentElement.classList.contains("dark") ? "dark" : "light" });
        const appearance = new MutationObserver(theme);
        frame.onload = () => { if (!signal.aborted) { frame.contentWindow?.postMessage("director-desk:open", "*", [channel.port2]); theme(); } };
        frame.srcdoc = studioDocument;
        container.current.append(frame);
        appearance.observe(document.documentElement, { attributes: true, attributeFilter: ["class"] });
        return () => { controller.abort(); setReady(false); setRequest(null); setLayoutsOpen(false); appearance.disconnect(); port.close(); portRef.current = null; frame.onload = null; frame.remove(); };
    }, [sceneId]);
    useEffect(() => {
        if (!project || !request || !ready) return;
        return bindDirectorSession(project, request, sceneId);
    }, [project, ready, request, sceneId]);
    if (!project) return <div className="p-6 text-sm"><p role="alert">导演台宿主尚未就绪。</p><button onClick={onClose}>关闭</button></div>;
    return <div className="relative flex h-full min-h-0 w-full flex-col">
        {!ready && <div className="flex gap-3 p-3 text-sm"><span role={error ? "alert" : "status"}>{error || "正在打开导演台…"}</span><button type="button" onClick={onClose}>关闭</button></div>}
        {project.readOnly && <div className="flex items-center gap-3 px-3 py-2 text-sm">当前工作区只读，场景修改不会保存。<button onClick={onClose}>关闭</button></div>}
        <div ref={container} className="min-h-0 flex-1" />
        {request && layoutsOpen && !project.readOnly ? <CameraLayouts project={project} sceneId={sceneId} onClose={() => {
            setLayoutsOpen(false);
            portRef.current?.postMessage({ focusLayoutTrigger: true });
        }} /> : <DirectorApproval nodeId={project.nodeId} projectId={project.projectId} workspaceId={project.workspaceId} />}
    </div>;
}
