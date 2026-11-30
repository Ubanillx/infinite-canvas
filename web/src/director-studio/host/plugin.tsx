import { Component, lazy, Suspense, type ReactNode } from "react";
import { Box } from "lucide-react";
import type { CanvasNodeDefinition, CanvasPlugin } from "@/types/canvas-plugin";
import { cameraLayouts } from "../api/camera-layouts";
import { orbit } from "./orbit";
import { StudioCard } from "./studio-card";

const StudioPanel = lazy(() => import("./studio-panel"));
class StudioBoundary extends Component<{ children: ReactNode; onClose(): void }, { failed: boolean }> {
    state = { failed: false };
    static getDerivedStateFromError() { return { failed: true }; }
    render() {
        return this.state.failed ? <div className="p-6 text-sm"><p role="alert">导演台加载失败，请关闭后重试。</p><button type="button" onClick={this.props.onClose}>关闭</button></div> : this.props.children;
    }
}
const studioNode: CanvasNodeDefinition = {
    type: "director-desk:studio", title: "3D 导演台", description: "搭建 3D 场景，拍照或录制视频", icon: <Box size={16} />, defaultSize: { width: 350, height: 350 }, panelPresentation: "fullscreen",
    hidePanel: true,
    touchDrag: true,
    Content: StudioCard,
    onDoubleClick: (ctx) => { ctx.openPanel(); return true; },
    Panel: ({ ctx, onClose }) => <StudioBoundary onClose={onClose}><Suspense fallback={<div className="p-6 text-sm"><p role="status">正在打开导演台…</p><button type="button" onClick={onClose}>关闭</button></div>}><StudioPanel ctx={ctx} onClose={onClose} /></Suspense></StudioBoundary>,
};

const plugin: CanvasPlugin = { id: "director-desk", name: "3D 导演台", version: "1.0.0", description: "摆放角色、规划机位，将分镜截图和录制添加到当前画布。", nodes: [studioNode], extensions: [{ point: cameraLayouts, id: "director-desk:orbit", value: orbit }] };
export default plugin;
