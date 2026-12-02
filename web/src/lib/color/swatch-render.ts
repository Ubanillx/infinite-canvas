import type { PaletteSwatch } from "@/types/canvas";
import { hexToRgb, labToRgb, loadColorCanvas, normalizeHex, rgbToLab } from "./color-math";

export function paletteRatios(swatches: PaletteSwatch[]) {
    const weights = swatches.map(({ ratio }) => Number.isFinite(ratio) && ratio > 0 ? ratio : 1);
    const largest = weights.reduce((max, weight) => Math.max(max, weight), 1);
    const total = weights.reduce((sum, weight) => sum + weight / largest, 0);
    return weights.map((weight) => weight / largest / total);
}

const paletteCache = new WeakMap<PaletteSwatch[], string>();
export function renderPaletteReferenceImage(swatches: PaletteSwatch[]) {
    const cached = paletteCache.get(swatches);
    if (cached) return cached;
    const canvas = document.createElement("canvas");
    canvas.width = 768;
    canvas.height = 512;
    const context = canvas.getContext("2d");
    if (!context) throw new Error("Canvas 2D unavailable");
    context.fillStyle = "#FFFFFF";
    context.fillRect(0, 0, 768, 512);
    context.font = "20px sans-serif";
    context.textAlign = "center";
    const ratios = paletteRatios(swatches);
    // Use another row when 72 px blocks and 8 px gaps no longer fit in one row.
    const rows = Math.ceil(swatches.length / 9);
    const rowHeight = 464 / rows;
    for (let start = 0; start < swatches.length; start += 9) {
        const row = ratios.slice(start, start + 9);
        const height = rowHeight * 0.82;
        const total = row.reduce((sum, ratio) => sum + ratio, 0) || 1;
        const budget = 720 - 8 * (row.length - 1);
        let availableWidth = budget;
        let remainingWeight = total;
        const widths = Array<number>(row.length);
        const smallestFirst = row.map((_, i) => i).sort((a, b) => row[a] - row[b]);
        for (const i of smallestFirst) {
            const width = remainingWeight > 0 ? availableWidth * row[i] / remainingWeight : availableWidth;
            widths[i] = Math.max(72, width);
            availableWidth -= widths[i];
            remainingWeight -= row[i];
        }
        let x = 24;
        const y = 24 + (start / 9) * rowHeight;
        context.font = `${Math.min(20, rowHeight * 0.15)}px sans-serif`;
        widths.forEach((width, i) => {
            context.fillStyle = swatches[start + i].hex;
            context.fillRect(x, y, width, height);
            context.fillStyle = "#222222";
            context.fillText(`C${start + i + 1}`, x + width / 2, y + height + rowHeight * 0.15);
            x += width + 8;
        });
    }
    const url = canvas.toDataURL("image/png");
    paletteCache.set(swatches, url);
    return url;
}

const tintCache = new Map<string, Promise<string>>();
export async function tintMaterialImage(imageSource: string, targetHex: string, cacheKey?: string) {
    const hex = normalizeHex(targetHex);
    if (!hex) throw new Error("Invalid tint color");
    const key = `${cacheKey || imageSource}|${hex}`;
    const cached = tintCache.get(key);
    tintCache.delete(key);
    const result = cached || renderTint(imageSource, hex);
    tintCache.set(key, result);
    if (tintCache.size > 40) tintCache.delete(tintCache.keys().next().value!);
    try { return await result; }
    catch (error) {
        if (tintCache.get(key) === result) tintCache.delete(key);
        throw error;
    }
}

async function renderTint(source: string, hex: string) {
    const { canvas, context, pixels } = await loadColorCanvas(source, 1024);
    const data = pixels.data;
    const labs = new Float32Array(data.length / 4 * 3);
    let lightness = 0, opacity = 0;
    for (let i = 0; i < data.length; i += 4) {
        if (!data[i + 3]) continue;
        const lab = rgbToLab(data[i], data[i + 1], data[i + 2]);
        labs.set(lab, i / 4 * 3);
        lightness += lab[0] * data[i + 3];
        opacity += data[i + 3];
    }
    const mean = opacity ? lightness / opacity : 0;
    const [l, a, b] = rgbToLab(...hexToRgb(hex));
    const contrast = Math.max(0.2, Math.min(1, Math.min(l, 100 - l) / 22));
    for (let i = 0; i < data.length; i += 4) {
        if (!data[i + 3]) continue;
        const offset = i / 4 * 3;
        const tinted = labToRgb(Math.max(0, Math.min(100, l + (labs[offset] - mean) * contrast)), a + labs[offset + 1] * 0.04, b + labs[offset + 2] * 0.04);
        data.set(tinted.map(Math.round), i);
    }
    context.putImageData(pixels, 0, 0);
    return canvas.toDataURL("image/png");
}
