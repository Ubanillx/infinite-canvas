import type { CanvasMaterialData, CanvasPaletteData, MaterialTintColor } from "@/types/canvas";
import { paletteRatios } from "./swatch-render";

const materialTerms = {
    fabric: "布艺", leather: "皮革", wood: "木材", stone: "石材", metal: "金属",
    matte: "哑光", soft: "柔光", satin: "缎光", brushed: "拉丝", glossy: "亮光",
    fine: "细纹", medium: "中纹", coarse: "粗纹",
};
const colorName = (color: MaterialTintColor) => [color.nameZh || color.name, color.book, color.code, color.hex].filter(Boolean).join(" · ");

export function formatCmfCompositionDirective() {
    return "所有配色与材质参考图仅用于确定成品家具表面的色彩、质感与工艺。输出一张完整、无边框、无分栏的全画幅实景照片，场景自然延伸至画面四边，画面只呈现成品家具及其环境，不附加参考图、拼贴条、色块图例或标注。";
}

export function formatPalettePromptBlock(imageLabel: string, title: string, data: CanvasPaletteData) {
    const ratios = paletteRatios(data.swatches);
    return [
        `【配色约束｜${imageLabel}｜${title}】`,
        ...data.swatches.map((swatch, i) => `${imageLabel}的 C${i + 1}：${colorName(swatch)}，占比 ${+(ratios[i] * 100).toFixed(2)}%${swatch.role ? `，应用部位：${swatch.role}` : ""}`),
        data.note && `配色备注：${data.note}`,
        "提取色块的色相、明度与比例分配，自然应用于对应家具部件表面。",
    ].filter(Boolean).join("\n");
}

export function formatMaterialPromptBlock(imageLabel: string, title: string, data: CanvasMaterialData, effectiveTint?: MaterialTintColor | null) {
    const surfaceDetails = data.category === "fabric" || data.category === "leather"
        ? "保留适用的织纹、缝线与自然褶皱。"
        : "表现自然纹理、适用的微孔或颗粒及真实光影反射。";
    return [
        `【材质约束｜${[imageLabel, title].filter(Boolean).join("｜")}】`,
        `材质：${materialTerms[data.category]}，表面：${materialTerms[data.finish]}，纹理尺度：${materialTerms[data.scale]}。`,
        data.code && `材质编号：${data.code}`,
        data.promptHint && `质感：${data.promptHint}`,
        effectiveTint && (imageLabel ? `${imageLabel}表面已按目标色 ${colorName(effectiveTint)} 调整。` : `目标色：${colorName(effectiveTint)}。`),
        surfaceDetails,
        "将材质的微观纹理、光泽与色彩连续应用于对应家具部件表面，保留真实高光、阴影与接缝过渡。",
    ].filter(Boolean).join("\n");
}
