import type { CanvasMaterialData, CanvasPaletteData, MaterialTintColor } from "@/types/canvas";
import { paletteRatios } from "./swatch-render";

const materialTerms = {
    fabric: "布艺", leather: "皮革", wood: "木材", stone: "石材", metal: "金属",
    matte: "哑光", soft: "柔光", satin: "缎光", brushed: "拉丝", glossy: "亮光",
    fine: "细纹", medium: "中纹", coarse: "粗纹",
};
const colorName = (color: MaterialTintColor) => [color.nameZh || color.name, color.book, color.code, color.hex].filter(Boolean).join(" · ");

export function formatPalettePromptBlock(imageLabel: string, title: string, data: CanvasPaletteData) {
    const ratios = paletteRatios(data.swatches);
    return [
        `【配色约束｜${imageLabel}｜${title}】`,
        ...data.swatches.map((swatch, i) => `${imageLabel}的 C${i + 1}：${colorName(swatch)}，占比 ${+(ratios[i] * 100).toFixed(2)}%${swatch.role ? `，应用部位：${swatch.role}` : ""}`),
        data.note && `配色备注：${data.note}`,
        "仅严格参考色块的色相、明度与比例分配，严禁将色卡卡片、色块边框或编号文字渲染进最终画面。",
    ].filter(Boolean).join("\n");
}

export function formatMaterialPromptBlock(imageLabel: string, title: string, data: CanvasMaterialData, effectiveTint?: MaterialTintColor | null) {
    return [
        `【材质约束｜${[imageLabel, title].filter(Boolean).join("｜")}】`,
        `材质：${materialTerms[data.category]}，表面：${materialTerms[data.finish]}，纹理尺度：${materialTerms[data.scale]}。`,
        data.code && `材质编号：${data.code}`,
        data.promptHint && `质感：${data.promptHint}`,
        effectiveTint && (imageLabel ? `${imageLabel}中的小样已按目标色 ${colorName(effectiveTint)} 着色。` : `目标色：${colorName(effectiveTint)}。`),
        "真实保留材质纹理、高光、阴影，以及适用的织纹、缝线和褶皱。严禁将色卡、样卡边框或标签渲染进最终画面。",
    ].filter(Boolean).join("\n");
}
