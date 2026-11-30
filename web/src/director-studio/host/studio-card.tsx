import { memo, useMemo } from "react";
import { ArrowUpRight, Box } from "lucide-react";
import type { CanvasNodeContext } from "@/types/canvas-plugin";
import type { Scene } from "../lib/desk-messages";
import type { DirectorObjectKind, DirectorTransform } from "../studio/editor/schema/directorProject";
import { studioSky, usesStudioSky } from "../studio/editor/schema/studioAppearance";

type Position = DirectorTransform["position"];
type Mark = { id: string; kind: DirectorObjectKind; position: Position; color?: string; target?: Position };
type Point = [number, number];
const gridSteps = [0, 1, 2, 3, 4, 5, 6];
const projectPoint = ([x, y, z]: Position): Point => [x - z, (x + z) * 0.48 - y * 1.3];
const hexColor = (value: unknown) => typeof value === "string" && /^#(?:[\da-f]{3}|[\da-f]{6})$/i.test(value) ? value : undefined;
const isPosition = (value: unknown): value is Position => Array.isArray(value) && value.length === 3 && value.every(Number.isFinite);

function getStage(data: unknown) {
    const project = (data as Scene | undefined)?.project;
    const saved = project?.version === 1 && Array.isArray(project.objects) && Array.isArray(project.cameras);
    const marks: Mark[] = [];
    let actors = 0;
    let props = 0;
    let cameras = 0;
    if (saved) {
        const hiddenCameras = new Set<string>();
        for (const object of project.objects) {
            if (!object?.visible) {
                if (object?.kind === "camera" && object.linkedCameraId) hiddenCameras.add(object.linkedCameraId);
                continue;
            }
            if (object.kind === "camera" || object.kind === "panorama" || !isPosition(object.transform?.position)) continue;
            marks.push({ id: `object:${object.id}`, kind: object.kind, position: object.transform.position, color: hexColor(object.color) });
            if (object.kind === "character") actors++;
            if (object.kind === "prop") props++;
        }
        for (const camera of project.cameras) {
            if (!isPosition(camera?.transform?.position) || hiddenCameras.has(camera.id)) continue;
            marks.push({ id: `camera:${camera.id}`, kind: "camera", position: camera.transform.position, target: isPosition(camera.target) ? camera.target : undefined });
            cameras++;
        }
    }

    const ground = Number.isFinite(project?.scene?.groundHeight) ? project?.scene.groundHeight ?? 0 : 0;
    let left = -3, right = 3, near = -3, far = 3;
    for (const { position: [x, , z] } of marks) {
        left = Math.min(left, x - 1);
        right = Math.max(right, x + 1);
        near = Math.min(near, z - 1);
        far = Math.max(far, z + 1);
    }
    const corners: Position[] = [[left, ground, near], [right, ground, near], [right, ground, far], [left, ground, far]];
    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
    for (const position of [...corners, ...marks.map((mark) => mark.position)]) {
        const [x, y] = projectPoint(position);
        minX = Math.min(minX, x);
        maxX = Math.max(maxX, x);
        minY = Math.min(minY, y);
        maxY = Math.max(maxY, y);
    }
    const scale = Math.min(270 / (maxX - minX), 151 / (maxY - minY));
    const plot = (position: Position): Point => {
        const [x, y] = projectPoint(position);
        return [160 + (x - (minX + maxX) / 2) * scale, 109 + (y - (minY + maxY) / 2) * scale];
    };
    const grid = gridSteps.flatMap((step) => {
        const x = left + (right - left) * step / 6;
        const z = near + (far - near) * step / 6;
        return [[plot([x, ground, near]), plot([x, ground, far])], [plot([left, ground, z]), plot([right, ground, z])]];
    });
    const points = marks.map((mark) => ({ ...mark, point: plot(mark.position), foot: plot([mark.position[0], ground, mark.position[2]]), aim: mark.target && plot(mark.target) }));
    points.sort((a, b) => a.foot[1] - b.foot[1]);
    const background = !project?.scene || usesStudioSky(project.scene) ? studioSky : hexColor(project.scene.backgroundColor);
    return { saved, actors, props, cameras, grid, corners: corners.map(plot), points, background };
}

const StagePreview = memo(function StagePreview({ stage, theme }: { stage: ReturnType<typeof getStage>; theme: CanvasNodeContext["theme"] }) {
    return <div className="relative min-h-0 flex-1 overflow-hidden rounded-xl border" style={{ borderColor: theme.node.stroke, background: stage.background ? `color-mix(in srgb, ${stage.background} 12%, ${theme.canvas.background})` : theme.canvas.background }}>
        <div className="absolute left-2.5 top-2 z-10 flex items-center gap-1.5 text-xs font-medium" style={{ color: theme.node.text }}>
            <Box size={14} aria-hidden />场景预览
        </div>
        <svg aria-hidden="true" viewBox="0 0 320 210" className="absolute inset-0 size-full pt-5">
            <polygon points={stage.corners.map((point) => point.join(",")).join(" ")} fill={theme.node.panel} stroke={theme.node.stroke} />
            {stage.grid.map(([[x1, y1], [x2, y2]], index) => <line key={index} x1={x1} y1={y1} x2={x2} y2={y2} stroke={theme.node.stroke} />)}
            {stage.points.map(({ id, kind, color, point: [x, y], foot, aim }) => {
                const ink = color || theme.node.text;
                return <g key={id} transform={`translate(${x} ${y})`}>
                    {Math.abs(foot[1] - y) > 3 && <path d={`M0 0 V${foot[1] - y}`} stroke={theme.node.faint} strokeDasharray="2 3" />}
                    {aim && <path d={`M0 0 L${aim[0] - x} ${aim[1] - y}`} stroke={theme.node.faint} strokeDasharray="4 4" />}
                    {kind === "character" ? <g fill={ink} stroke={theme.node.panel} strokeWidth="1.4">
                        <circle cx="0" cy="-25" r="5" />
                        <path d="M-6 -19 H6 Q9 -19 9 -15 V-9 H5 V0 H-5 V-9 H-9 V-15 Q-9 -19 -6 -19Z" />
                    </g> : kind === "camera" ? <g fill={theme.node.text} stroke={theme.node.panel} strokeWidth="1.4" strokeLinejoin="round">
                        <path d="M4 -3 L12 -7 V7 L4 3Z" /><rect x="-11" y="-7" width="16" height="14" rx="3" />
                    </g> : kind === "scene" ? <g stroke={ink} strokeWidth="1.5" strokeLinejoin="round">
                        <path d="M-16 -2 L0 -10 L16 -2 L0 6Z" fill={theme.node.panel} />
                        <path d="M-16 -2 V-18 L0 -26 L16 -18 V-2 M0 -26 V-10" fill="none" />
                    </g> : <g fill={ink} stroke={theme.node.panel} strokeWidth="1.2" strokeLinejoin="round">
                        <path d="M-11 -17 L0 -23 L11 -17 V-5 L0 1 L-11 -5Z" /><path d="M-11 -17 L0 -11 L11 -17 M0 -11 V1" fill="none" />
                    </g>}
                </g>;
            })}
        </svg>
    </div>;
});

export function StudioCard({ ctx }: { ctx: CanvasNodeContext }) {
    const { theme, node } = ctx;
    const data = node.metadata?.pluginScene?.data;
    const stage = useMemo(() => getStage(data), [data]);
    const summary = stage.saved ? `${stage.actors} 角色 · ${stage.props} 道具 · ${stage.cameras} 机位` : "尚未保存场景";
    return <div className="flex size-full cursor-grab flex-col gap-1.5 p-2.5 active:cursor-grabbing" style={{ background: theme.node.panel }}>
        <StagePreview stage={stage} theme={theme} />
        <div className="flex min-w-0 items-center justify-between gap-1.5 pl-1">
            <span className="min-w-0 truncate text-xs" style={{ color: theme.node.muted }} title={summary}>{summary}</span>
            <button type="button" className="flex min-h-11 shrink-0 cursor-pointer items-center gap-1 rounded-lg px-2 text-sm font-medium focus-visible:outline-2 focus-visible:-outline-offset-2 hover:bg-foreground/5 active:bg-foreground/10" style={{ color: theme.node.text, outlineColor: theme.node.activeStroke }}
                onPointerDown={(event) => event.stopPropagation()} onMouseDown={(event) => event.stopPropagation()}
                onKeyDown={(event) => { if (event.code === "Space") event.stopPropagation(); }} onKeyUp={(event) => { if (event.code === "Space") event.stopPropagation(); }}
                onClick={(event) => { event.stopPropagation(); ctx.openPanel(); }}>
                打开导演台<ArrowUpRight size={14} aria-hidden />
            </button>
        </div>
    </div>;
}
