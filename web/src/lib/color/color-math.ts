import type { ColorBook, ColorBookEntry } from "./color-books";

export type Lab = [number, number, number];
const clamp = (value: number, max: number) => Math.max(0, Math.min(max, value));

export function normalizeHex(raw: string) {
    const value = raw.trim().replace(/^#/, "").toUpperCase();
    if (/^[0-9A-F]{3}$/.test(value)) return `#${[...value].map((digit) => digit + digit).join("")}`;
    return /^[0-9A-F]{6}$/.test(value) ? `#${value}` : null;
}

export function hexToRgb(hex: string): [number, number, number] {
    const normalized = normalizeHex(hex);
    if (!normalized) throw new Error("Invalid HEX color");
    const rgb = Number.parseInt(normalized.slice(1), 16);
    return [rgb >> 16, (rgb >> 8) & 255, rgb & 255];
}

export function rgbToHex(r: number, g: number, b: number) {
    return `#${[r, g, b].map((value) => Math.round(clamp(value, 255)).toString(16).padStart(2, "0")).join("").toUpperCase()}`;
}

const delta = 6 / 29;
const linear = (v: number) => v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
const srgb = (v: number) => 255 * clamp(v <= 0.0031308 ? 12.92 * v : 1.055 * v ** (1 / 2.4) - 0.055, 1);
const labCurve = (v: number) => v > delta ** 3 ? Math.cbrt(v) : v / (3 * delta ** 2) + 4 / 29;
const xyzCurve = (v: number) => v > delta ? v ** 3 : 3 * delta ** 2 * (v - 4 / 29);

export function rgbToLab(r: number, g: number, b: number): Lab {
    r = linear(r / 255);
    g = linear(g / 255);
    b = linear(b / 255);
    const x = labCurve((0.4124564 * r + 0.3575761 * g + 0.1804375 * b) / 0.95047);
    const y = labCurve(0.2126729 * r + 0.7151522 * g + 0.0721750 * b);
    const z = labCurve((0.0193339 * r + 0.1191920 * g + 0.9503041 * b) / 1.08883);
    return [116 * y - 16, 500 * (x - y), 200 * (y - z)];
}

export function labToRgb(l: number, a: number, b: number, whitePoint: "D65" | "D50" = "D65"): [number, number, number] {
    const fy = (l + 16) / 116;
    let x = (whitePoint === "D50" ? 0.96422 : 0.95047) * xyzCurve(fy + a / 500);
    let y = xyzCurve(fy);
    let z = (whitePoint === "D50" ? 0.82521 : 1.08883) * xyzCurve(fy - b / 200);
    if (whitePoint === "D50") {
        // Bradford chromatic adaptation for Adobe ASE Lab.
        [x, y, z] = [0.9555766 * x - 0.0230393 * y + 0.0631636 * z, -0.0282895 * x + 1.0099416 * y + 0.0210077 * z, 0.0122982 * x - 0.0204830 * y + 1.3299098 * z];
    }
    return [srgb(3.2404542 * x - 1.5371385 * y - 0.4985314 * z), srgb(-0.9692660 * x + 1.8760108 * y + 0.0415560 * z), srgb(0.0556434 * x - 0.2040259 * y + 1.0572252 * z)];
}

const radians = (degrees: number) => degrees * Math.PI / 180;
const chromaWeight = (chroma: number) => Math.sqrt(chroma ** 7 / (chroma ** 7 + 25 ** 7));
const hue = (a: number, b: number) => (Math.atan2(b, a) * 180 / Math.PI + 360) % 360;

export function ciede2000([l1, a1, b1]: Lab, [l2, a2, b2]: Lab) {
    const g = 0.5 * (1 - chromaWeight((Math.hypot(a1, b1) + Math.hypot(a2, b2)) / 2));
    const c1 = Math.hypot(a1 * (1 + g), b1), c2 = Math.hypot(a2 * (1 + g), b2);
    const h1 = hue(a1 * (1 + g), b1), h2 = hue(a2 * (1 + g), b2);
    const chromatic = c1 * c2 > 0;
    let dh = chromatic ? h2 - h1 : 0;
    if (Math.abs(dh) > 180) dh -= Math.sign(dh) * 360;
    const meanH = !chromatic ? h1 + h2 : Math.abs(h1 - h2) <= 180 ? (h1 + h2) / 2 : ((h1 + h2) / 2 + 180) % 360;
    const meanC = (c1 + c2) / 2;
    const lightness = ((l1 + l2) / 2 - 50) ** 2;
    const t = 1 - 0.17 * Math.cos(radians(meanH - 30)) + 0.24 * Math.cos(radians(2 * meanH)) + 0.32 * Math.cos(radians(3 * meanH + 6)) - 0.20 * Math.cos(radians(4 * meanH - 63));
    const dl = (l2 - l1) / (1 + 0.015 * lightness / Math.sqrt(20 + lightness));
    const dc = (c2 - c1) / (1 + 0.045 * meanC);
    const dH = 2 * Math.sqrt(c1 * c2) * Math.sin(radians(dh / 2)) / (1 + 0.015 * meanC * t);
    const rotation = -2 * chromaWeight(meanC) * Math.sin(radians(60 * Math.exp(-(((meanH - 275) / 25) ** 2))));
    return Math.sqrt(dl ** 2 + dc ** 2 + dH ** 2 + rotation * dc * dH);
}

export function findNearestColor(hex: string, books: ColorBook[]) {
    const normalized = normalizeHex(hex);
    if (!normalized) return null;
    const lab = rgbToLab(...hexToRgb(normalized));
    let match: { entry: ColorBookEntry; book: ColorBook; deltaE: number } | null = null;
    for (const book of books) for (const entry of book.colors) {
        const deltaE = ciede2000(lab, rgbToLab(...hexToRgb(entry.hex)));
        if (!match || deltaE < match.deltaE) match = { entry, book, deltaE };
    }
    return match;
}

export async function loadColorCanvas(source: string, maxEdge: number) {
    const image = new Image();
    if (/^https?:/.test(source)) image.crossOrigin = "anonymous";
    image.src = source;
    await image.decode();
    const scale = Math.min(1, maxEdge / Math.max(image.naturalWidth, image.naturalHeight));
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(image.naturalWidth * scale));
    canvas.height = Math.max(1, Math.round(image.naturalHeight * scale));
    const context = canvas.getContext("2d", { willReadFrequently: true });
    if (!context) throw new Error("Canvas 2D unavailable");
    context.drawImage(image, 0, 0, canvas.width, canvas.height);
    return { canvas, context, pixels: context.getImageData(0, 0, canvas.width, canvas.height) };
}

export async function extractDominantColorsFromImage(imageSource: string, count = 4) {
    const { pixels } = await loadColorCanvas(imageSource, 96);
    const samples: Lab[] = [];
    for (let i = 0; i < pixels.data.length; i += 4) {
        if (pixels.data[i + 3] < 128) continue;
        samples.push(rgbToLab(pixels.data[i], pixels.data[i + 1], pixels.data[i + 2]));
    }
    if (!samples.length || count < 1) return [];
    let seed = 42;
    const random = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 2 ** 32;
    const distance = (p: Lab, q: Lab) => (p[0] - q[0]) ** 2 + (p[1] - q[1]) ** 2 + (p[2] - q[2]) ** 2;
    const centers = [samples[Math.floor(random() * samples.length)]];
    const distances = samples.map(() => Infinity);
    while (centers.length < count) {
        let total = 0;
        for (let i = 0; i < samples.length; i++) {
            distances[i] = Math.min(distances[i], distance(samples[i], centers[centers.length - 1]));
            total += distances[i];
        }
        if (!total) break;
        let threshold = random() * total;
        centers.push(samples[distances.findIndex((weight) => (threshold -= weight) < 0)] || samples[0]);
    }
    let sums: number[][] = [];
    for (let pass = 0; pass < 16; pass++) {
        sums = centers.map(() => [0, 0, 0, 0]);
        for (const sample of samples) {
            let best = 0, closest = Infinity;
            centers.forEach((center, index) => {
                const value = distance(center, sample);
                if (value < closest) { closest = value; best = index; }
            });
            const sum = sums[best];
            sum[0] += sample[0]; sum[1] += sample[1]; sum[2] += sample[2]; sum[3]++;
        }
        let movement = 0;
        sums.forEach(([l, a, b, n], i) => {
            if (!n) return;
            const center: Lab = [l / n, a / n, b / n];
            movement += distance(center, centers[i]);
            centers[i] = center;
        });
        if (movement < 0.01) break;
    }
    const clusters = sums.map((sum, i) => ({ hex: rgbToHex(...labToRgb(...centers[i])), pixels: sum[3] })).sort((a, b) => b.pixels - a.pixels);
    const dominant = clusters.filter(({ pixels }) => pixels >= Math.max(1, samples.length * 0.005));
    const kept = dominant.length ? dominant : clusters.slice(0, 1);
    const total = kept.reduce((sum, cluster) => sum + cluster.pixels, 0);
    return kept.map(({ hex, pixels }) => ({ hex, ratio: pixels / total }));
}
