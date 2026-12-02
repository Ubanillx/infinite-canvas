import { nanoid } from "nanoid";
import { hexToRgb, labToRgb, normalizeHex, rgbToHex } from "./color-math";
import type { ColorBook, ColorBookEntry } from "./color-books";

const systems = new Set(["pantone-tcx", "pantone-tpg", "pantone-c", "pantone-u", "ral", "custom"]);
const text = (value: unknown) => typeof value === "string" ? value.trim() : "";
const fields = ["code", "name", "hex", "nameZh", "family"] as const;
const csvAliases: Record<string, typeof fields[number]> = { code: "code", 编号: "code", name: "name", 英文名: "name", namezh: "nameZh", 中文名: "nameZh", hex: "hex", 颜色: "hex", family: "family", 色系: "family" };
const bookTextFields = ["nameZh", "brand", "systemLabel", "substrate", "substrateZh", "applications", "applicationsZh", "description"] as const;

function readEntry(value: unknown): ColorBookEntry {
    if (!value || typeof value !== "object") throw new Error("Invalid color entry");
    const row = value as Record<string, unknown>;
    const rawCode = row.code ?? row.pantone ?? row.tcx;
    const code = text(rawCode) || (typeof rawCode === "number" ? String(rawCode) : "");
    const rgb = Array.isArray(row.rgb) ? row.rgb : typeof row.rgb === "string" ? row.rgb.trim().replace(/^rgb\((.*)\)$/i, "$1").split(/[\s,]+/)
        : row.rgb && typeof row.rgb === "object" ? ["r", "g", "b"].map((key) => (row.rgb as Record<string, unknown>)[key]) : [];
    const hex = normalizeHex(text(row.hex)) || (rgb.length === 3 && rgb.every((v) => (typeof v === "number" || Boolean(text(v))) && Number.isFinite(Number(v)) && Number(v) >= 0 && Number(v) <= 255) ? rgbToHex(Number(rgb[0]), Number(rgb[1]), Number(rgb[2])) : null);
    const name = text(row.name ?? row.title) || code || hex;
    if (!hex || !name) throw new Error("Invalid color entry");
    const lab = Array.isArray(row.lab) && row.lab.length === 3 && row.lab.every((value) => typeof value === "number" && Number.isFinite(value))
        ? [row.lab[0], row.lab[1], row.lab[2]] as [number, number, number] : undefined;
    return { code: code || name, name, hex, nameZh: text(row.nameZh) || undefined, family: text(row.family) || undefined, ...(lab ? { lab } : {}) };
}

function makeBook(name: string, colors: unknown[], source: Record<string, unknown> = {}): ColorBook {
    if (!colors.length) throw new Error("Empty color book");
    const system = text(source.system);
    const metadata = Object.fromEntries(bookTextFields.flatMap((key) => {
        const value = text(source[key]);
        return value ? [[key, value]] : [];
    }));
    return { ...metadata, id: nanoid(), name, system: systems.has(system) ? system as ColorBook["system"] : "custom", colors: colors.map(readEntry), createdAt: new Date().toISOString() };
}

export function parseColorBookJson(input: string, name = "Colors") {
    const value = JSON.parse(input.replace(/^\uFEFF/, ""));
    if (Array.isArray(value)) return makeBook(name, value);
    if (!Array.isArray(value?.colors)) throw new Error("Invalid color book JSON");
    return makeBook(text(value.name) || name, value.colors, value);
}

export function parseColorBookCsv(input: string, name = "Colors") {
    const rows: string[][] = [];
    let row: string[] = [];
    input = input.replace(/^\uFEFF/, "").trimEnd();
    const field = /(?:"((?:[^"]|"")*)"|([^",\r\n]*))([,\r\n]|$)/gy;
    let offset = 0;
    while (offset < input.length) {
        const match = field.exec(input);
        if (!match) throw new Error("Invalid color book CSV");
        row.push(match[1]?.replace(/""/g, '"') ?? match[2]);
        offset = field.lastIndex;
        if (match[3] === "," && offset < input.length) continue;
        if (match[3] === ",") row.push("");
        if (match[3] === "\r" && input[offset] === "\n") offset++;
        field.lastIndex = offset;
        if (row.some((cell) => cell.trim())) rows.push(row);
        row = [];
    }
    const headers = rows[0]?.map((cell) => csvAliases[cell.trim().toLowerCase()]);
    const keys = headers?.includes("hex") ? headers : fields;
    if (keys === headers) rows.shift();
    return makeBook(name, rows.map((cells) => Object.fromEntries(keys.flatMap((key, i) => key ? [[key, cells[i]]] : []))));
}

const bodyText = new TextDecoder("utf-16be", { fatal: true });
export function parseColorBookAse(input: ArrayBuffer, name = "Colors") {
    const view = new DataView(input);
    if (view.byteLength < 12 || view.getUint32(0) !== 0x41534546 || view.getUint16(4) !== 1) throw new Error("Invalid ASE header");
    const blocks = view.getUint32(8);
    const colors: ColorBookEntry[] = [];
    let offset = 12;
    for (let index = 0; index < blocks; index++) {
        if (offset + 6 > view.byteLength) throw new Error("Truncated ASE block header");
        const type = view.getUint16(offset);
        const size = view.getUint32(offset + 2);
        const start = offset + 6;
        offset = start + size;
        if (offset > view.byteLength) throw new Error("Truncated ASE block");
        if (type !== 1) continue;
        if (size < 12) throw new Error("Invalid ASE color block");
        const nameLength = view.getUint16(start);
        const modelOffset = start + 2 + nameLength * 2;
        if (!nameLength || modelOffset + 6 > offset || view.getUint16(modelOffset - 2) !== 0) throw new Error("Invalid ASE color name");
        const title = bodyText.decode(new Uint8Array(input, start + 2, (nameLength - 1) * 2));
        const model = String.fromCharCode(...new Uint8Array(input, modelOffset, 4));
        const channels = model === "CMYK" ? 4 : model === "GRAY" ? 1 : model === "RGB " || model === "LAB " ? 3 : 0;
        if (!channels) continue;
        if (modelOffset + 6 + channels * 4 !== offset) throw new Error("Invalid ASE color channels");
        const values = Array.from({ length: channels }, (_, i) => view.getFloat32(modelOffset + 4 + i * 4));
        if (values.some((value, i) => !Number.isFinite(value) || ((model !== "LAB " || i === 0) && (value < 0 || value > 1)))) throw new Error("Invalid ASE color value");
        const [a, b, c, k] = values;
        const hex = model === "LAB " ? rgbToHex(...labToRgb(a * 100, b, c, "D50"))
            : model === "CMYK" ? rgbToHex(...([a, b, c].map((value) => 255 * (1 - value) * (1 - k)) as [number, number, number]))
            : model === "GRAY" ? rgbToHex(a * 255, a * 255, a * 255)
            : rgbToHex(a * 255, b * 255, c * 255);
        colors.push({ code: title, name: title, hex });
    }
    return makeBook(name, colors);
}

export async function readColorBook(file: File) {
    const name = file.name.replace(/\.[^.]+$/, "");
    const ext = file.name.split(".").pop()?.toLowerCase();
    if (ext === "ase") return parseColorBookAse(await file.arrayBuffer(), name);
    if (ext === "csv") return parseColorBookCsv(await file.text(), name);
    if (ext === "json") return parseColorBookJson(await file.text(), name);
    throw new Error("Unsupported color book format");
}

export function exportColorBook(book: ColorBook, format: "json" | "csv" | "ase") {
    if (format === "json") return new Blob([JSON.stringify(book, null, 2)], { type: "application/json" });
    if (format === "csv") {
        const rows = book.colors.map((entry) => fields.map((key) => {
            const value = entry[key] || "";
            const safeValue = /^(?:[\t\r]|\s*[=+\-@])/.test(value) ? `'${value}` : value;
            return `"${safeValue.replaceAll('"', '""')}"`;
        }).join(","));
        return new Blob(["\uFEFF", [fields.join(","), ...rows].join("\r\n")], { type: "text/csv;charset=utf-8" });
    }
    const header = new DataView(new ArrayBuffer(12));
    header.setUint32(0, 0x41534546);
    header.setUint16(4, 1);
    header.setUint32(8, book.colors.length);
    const blocks = book.colors.map((entry) => {
        const source = entry.code || entry.name;
        // ASE stores a 16-bit UTF-16 length including its terminating NUL.
        const maxNameLength = 0xFFFF - 1;
        const lastUnit = source.charCodeAt(maxNameLength - 1);
        const splitsPair = source.length > maxNameLength && lastUnit >= 0xD800 && lastUnit <= 0xDBFF;
        const name = source.slice(0, splitsPair ? maxNameLength - 1 : maxNameLength).replace(/[\uD800-\uDFFF]/gu, "\uFFFD");
        const model = 8 + (name.length + 1) * 2;
        const block = new DataView(new ArrayBuffer(model + 18));
        block.setUint16(0, 1);
        block.setUint32(2, block.byteLength - 6);
        block.setUint16(6, name.length + 1);
        for (let i = 0; i < name.length; i++) block.setUint16(8 + i * 2, name.charCodeAt(i));
        block.setUint16(model - 2, 0);
        block.setUint32(model, 0x52474220);
        hexToRgb(entry.hex).forEach((channel, i) => block.setFloat32(model + 4 + i * 4, channel / 255));
        return block.buffer;
    });
    return new Blob([header.buffer, ...blocks], { type: "application/octet-stream" });
}
