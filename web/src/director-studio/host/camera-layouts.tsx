import { Component, useEffect, useRef, useState, type ReactNode } from "react";
import { Aperture, Check, X } from "lucide-react";
import { z } from "zod";
import type { CanvasPluginProject } from "@/types/canvas-plugin";
import { cameraLayouts, layoutResultSchema, type LayoutResult, type SceneSummary } from "../api/camera-layouts";
import { applyDirectorLayout, readDirectorScene } from "./agent-bridge";
import { DirectorApproval } from "./director-approval";

class LayoutParametersBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
    state = { failed: false };
    static getDerivedStateFromError() { return { failed: true }; }
    render() { return this.state.failed ? <p role="alert" className="text-xs">此布局的参数表单暂不可用。</p> : this.props.children; }
}

export function CameraLayouts({ project, sceneId, onClose }: { project: CanvasPluginProject; sceneId: string; onClose: () => void }) {
    const dialog = useRef<HTMLDialogElement>(null);
    const layoutSelect = useRef<HTMLSelectElement>(null);
    const entries = project.listExtensions(cameraLayouts);
    const [id, setId] = useState(() => entries.length === 1 ? entries[0].id : "");
    const [parameters, setParameters] = useState<unknown>();
    const [scene, setScene] = useState<SceneSummary>();
    const [preview, setPreview] = useState<LayoutResult>();
    const [message, setMessage] = useState("");
    const [busy, setBusy] = useState(false);
    const [appliedCount, setAppliedCount] = useState<number>();
    const entry = entries.find((item) => item.id === id);
    const Parameters = entry?.value.Parameters;

    const { nodeId, projectId, workspaceId, signal: projectSignal } = project;
    useEffect(() => {
        const element = dialog.current;
        element?.showModal();
        layoutSelect.current?.focus();
        let active = true;
        void readDirectorScene(nodeId, projectId, workspaceId).then((value) => {
            if (active) setScene(value);
        }).catch(() => {
            if (active && !projectSignal.aborted) setMessage("当前场景尚未就绪，请重新打开镜头布局。");
        });
        return () => { active = false; element?.close(); };
    }, [nodeId, projectId, workspaceId, projectSignal]);

    async function run() {
        if (!entry || busy) return;
        const signal = AbortSignal.any([project.signal, entry.signal]);
        setBusy(true);
        setMessage("");
        try {
            const current = await readDirectorScene(nodeId, projectId, workspaceId);
            setScene(current);
            if (preview) {
                if (JSON.stringify(scene) !== JSON.stringify(current)) {
                    setPreview(undefined);
                    setMessage("场景已更新，请重新预览布局。");
                    return;
                }
                const count = await applyDirectorLayout(project.nodeId, project.projectId, project.workspaceId, preview, signal);
                setPreview(undefined);
                setAppliedCount(count);
            } else {
                const result = layoutResultSchema.parse(await entry.value.generate({ scene: current, parameters: entry.value.parametersSchema.parse(parameters) }, { signal }));
                signal.throwIfAborted();
                if (result.sceneId !== sceneId) throw new Error("导演台场景已切换");
                setPreview(result);
            }
        } catch (error) {
            if (!signal.aborted) setMessage(error instanceof z.ZodError ? "请填写有效的镜头布局参数。" : "镜头布局未完成，请检查场景和目标对象。");
        } finally {
            if (!project.signal.aborted) setBusy(false);
        }
    }

    function close() {
        if (busy) return;
        dialog.current?.close();
        onClose();
    }

    return <dialog ref={dialog} aria-labelledby="director-layout-title" onKeyDown={(event) => event.stopPropagation()} onKeyUp={(event) => event.stopPropagation()} onCancel={(event) => { event.preventDefault(); close(); }}
        className="fixed inset-0 m-auto max-h-[calc(100dvh-2rem)] w-[calc(100%-2rem)] max-w-md overflow-y-auto rounded-xl border border-border bg-background p-0 text-foreground backdrop:bg-black/25">
        <header className="flex items-center justify-between gap-3 border-b border-border px-4 py-2.5 sm:px-5">
            <h2 id="director-layout-title" className="flex items-center gap-2 text-sm font-semibold"><Aperture aria-hidden size={17} />镜头布局</h2>
            <button type="button" aria-label="关闭镜头布局" disabled={busy} onClick={close} className="grid size-9 place-items-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground"><X aria-hidden size={18} /></button>
        </header>
        <div className="flex flex-col gap-4 px-4 py-4 text-sm sm:px-5">
            <label className="grid gap-1.5 text-xs font-medium">布局方式<select ref={layoutSelect} className="min-h-9 w-full appearance-none rounded-md border border-border bg-muted px-2.5 py-1.5 text-sm font-normal" value={id} disabled={busy || appliedCount !== undefined} onChange={(event) => { setId(event.target.value); setParameters(undefined); setPreview(undefined); setMessage(""); }}>
                <option value="">选择布局方式</option>{entries.map((item) => <option key={item.id} value={item.id}>{item.value.title}</option>)}
            </select></label>
            {!scene && !message && <p role="status" className="text-xs text-muted-foreground">正在读取场景…</p>}
            {scene && entry && appliedCount === undefined && <fieldset disabled={busy} className="min-w-0">
                {Parameters ? <LayoutParametersBoundary key={id}><Parameters scene={scene} value={parameters} onChange={(value) => { setParameters(value); setPreview(undefined); }} /></LayoutParametersBoundary> : <textarea aria-label="布局参数" placeholder="JSON 参数" className="min-h-16 w-full rounded-md border border-border px-2 py-1" onChange={(event) => {
                    try { setParameters(JSON.parse(event.target.value)); } catch { setParameters(undefined); }
                    setPreview(undefined);
                }} />}
            </fieldset>}
            {preview && <section aria-label="布局预览" className="space-y-2 rounded-md border border-border bg-muted px-3 py-2.5">
                <h3 className="text-xs font-semibold" role="status">将新增 {preview.shots.length} 个镜头</h3>
                <ul className="max-h-28 overflow-y-auto text-xs leading-6 text-muted-foreground">
                    {preview.shots.map((shot, index) => <li key={index} className="truncate" title={shot.name}>{shot.name}</li>)}
                </ul>
            </section>}
            {appliedCount !== undefined && <p role="status" className="flex items-center gap-2"><Check size={16} aria-hidden />已添加 {appliedCount} 个镜头。</p>}
            {message && <p role="status" className="text-xs text-muted-foreground">{message}</p>}
            <DirectorApproval nodeId={nodeId} projectId={projectId} workspaceId={workspaceId} inline />
        </div>
        <footer className="flex justify-end gap-2 border-t border-border px-4 py-3 sm:px-5">
            <button type="button" className="min-h-9 rounded-md px-3 text-sm hover:bg-muted disabled:opacity-50" disabled={busy} onClick={close}>{appliedCount === undefined ? "取消" : "完成"}</button>
            {entry && appliedCount === undefined && <button type="button" className="min-h-9 rounded-md bg-primary px-3 text-sm hover:opacity-90 disabled:opacity-50" style={{ color: "var(--primary-foreground)" }} disabled={!scene || busy} onClick={() => void run()}>{busy ? "正在处理…" : preview ? "添加镜头" : "预览布局"}</button>}
        </footer>
    </dialog>;
}
