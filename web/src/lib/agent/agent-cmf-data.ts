import { nanoid } from "nanoid";
import { z } from "zod";

import { defaultMaterial } from "@/constant/canvas";
import { normalizeHex } from "@/lib/color/color-math";
import type { CanvasMaterialData, CanvasPaletteData } from "@/types/canvas";

const hexSchema = z.string().transform((value, ctx) => {
    const hex = normalizeHex(value);
    if (hex) return hex;
    ctx.addIssue({ code: "custom", message: "必须是有效的 HEX 颜色" });
    return z.NEVER;
});
const tintSchema = z.object({ hex: hexSchema, code: z.string().optional(), book: z.string().optional(), name: z.string().optional(), nameZh: z.string().optional() });
const swatchSchema = tintSchema.extend({ id: z.string().trim().optional(), name: z.string().trim().min(1), ratio: z.number().finite().positive().default(1), role: z.string().optional() });
const paletteSchema = z.object({ swatches: z.array(swatchSchema).min(1), note: z.string().optional() });
const canvasPaletteSchema = paletteSchema.extend({ swatches: z.array(swatchSchema.extend({ ratio: swatchSchema.shape.ratio.catch(1) })) });
const materialSchema = z.object({
    category: z.enum(["fabric", "leather", "wood", "stone", "metal"]),
    finish: z.enum(["matte", "soft", "satin", "brushed", "glossy"]).optional(),
    scale: z.enum(["fine", "medium", "coarse"]).optional(),
    dyeable: z.boolean().optional(), followUpstreamPalette: z.boolean().optional(),
    code: z.string().optional(), promptHint: z.string().optional(), tintColor: tintSchema.nullable().optional(),
});
const materialPatchSchema = materialSchema.partial();

function parse<T>(schema: z.ZodType<T, z.ZodTypeDef, unknown>, value: unknown, field: string): T {
    const result = schema.safeParse(value);
    if (!result.success) throw new Error(`${field} 无效：${result.error.issues.map(({ path, message }) => [path.join("."), message].filter(Boolean).join(" ")).join("；")}`);
    return result.data;
}

export function normalizeAgentPalette(value: unknown, canvas = false): CanvasPaletteData {
    const palette = parse(canvas ? canvasPaletteSchema : paletteSchema, value, "palette");
    return { ...palette, swatches: palette.swatches.map((swatch) => ({ ...swatch, id: swatch.id || nanoid() })) };
}

export function readAgentMaterial(value: unknown) {
    return parse(materialSchema, value, "material");
}

export function readAgentMaterialPatch(value: unknown) {
    return parse(materialPatchSchema, value, "material");
}

export function mergeAgentMaterial(patch: z.output<typeof materialPatchSchema>, base = defaultMaterial): CanvasMaterialData {
    const { tintColor, ...fields } = patch;
    return { ...base, ...fields, tintColor: tintColor === undefined ? base.tintColor : tintColor ?? undefined };
}

export function normalizeAgentCanvasMaterial(value: unknown, existing?: CanvasMaterialData): CanvasMaterialData {
    const base = { ...defaultMaterial, ...existing };
    const schema = materialPatchSchema.extend({
        category: materialPatchSchema.shape.category.catch(base.category),
        finish: materialPatchSchema.shape.finish.catch(base.finish),
        scale: materialPatchSchema.shape.scale.catch(base.scale),
        dyeable: materialPatchSchema.shape.dyeable.catch(base.dyeable),
        followUpstreamPalette: materialPatchSchema.shape.followUpstreamPalette.catch(base.followUpstreamPalette),
        sourceAssetId: z.string().optional(),
    });
    return mergeAgentMaterial(parse(schema, value, "material"), base);
}
