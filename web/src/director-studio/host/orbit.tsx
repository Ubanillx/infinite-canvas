import { z } from "zod";
import type { CameraLayout } from "../api/camera-layouts";

const orbitParameters = z.object({ targetObjectId: z.string(), distance: z.number().finite().positive(), height: z.number().finite(), count: z.number().int().positive() }).strict();
type OrbitParameters = z.infer<typeof orbitParameters>;

export const orbit: CameraLayout = {
    title: "环绕目标",
    parametersSchema: orbitParameters,
    Parameters: ({ scene, value, onChange }) => {
        const parameters = { targetObjectId: "", distance: 5, height: 1.5, count: 6, ...(value as Partial<OrbitParameters>) };
        const fieldClass = "min-h-9 min-w-0 w-full rounded-md border border-border bg-muted px-2.5 py-1.5 text-sm font-normal";
        return <div className="space-y-2">
            <label className="grid gap-1.5 text-xs font-medium">目标对象<select className={`${fieldClass} appearance-none`} value={parameters.targetObjectId} onChange={(event) => onChange({ ...parameters, targetObjectId: event.target.value })}>
                <option value="">选择目标对象</option>
                {scene.objects.filter((item) => item.visible && item.focusTarget).map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
            </select></label>
            <div className="grid grid-cols-3 gap-2">{([["distance", "距离"], ["height", "高度"], ["count", "镜头数量"]] as const).map(([key, caption]) => <label key={key} className="grid min-w-0 gap-1.5 text-xs font-medium">{caption}
                <input type="number" className={fieldClass} value={Number.isNaN(parameters[key]) ? "" : parameters[key]} step={key === "count" ? 1 : "any"} min={key === "count" ? 1 : undefined} onChange={(event) => onChange({ ...parameters, [key]: event.target.valueAsNumber })} />
            </label>)}</div>
        </div>;
    },
    generate({ scene, parameters }, { signal }) {
        const options = orbitParameters.parse(parameters);
        const object = scene.objects.find((item) => item.id === options.targetObjectId && item.visible);
        if (!object?.focusTarget) throw new Error("请选择有效的目标对象");
        const target = object.focusTarget;
        return { sceneId: scene.sceneId, shots: Array.from({ length: options.count }, (_, index) => {
            signal.throwIfAborted();
            const angle = index * Math.PI * 2 / options.count;
            return {
                name: `${object.name} · 环绕 ${index + 1}`,
                position: [target[0] + Math.sin(angle) * options.distance, target[1] + options.height, target[2] + Math.cos(angle) * options.distance],
                target, fov: 50, targetObjectId: object.id,
            };
        }) };
    },
};
