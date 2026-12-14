import type { BackgroundAsset } from "@/stores/use-asset-store";

const scenes = [
    {
        id: "lake-como", title: "科莫湖 · 湖景露台", bytes: 568016,
        tags: ["户外", "沙发", "茶几", "意大利", "露台", "休闲椅", "欧洲系列"],
        placement: "沿石栏平行摆放，留出左侧橄榄树和远处湖景。",
    },
    {
        id: "mallorca", title: "马略卡 · 泳池庭院", bytes: 717988,
        tags: ["户外", "躺椅", "边几", "西班牙", "地中海", "泳池", "庭院", "欧洲系列"],
        placement: "摆在泳池前方的石材地面，顺着池沿排列，保留左侧树影。",
    },
    {
        id: "paris", title: "巴黎 · 法式客厅", bytes: 356166,
        tags: ["室内", "沙发", "单椅", "法国", "法式", "客厅", "茶几", "欧洲系列"],
        placement: "对齐护墙板中轴，保留左窗投在鱼骨拼地板上的光影。",
    },
    {
        id: "copenhagen", title: "哥本哈根 · 原木餐厅", bytes: 440894,
        tags: ["室内", "餐桌", "餐椅", "丹麦", "北欧", "餐厅", "欧洲系列"],
        placement: "以吊灯正下方为中心摆放，留出左侧通道，光线从右侧落地窗进入。",
    },
];

export const backgroundPresets: BackgroundAsset[] = scenes.map(({ id, bytes, ...scene }) => {
    const url = `/backgrounds/${id}.jpg`;
    return {
        ...scene, id: `background:${id}`, kind: "background", builtIn: true, source: "欧洲系列",
        coverUrl: url, createdAt: "", updatedAt: "",
        data: { dataUrl: url, width: 1536, height: 1024, bytes, mimeType: "image/jpeg" },
    };
});

export const backgroundTagOptions = [...new Set(scenes.flatMap((scene) => scene.tags))].map((value) => ({ value, label: value }));

const backgroundInstruction = "仅参考这张图的空间、透视和光线。将产品图中的家具放入场景，保持原有造型与比例。材质和颜色按产品图或指定色样呈现。匹配真实尺度，补足家具落地处的接触阴影。";

export function formatBackgroundPromptBlock(label: string, title: string, placement?: string) {
    return [
        `【背景参考图｜${label}｜${title}】`,
        backgroundInstruction,
        placement && `摆放建议：${placement.replace(/\s*\n\s*/g, " ")}`,
    ].filter(Boolean).join("\n");
}

// 只更新自动生成的素材标记，保留用户正文中的图片编号。
export function syncBackgroundPrompt<T>(prompt: string, previous: T[], next: T[], label: (index: number) => string) {
    if (next.length > previous.length || !prompt.includes("【背景参考图｜")) return prompt;
    const newLabels = new Map(previous.map((item, index) => {
        const position = next.indexOf(item);
        return [label(index), position < 0 ? undefined : label(position)] as const;
    }));
    return prompt.split("\n\n").flatMap((block) => {
        const match = /^【(背景参考图|配色约束|材质约束)｜([^｜\n]+)｜/.exec(block);
        if (!match) return [block];
        const [, kind, oldLabel] = match;
        const current = newLabels.get(oldLabel);
        if (current) {
            const header = block.replace(match[0], `【${kind}｜${current}｜`);
            return [kind === "配色约束" ? header.replaceAll(`\n${oldLabel}的 C`, `\n${current}的 C`) : header];
        }
        if (kind !== "背景参考图" || next.length === previous.length || !newLabels.has(oldLabel)) return [block];
        const [, instruction, ...rest] = block.split("\n");
        if (instruction !== backgroundInstruction) return [block];
        if (rest[0]?.startsWith("摆放建议：")) rest.shift();
        return rest.length ? [rest.join("\n")] : [];
    }).join("\n\n");
}
