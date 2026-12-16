import { expect, test } from "bun:test";
import { parseColorBookAse, parseColorBookCsv, parseColorBookJson, exportColorBook } from "../src/lib/color/ase-parser";
import { ciede2000, extractDominantColorsFromImage, findNearestColor, hexToRgb, labToRgb, normalizeHex, rgbToHex, rgbToLab } from "../src/lib/color/color-math";
import { STANDARD_COLOR_BOOK_CATALOG, furnitureColorBook, getLoadedStandardColorBook, loadAllStandardColorBooks, loadStandardColorBook, searchColorBook } from "../src/lib/color/color-books";
import { formatCmfCompositionDirective, formatMaterialPromptBlock, formatPalettePromptBlock } from "../src/lib/color/prompt-format";
import { CanvasNodeType, type CanvasConnection, type CanvasMaterialData, type CanvasNodeData, type CanvasPaletteData } from "../src/types/canvas";

const palette: CanvasPaletteData = { swatches: [
    { id: "oat", code: "CMF-001", name: "Warm Oat", nameZh: "暖燕麦", hex: "#D7C5AA", ratio: 3, role: "沙发主体" },
    { id: "clay", code: "CMF-033", name: "Misty Clay", hex: "#AD7867", ratio: 1, role: "抱枕" },
], note: "柔和日光" };
const material: CanvasMaterialData = { category: "fabric", finish: "matte", scale: "fine", dyeable: true, code: "FB-042", promptHint: "紧密斜纹" };

const standardBooks = [
    ["standard-pantone-tcx", 2100, /^\d{2}-\d{4} TCX$/],
    ["standard-pantone-tpg", 2100, /^\d{2}-\d{4} TPG$/],
    ["standard-ral-k7", 216, /^RAL \d{4}$/],
    ["standard-pantone-c", 1846, /^[\w -]+ C$/],
    ["standard-pantone-u", 1846, /^[\w -]+ U$/],
] as const;

test("loads each standard color book on demand and shares its cached entries", async () => {
    expect(getLoadedStandardColorBook(furnitureColorBook.id)).toBe(furnitureColorBook);
    for (const [id] of standardBooks) expect(getLoadedStandardColorBook(id)).toBeUndefined();

    for (const [id, count, codeFormat] of standardBooks) {
        const [book, concurrent] = await Promise.all([loadStandardColorBook(id), loadStandardColorBook(id)]);
        if (!book) throw new Error(`Missing standard color book ${id}`);
        expect(book.colors).toHaveLength(count);
        expect(concurrent).toBe(book);
        expect(getLoadedStandardColorBook(id)).toBe(book);
        expect(STANDARD_COLOR_BOOK_CATALOG.find((meta) => meta.id === id)?.count).toBe(count);
        expect(new Set(book.colors.map((entry) => entry.code)).size).toBe(count);
        expect(book.colors.every(({ code, hex, family }) => codeFormat.test(code) && normalizeHex(hex) === hex && Boolean(family))).toBe(true);
        if (id === "standard-pantone-tcx" || id === "standard-pantone-tpg") {
            expect(book.colors.every(({ lab }) => lab?.length === 3 && lab.every(Number.isFinite))).toBe(true);
        }
    }
    expect(await loadStandardColorBook("constructor")).toBeNull();
    expect((await loadAllStandardColorBooks()).map(({ id }) => id)).toEqual([furnitureColorBook.id, ...standardBooks.map(([id]) => id)]);
});

test("keeps coated, uncoated, cotton and paper formulations distinct", async () => {
    const [tcx, tpg, , coated, uncoated] = await Promise.all(standardBooks.map(([id]) => loadStandardColorBook(id)));
    expect(searchColorBook(tcx!, "19-4052")[0]).toMatchObject({ code: "19-4052 TCX", hex: "#004C82", lab: [30.6, -4, -37] });
    expect(searchColorBook(tpg!, "19-4052")[0]).toMatchObject({ code: "19-4052 TPG", hex: "#104D8A", lab: [31.8, 0, -40] });
    expect(searchColorBook(coated!, "pantone 186 c")[0]).toMatchObject({ code: "186 C", hex: "#CC132C", lab: [44.3, 67, 40] });
    expect(searchColorBook(uncoated!, "186u")[0]).toMatchObject({ code: "186 U", hex: "#D6535E", lab: [53.7, 53, 22] });
    expect(searchColorBook(tpg!, "pantone19-4052tpg")[0]?.code).toBe("19-4052 TPG");
    expect(tcx!.colors.map(({ code }) => code.replace(/ TCX$/, "")).sort()).toEqual(tpg!.colors.map(({ code }) => code.replace(/ TPG$/, "")).sort());
});

test("ranks exact and base color codes ahead of names and HEX substrings", async () => {
    const coated = (await loadStandardColorBook("standard-pantone-c"))!;
    const uncoated = (await loadStandardColorBook("standard-pantone-u"))!;
    const results = searchColorBook(coated, "186");
    expect(results[0]?.code).toBe("186 C");
    expect(results.findIndex(({ code }) => code === "2475 C")).toBeGreaterThan(0);
    expect(searchColorBook(uncoated, "186")[0]?.code).toBe("186 U");
    expect(searchColorBook(coated, "186c")[0]?.code).toBe("186 C");
    expect(searchColorBook(coated, "#a18681")[0]?.code).toBe("2475 C");

    const custom = parseColorBookJson(JSON.stringify([
        { code: "HEX", name: "Hex match", hex: "#A18681" },
        { code: "NAME", nameZh: "186 色", hex: "#010101" },
        { code: "2186X", hex: "#020202" },
        { code: "1860", hex: "#030303" },
        { code: "186", hex: "#040404" },
        { code: "#A18681", hex: "#050505" },
    ]));
    expect(searchColorBook(custom, "186").map(({ code }) => code)).toEqual(["186", "1860", "2186X", "#A18681", "NAME", "HEX"]);
    expect(searchColorBook(custom, "#a18681").map(({ code }) => code)).toEqual(["HEX", "#A18681"]);
});

test("finds RAL 7016 by Chinese name or compact code and checks the complete bilingual catalog", async () => {
    const ral = (await loadStandardColorBook("standard-ral-k7"))!;
    expect(ral.colors.every(({ name, nameZh }) => Boolean(name && nameZh))).toBe(true);
    const anthracite = searchColorBook(ral, "炭灰", "neutral");
    expect(anthracite).toMatchObject([{ code: "RAL 7016", hex: "#373F43", name: "Anthracite grey", nameZh: "炭灰" }]);
    expect(searchColorBook(ral, " ral7016 ")).toEqual(anthracite);
    expect(searchColorBook(ral, "ral7016", "blue")).toHaveLength(0);
    for (const code of ["RAL 2017", "RAL 6039", "RAL 9012"]) expect(searchColorBook(ral, code)[0]?.code).toBe(code);
});

test.each(standardBooks.map(([id]) => [id] as const))("exports %s in JSON, CSV and ASE", async (id) => {
    const book = (await loadStandardColorBook(id))!;
    const json = parseColorBookJson(await exportColorBook(book, "json").text());
    expect(json).toMatchObject({ name: book.name, nameZh: book.nameZh, brand: book.brand, system: book.system, substrate: book.substrate, applicationsZh: book.applicationsZh });
    expect(json.id).not.toBe(book.id);
    expect(json.builtin).toBeUndefined();
    expect(json.colors).toEqual(book.colors);

    const csv = parseColorBookCsv(await exportColorBook(book, "csv").text());
    const ase = parseColorBookAse(await exportColorBook(book, "ase").arrayBuffer());
    expect(csv.colors.map(({ code, name, nameZh, hex, family }) => [code, name, nameZh, hex, family])).toEqual(book.colors.map(({ code, name, nameZh, hex, family }) => [code, name, nameZh, hex, family]));
    expect(ase.colors.map(({ code, hex }) => [code, hex])).toEqual(book.colors.map(({ code, hex }) => [code, hex]));
});

test("normalizes HEX and round-trips sRGB through Lab D65", () => {
    expect(normalizeHex(" #aBc ")).toBe("#AABBCC");
    expect(normalizeHex("#11223344")).toBeNull();
    expect(hexToRgb("#AABBCC")).toEqual([170, 187, 204]);
    expect(rgbToHex(-5, 12.7, 256)).toBe("#000DFF");
    expect(rgbToLab(255, 255, 255)[0]).toBeCloseTo(100, 4);
    expect(rgbToLab(255, 0, 0)[1]).toBeCloseTo(80.09, 2);
    for (const hex of ["#000000", "#FFFFFF", "#D7C5AA", "#304D61", "#06CCF0"]) {
        expect(rgbToHex(...labToRgb(...rgbToLab(...hexToRgb(hex))))).toBe(hex);
    }
});

test("CIEDE2000 matches published test pairs and finds the nearest book entry", () => {
    expect(ciede2000([50, 2.6772, -79.7751], [50, 0, -82.7485])).toBeCloseTo(2.0425, 4);
    expect(ciede2000([50, 3.1571, -77.2803], [50, 0, -82.7485])).toBeCloseTo(2.8615, 4);
    expect(ciede2000([50, 0, 0], [50, -1, 2])).toBeCloseTo(2.3669, 4);
    expect(furnitureColorBook.colors).toHaveLength(112);
    expect(findNearestColor("d7c5aa", [furnitureColorBook])).toMatchObject({ entry: { code: "CMF-001" }, deltaE: 0 });
    expect(findNearestColor("bad hex", [furnitureColorBook])).toBeNull();
});

test("imports JSON envelopes and community rows, plus headerless and bilingual CSV", async () => {
    const book = parseColorBookJson('{"name":"Imported","system":"pantone-tcx","colors":[{"tcx":"16-1325 TCX","title":"Clay","rgb":[170,120,90]}]}');
    expect(book).toMatchObject({ name: "Imported", system: "pantone-tcx", colors: [{ code: "16-1325 TCX", name: "Clay", hex: "#AA785A" }] });
    expect(parseColorBookJson('[{"code":"01","name":"Oak","hex":"#abc"}]').colors[0].hex).toBe("#AABBCC");
    const csv = parseColorBookCsv('\uFEFF编号,英文名,中文名,颜色,色系\r\n01,"Light, \"\"warm\"\" oak",橡木,#AABBCC,wood\r\n');
    expect(csv.colors[0]).toEqual({ code: "01", name: 'Light, "warm" oak', nameZh: "橡木", hex: "#AABBCC", family: "wood" });
    expect(parseColorBookCsv("01,Oak,#ABC").colors[0].hex).toBe("#AABBCC");
    expect(parseColorBookCsv(await exportColorBook(csv, "csv").text()).colors).toEqual(csv.colors);
    expect(parseColorBookJson(await exportColorBook(csv, "json").text()).colors).toEqual(csv.colors);
    expect(() => parseColorBookCsv('code,name,hex\n01,"unclosed,#ABC')).toThrow();
    expect(() => parseColorBookJson('[{"code":"01","hex":"no color"}]')).toThrow();
});

test("exports formula-like CSV fields as text while retaining quotes and delimiters", async () => {
    const prefixes = ["=", "+", "-", "@", "\t", "\r", "  ="];
    const colors = prefixes.map((prefix) => {
        const value = `${prefix}SUM(1,"2")`;
        return { code: value, name: value, nameZh: value, family: value, hex: "#AABBCC" };
    });
    const csv = await exportColorBook({ ...furnitureColorBook, colors }, "csv").text();
    expect(parseColorBookCsv(csv).colors).toEqual(colors.map(({ code, hex }) => ({
        code: `'${code}`, name: `'${code}`, nameZh: `'${code}`, family: `'${code}`, hex,
    })));
});

function aseFixture() {
    const models = [["RGB ", [1, 0, 0]], ["LAB ", [1, 0, 0]], ["CMYK", [1, 0, 1, 0]], ["GRAY", [0.5]]] as const;
    const parts = models.map(([model, values]) => {
        const block = new DataView(new ArrayBuffer(18 + values.length * 4));
        block.setUint16(0, 1);
        block.setUint32(2, block.byteLength - 6);
        block.setUint16(6, 2);
        block.setUint16(8, "色".charCodeAt(0));
        [...model].forEach((letter, i) => block.setUint8(12 + i, letter.charCodeAt(0)));
        values.forEach((value, i) => block.setFloat32(16 + i * 4, value));
        return block.buffer;
    });
    const header = new DataView(new ArrayBuffer(12));
    header.setUint32(0, 0x41534546);
    header.setUint16(4, 1);
    header.setUint32(8, models.length);
    return new Blob([header.buffer, ...parts]).arrayBuffer();
}

test("reads ASE RGB, Lab, CMYK and gray, and exports RGB ASE", async () => {
    const valid = await aseFixture();
    expect(parseColorBookAse(valid).colors.map(({ code, hex }) => [code, hex])).toEqual([["色", "#FF0000"], ["色", "#FFFFFF"], ["色", "#00FF00"], ["色", "#808080"]]);
    const reopened = parseColorBookAse(await exportColorBook(furnitureColorBook, "ase").arrayBuffer());
    expect(reopened.colors.map(({ code, hex }) => [code, hex])).toEqual(furnitureColorBook.colors.map(({ code, hex }) => [code, hex]));
    expect(() => parseColorBookAse(valid.slice(0, valid.byteLength - 1))).toThrow("Truncated ASE block");
    expect(() => parseColorBookAse(new ArrayBuffer(12))).toThrow("Invalid ASE header");
});

test("round-trips long ASE names without cutting a UTF-16 surrogate pair", async () => {
    const fits = `${"色".repeat(65532)}🌈`;
    const splits = `${"色".repeat(65533)}🌈`;
    const colors = [fits, splits].map((name) => ({ code: "", name, hex: "#AABBCC" }));
    const data = await exportColorBook({ ...furnitureColorBook, colors }, "ase").arrayBuffer();
    const view = new DataView(data);
    expect(view.getUint16(18)).toBe(65535);
    expect(view.getUint16(24 + view.getUint32(14))).toBe(65534);
    expect(parseColorBookAse(data).colors.map(({ code, hex }) => [code, hex])).toEqual([
        [fits, "#AABBCC"], ["色".repeat(65533), "#AABBCC"],
    ]);
});

test("formats labeled swatches, normalized weights and material constraints", () => {
    const colors = formatPalettePromptBlock("图2", "Living room", palette);
    expect(colors).toContain("图2的 C1：暖燕麦 · CMF-001 · #D7C5AA，占比 75%，应用部位：沙发主体");
    expect(colors).toContain("占比 25%");
    expect(colors).toContain("柔和日光");
    expect(colors).toContain("自然应用于对应家具部件表面");
    expect(colors).not.toMatch(/色卡卡片|色块边框|编号文字/);
    const texture = formatMaterialPromptBlock("图3", "Fabric", material, palette.swatches[0]);
    for (const term of ["图3表面已按目标色", "布艺", "哑光", "细纹", "FB-042", "紧密斜纹", "#D7C5AA", "织纹", "缝线", "褶皱"]) expect(texture).toContain(term);
    expect(texture).not.toMatch(/小样|样卡边框|标签/);
});

const originalStorage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
if (!originalStorage) Object.defineProperty(globalThis, "localStorage", { configurable: true, value: { getItem: () => null, setItem: () => {} } });
const { buildNodeGenerationContext, buildNodeGenerationInputs, hydrateNodeGenerationContext } = await import("../src/components/canvas/canvas-node-generation");
const { buildNodeMentionReferences, formatNodeCompanionText, getImageEditSource, getPanelReferences, getReferenceSelectionIds } = await import("../src/lib/canvas/canvas-resource-references");
const { createZip } = await import("../src/lib/zip");
const { readAssetPackage } = await import("../src/pages/assets/asset-transfer");
if (!originalStorage) Reflect.deleteProperty(globalThis, "localStorage");
const { imageReferenceLabel } = await import("../src/lib/image-reference-prompt");
const { extractMediaReferences } = await import("../src/server/media-references");
const { cloneCanvasTemplateContent } = await import("../src/lib/canvas/canvas-template");
const { normalizeConnection } = await import("../src/lib/canvas/canvas-node-geometry");
const node = (id: string, type: CanvasNodeType, metadata: CanvasNodeData["metadata"]): CanvasNodeData => ({ id, type, metadata, title: id, width: 260, height: 260, position: { x: 0, y: 0 } });
const edge = (fromNodeId: string, toNodeId: string): CanvasConnection => ({ id: `${fromNodeId}:${toNodeId}`, fromNodeId, toNodeId });
const baseImage = "data:image/png;base64,YmFzZQ==";

async function withColorCanvas(run: (state: { labels: string[]; changed: number[] }) => Promise<void>) {
    const labels: string[] = [];
    const changed: number[] = [];
    const fakePixels = [55, 55, 55, 255, 220, 220, 220, 255, 255, 0, 0, 0];
    const document = { createElement: () => {
        let output = "palette";
        return {
            width: 0, height: 0,
            getContext: () => ({ fillRect: () => {}, fillText: (label: string) => labels.push(label), drawImage: () => {},
                getImageData: () => ({ data: new Uint8ClampedArray(fakePixels) }),
                putImageData: ({ data }: { data: Uint8ClampedArray }) => { changed.push(...data); output = "tinted"; },
            }),
            toDataURL: () => `data:image/png;base64,${btoa(output)}`,
        };
    } };
    const browserGlobals = {
        document,
        window: { setTimeout, clearTimeout, localStorage: { getItem: () => null } },
        Image: class { naturalWidth = 3; naturalHeight = 1; async decode() {} },
    };
    const originals = Object.keys(browserGlobals).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const);
    for (const [key, value] of Object.entries(browserGlobals)) Object.defineProperty(globalThis, key, { configurable: true, value });
    const fetchOriginal = globalThis.fetch;
    globalThis.fetch = Object.assign(async (input: RequestInfo | URL) => {
        if (String(input).includes("/api/media/blob/")) return new Response(new Blob(["base"], { type: "image/png" }));
        return fetchOriginal(input);
    }, { preconnect: fetchOriginal.preconnect });
    const fileReader = Object.getOwnPropertyDescriptor(globalThis, "FileReader");
    Object.defineProperty(globalThis, "FileReader", { configurable: true, value: class {
        result = "";
        onload?: () => void;
        async readAsDataURL(blob: Blob) { this.result = `data:${blob.type};base64,${btoa(await blob.text())}`; this.onload?.(); }
    } });
    try { await run({ labels, changed }); }
    finally {
        globalThis.fetch = fetchOriginal;
        for (const [key, original] of [...originals, ["FileReader", fileReader] as const]) {
            if (original) Object.defineProperty(globalThis, key, original);
            else Reflect.deleteProperty(globalThis, key);
        }
    }
}

test("extracts deterministic dominant colors and ignores transparent pixels", () => withColorCanvas(async () => {
    const colors = await extractDominantColorsFromImage(baseImage);
    expect(colors).toEqual(await extractDominantColorsFromImage(baseImage));
    expect(colors.map(({ hex }) => hex).sort()).toEqual(["#373737", "#DCDCDC"]);
    expect(colors.every(({ ratio }) => ratio === 0.5)).toBe(true);
}));

test("direct and Composer generation label both modalities and upload synthesized references independently", () => withColorCanvas(async ({ labels, changed }) => {
    const config = node("config", CanvasNodeType.Config, {});
    const photo = node("photo", CanvasNodeType.Image, { content: baseImage, storageKey: "image:photo" });
    const colors = node("colors", CanvasNodeType.Palette, { palette });
    const fabric = node("fabric", CanvasNodeType.Material, { material, content: baseImage, storageKey: "image:fabric", mimeType: "image/jpeg" });
    const raw = node("raw", CanvasNodeType.Material, { material: { ...material, dyeable: false }, content: "image:untinted", storageKey: "image:untinted" });
    const description = node("description", CanvasNodeType.Material, { material });
    const graph = [config, photo, colors, fabric, raw, description];
    const connections = [edge("photo", "config"), edge("colors", "config"), edge("colors", "fabric"), edge("fabric", "config"), edge("raw", "config"), edge("description", "config")];
    const direct = buildNodeGenerationContext(config.id, graph, connections, "Render a sofa");
    expect(direct.referenceImages.map(({ id }) => id)).toEqual(["photo", "colors", "fabric", "raw"]);
    expect(direct.prompt).toStartWith("Render a sofa");
    expect(direct.prompt).toContain(`${imageReferenceLabel(1)}的 C1`);
    expect(direct.prompt).toContain(`${imageReferenceLabel(2)}表面已按目标色`);
    expect(direct.textCount).toBe(1);
    expect(labels).toEqual(["C1", "C2"]);
    const result = await hydrateNodeGenerationContext(direct);
    expect(result.referenceImages[1]).toMatchObject({ dataUrl: `data:image/png;base64,${btoa("palette")}`, storageKey: undefined });
    expect(result.referenceImages[2]).toMatchObject({ dataUrl: `data:image/png;base64,${btoa("tinted")}`, storageKey: undefined, type: "image/png" });
    expect(result.referenceImages[3]).toMatchObject({ dataUrl: baseImage, storageKey: "image:untinted" });
    expect(changed[0]).toBeLessThan(changed[4]);
    expect(changed[11]).toBe(0);

    const prompt = "Use @[node:fabric] and @[node:colors]. Repeat @[node:fabric].";
    const composerGraph = [{ ...config, metadata: { composerContent: prompt } }, ...graph.slice(1)];
    const composer = await hydrateNodeGenerationContext(buildNodeGenerationContext(config.id, composerGraph, connections, prompt));
    expect(composer.referenceImages.map(({ id, storageKey }) => [id, storageKey])).toEqual([["fabric", undefined], ["colors", undefined]]);
    expect(composer.prompt).toStartWith(`Use ${imageReferenceLabel(0)} and ${imageReferenceLabel(1)}`);
    expect(composer.prompt).toContain(`${imageReferenceLabel(0)}表面已按目标色`);
    expect(composer.prompt).toContain(`${imageReferenceLabel(1)}的 C1`);
    expect(composer.prompt.match(/材质约束/g)).toHaveLength(1);

    const plainPrompt = "Render in soft daylight";
    const plain = buildNodeGenerationContext(config.id, [{ ...config, metadata: { composerContent: plainPrompt } }, ...graph.slice(1)], connections, plainPrompt);
    expect(plain.referenceImages.map(({ id }) => id)).toEqual(["colors", "fabric", "raw"]);
    expect(plain.prompt).toContain(`${imageReferenceLabel(0)}的 C1`);
    expect(plain.textCount).toBe(1);

    const manual = { ...fabric, metadata: { ...fabric.metadata, material: { ...material, followUpstreamPalette: false, tintColor: { hex: "#304D61", code: "MANUAL" } } } };
    expect(buildNodeGenerationContext(config.id, [config, manual, colors], connections, "").prompt).toContain("MANUAL · #304D61");
    const off = { ...fabric, metadata: { ...fabric.metadata, material: { ...material, followUpstreamPalette: false } } };
    const offResult = await hydrateNodeGenerationContext(buildNodeGenerationContext(config.id, [config, off, colors], connections, ""));
    expect(offResult.referenceImages.find(({ id }) => id === "fabric")?.storageKey).toBe("image:fabric");
}));

test("uses one final full-frame composition directive for a palette and three materials", () => withColorCanvas(async () => {
    const config = node("config", CanvasNodeType.Config, {});
    const resources = [node("palette", CanvasNodeType.Palette, { palette }), ...(["fabric", "stone", "metal"] as const).map((category) =>
        node(category, CanvasNodeType.Material, { material: { ...material, category }, content: baseImage }))];
    const connections = resources.map(({ id }) => edge(id, config.id));
    const mentions = `Render ${resources.map(({ id }) => `@[node:${id}]`).join(" ")} and repeat @[node:stone].`;
    const contexts = [
        buildNodeGenerationContext(config.id, [config, ...resources], connections, "Render a sofa"),
        buildNodeGenerationContext(config.id, [{ ...config, metadata: { composerContent: mentions } }, ...resources], connections, mentions),
    ];
    for (const context of contexts) {
        const blocks = context.prompt.split("\n\n");
        expect(context.referenceImages.map(({ id }) => id)).toEqual(resources.map(({ id }) => id));
        expect(blocks.filter((block) => block.includes("全画幅"))).toHaveLength(1);
        expect(blocks.at(-1)).toContain("全画幅");
        expect(context.prompt).not.toMatch(/小样|样卡边框|色卡卡片/);
        const hardSurfaces = blocks.filter((block) => /材质：(?:石材|金属)/.test(block));
        expect(hardSurfaces).toHaveLength(2);
        for (const block of hardSurfaces) {
            expect(block).toContain("反射");
            expect(block).not.toMatch(/织纹|缝线|褶皱/);
        }
    }
}));

test("reuses an overwritten image prompt without duplicating CMF blocks", () => withColorCanvas(async () => {
    const image = node("image", CanvasNodeType.Image, { content: baseImage });
    const resources = [
        node("palette", CanvasNodeType.Palette, { palette }),
        node("fabric", CanvasNodeType.Material, { material, content: baseImage }),
        node("stone", CanvasNodeType.Material, { material: { ...material, category: "stone" } }),
    ];
    const nodes = [image, ...resources];
    const connections = resources.map(({ id }) => edge(id, image.id));
    const context = buildNodeGenerationContext(image.id, nodes, connections, "Render a sofa");
    const repeated = buildNodeGenerationContext(image.id, nodes, connections, context.prompt);
    expect(repeated.prompt).toBe(context.prompt);
    expect(repeated.prompt.match(/【配色约束｜/g)).toHaveLength(1);
    expect(repeated.prompt.match(/【材质约束｜/g)).toHaveLength(2);
    expect(repeated.prompt.split(formatCmfCompositionDirective())).toHaveLength(2);
}));

test("Composer skips CMF blocks already present alongside mentions", () => withColorCanvas(async () => {
    const mentions = "Compare @[node:fabric] and @[node:palette].";
    const config = node("config", CanvasNodeType.Config, { composerContent: mentions });
    const resources = [node("palette", CanvasNodeType.Palette, { palette }), node("fabric", CanvasNodeType.Material, { material, content: baseImage })];
    const nodes = [config, ...resources];
    const connections = resources.map(({ id }) => edge(id, config.id));
    const context = buildNodeGenerationContext(config.id, nodes, connections, mentions);
    const [, ...blocks] = context.prompt.split("\n\n");
    const repeated = buildNodeGenerationContext(config.id, nodes, connections, [mentions, ...blocks].join("\n\n"));
    expect(repeated.prompt).toBe(context.prompt);
    expect(repeated.referenceImages.map(({ id }) => id)).toEqual(["fabric", "palette"]);
    const regeneratedFromSaved = buildNodeGenerationContext(config.id, nodes, connections, context.prompt);
    expect(regeneratedFromSaved.prompt).toBe(context.prompt);
    expect(regeneratedFromSaved.prompt.match(/【配色约束｜/g)).toHaveLength(1);
    expect(regeneratedFromSaved.prompt.match(/【材质约束｜/g)).toHaveLength(1);
    expect(regeneratedFromSaved.prompt.split(formatCmfCompositionDirective())).toHaveLength(2);
}));

test.each(["text", "video", "audio"] as const)("keeps CMF constraints without a photo directive in %s mode", (mode) => withColorCanvas(async () => {
    const config = node("config", CanvasNodeType.Config, {});
    const colors = node("palette", CanvasNodeType.Palette, { palette });
    const fabric = node("fabric", CanvasNodeType.Material, { material, content: baseImage });
    const connections = [colors, fabric].map(({ id }) => edge(id, config.id));
    const prompt = "Describe the sofa";
    const mentions = `${prompt} with @[node:palette] and @[node:fabric].`;
    const composer = { ...config, metadata: { composerContent: mentions } };
    for (const [source, input] of [[config, prompt], [composer, mentions], [composer, prompt]] as const) {
        const context = buildNodeGenerationContext(config.id, [source, colors, fabric], connections, input, 0, mode);
        expect(context.prompt).toContain("【配色约束｜");
        expect(context.prompt).toContain("【材质约束｜");
        expect(context.prompt).not.toContain(formatCmfCompositionDirective());
    }
}));

test("adds the composition directive only for CMF resources used in generation", () => {
    const config = node("config", CanvasNodeType.Config, {});
    const photo = node("photo", CanvasNodeType.Image, { content: baseImage });
    const text = node("text", CanvasNodeType.Text, { content: "Soft daylight" });
    const textureless = node("stone", CanvasNodeType.Material, { material: { ...material, category: "stone" } });
    const mentions = "Render @[node:photo] in @[node:text].";
    const composer = { ...config, metadata: { composerContent: mentions } };
    const connections = [photo, text].map(({ id }) => edge(id, config.id));
    expect(buildNodeGenerationContext(config.id, [config, photo, text], connections, "Render").prompt).not.toContain("全画幅");
    const allConnections = [...connections, edge(textureless.id, config.id)];
    expect(buildNodeGenerationContext(config.id, [composer, photo, text, textureless], allConnections, mentions).prompt).not.toContain("全画幅");
    expect(buildNodeGenerationContext(config.id, [config, textureless], allConnections, "Render").prompt.match(/全画幅/g)).toHaveLength(1);
    expect(buildNodeGenerationContext(config.id, [composer, textureless], allConnections, "Use @[node:stone]").prompt.match(/全画幅/g)).toHaveLength(1);
});

test("keeps unresolved texture and image keys out of generation URLs until hydration", () => withColorCanvas(async () => {
    const config = node("config", CanvasNodeType.Config, {});
    const stone = { ...material, category: "stone" as const, dyeable: false };
    const resources = [
        node("raw", CanvasNodeType.Material, { material: stone, content: "image:raw", storageKey: "image:raw" }),
        node("key-only", CanvasNodeType.Material, { material: stone, storageKey: "image:key-only" }),
        node("photo", CanvasNodeType.Image, { content: "image:unresolved", storageKey: "image:photo" }),
    ];
    const nodes = [config, ...resources];
    const connections = resources.map(({ id }) => edge(id, config.id));
    const expected = resources.map(({ metadata }) => ({ dataUrl: "", storageKey: metadata?.storageKey }));
    for (const previewOnly of [false, true]) {
        const inputs = buildNodeGenerationInputs(config.id, nodes, connections, previewOnly);
        expect(inputs).toMatchObject(expected.map((image) => ({ image })));
    }
    const context = buildNodeGenerationContext(config.id, nodes, connections, "Render");
    expect(context.referenceImages).toMatchObject(expected);
    expect(context.materialTints).toBeUndefined();
    const hydrated = await hydrateNodeGenerationContext(context);
    expect(hydrated.referenceImages).toMatchObject(expected.map((image) => ({ ...image, dataUrl: baseImage })));
}));

test("editing an image keeps the current photo first and numbers a grouped background only once", () => {
    const photo = node("photo", CanvasNodeType.Image, { content: baseImage, groupId: "group" });
    const room = node("room", CanvasNodeType.Image, { content: baseImage, groupId: "group", backgroundReference: { placement: "窗前", tags: [] } });
    const group = node("group", CanvasNodeType.Group, {});
    const connections = [edge("group", "photo"), edge("room", "photo")];
    const imported = [photo, room, group];
    expect(getReferenceSelectionIds(photo.id, imported, []).has(group.id)).toBe(false);
    expect(getReferenceSelectionIds(photo.id, imported, [edge("room", "photo")]).has(group.id)).toBe(true);
    expect(getReferenceSelectionIds(photo.id, imported, [...connections].reverse()).has(group.id)).toBe(true);
    for (const overwrite of [false, true]) {
        expect(getImageEditSource(photo, overwrite)).toBe(photo);
        expect(buildNodeMentionReferences(photo, imported, connections, overwrite).map(({ nodeId }) => nodeId)).toEqual(["photo", "room"]);
        const context = buildNodeGenerationContext(photo.id, imported, connections, "Render", 1);
        expect(context.referenceImages.map(({ id }) => id)).toEqual(["room"]);
        expect(context.prompt).toContain(`【背景参考图｜${imageReferenceLabel(1)}｜room】`);
    }
    const result = node("photo", CanvasNodeType.Image, { ...photo.metadata, generationType: "edit" });
    const nodes = [result, room, group];
    expect(getImageEditSource(result, true)).toBeNull();
    expect(buildNodeMentionReferences(result, nodes, connections, true).map(({ nodeId }) => nodeId)).toEqual(["room"]);
    expect(buildNodeGenerationContext(result.id, nodes, connections, "Render").prompt).toContain(`【背景参考图｜${imageReferenceLabel(0)}｜room】`);
});

test("an image editor preserves configured inputs and appends direct references with their original edges", () => {
    const photo = node("photo", CanvasNodeType.Image, { content: baseImage });
    const config = node("config", CanvasNodeType.Config, {});
    const extra = node("extra", CanvasNodeType.Image, { content: baseImage });
    const scene = node("scene", CanvasNodeType.Image, { content: baseImage });
    const nodes = [photo, config, extra, scene];
    const connections = [edge("extra", "photo"), edge("photo", "config"), edge("scene", "config")];
    expect(getPanelReferences(photo.id, nodes, connections)).toMatchObject([
        { node: scene, fromNodeId: "scene", toNodeId: "config" },
        { node: extra, fromNodeId: "extra", toNodeId: "photo" },
    ]);
    expect(buildNodeMentionReferences(photo, nodes, connections).map(({ nodeId }) => nodeId)).toEqual(["photo", "scene", "extra"]);
    expect(buildNodeGenerationContext(photo.id, nodes, connections, "Render", 1).referenceImages.map(({ id }) => id)).toEqual(["scene", "extra"]);
});

test("backgrounds accompany the product in direct and composer inputs without adding a color directive", () => {
    const product = node("chair", CanvasNodeType.Image, { content: baseImage });
    const background = node("pool", CanvasNodeType.Image, { content: baseImage, storageKey: "image:pool", backgroundReference: { placement: "泳池前", tags: ["户外"] } });
    const connections = [edge("chair", "output"), edge("pool", "output")];
    for (const prompt of ["Render", "Use @[node:chair] at @[node:pool]"]) {
        const config = node("output", CanvasNodeType.Config, { composerContent: prompt });
        const context = buildNodeGenerationContext(config.id, [product, background, config], connections, prompt);
        expect(context.referenceImages.map(({ id }) => id)).toEqual(["chair", "pool"]);
        expect(context.referenceImages[1].storageKey).toBe("image:pool");
        expect(context.prompt).toContain(`【背景参考图｜${imageReferenceLabel(1)}｜pool】`);
        expect(context.prompt).toContain("泳池前");
        expect(context.prompt).not.toContain("全画幅");
    }
});

test("material texture keys remain protected in the workspace assets and canvas domains", () => {
    const assets = { state: { assets: [{ id: "material", kind: "material", data: { material, storageKey: "image:texture" } }, { id: "palette", kind: "palette", data: palette }] } };
    expect(extractMediaReferences("assets", assets)).toMatchObject([{ storageKey: "image:texture", path: "/state/assets/0/data/storageKey" }]);
    const nodes = [node("material", CanvasNodeType.Material, { material, storageKey: "image:texture" })];
    expect(extractMediaReferences("canvas", { state: { projects: [{ id: "project", nodes, connections: [] }] } })).toMatchObject([{ storageKey: "image:texture", path: "/state/projects/0/nodes/0/metadata/storageKey" }]);
});

test("material target handles and template copies keep the palette upstream", () => {
    const nodes = [node("palette", CanvasNodeType.Palette, { palette }), node("material", CanvasNodeType.Material, { material, storageKey: "image:texture" })];
    expect(normalizeConnection("palette", "material", nodes, "source")).toEqual({ fromNodeId: "palette", toNodeId: "material" });
    expect(normalizeConnection("material", "palette", nodes, "target")).toEqual({ fromNodeId: "palette", toNodeId: "material" });
    const copy = cloneCanvasTemplateContent({ nodes, connections: [edge("palette", "material")], backgroundMode: "dots", showImageInfo: false, viewport: { x: 0, y: 0, k: 1 } });
    expect(copy.nodes[0].metadata?.palette).toEqual(palette);
    expect(copy.nodes[1].metadata?.material).toEqual(material);
    expect(copy.nodes[1].metadata?.storageKey).toBe("image:texture");
    expect(copy.connections[0]).toMatchObject({ fromNodeId: copy.nodes[0].id, toNodeId: copy.nodes[1].id });
});

test("readAssetPackage rejects malformed material metadata before uploading", async () => {
    const pkg = {
        app: "infinite-canvas",
        version: 1,
        exportedAt: new Date().toISOString(),
        assets: [{
            id: "bad-mat",
            kind: "material",
            title: "Broken Material",
            coverUrl: "",
            tags: [],
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
            data: {
                dataUrl: "data:image/png;base64,iVBORw0KGgo=",
                width: 1,
                height: 1,
                bytes: 1,
                mimeType: "image/png",
                material: { ...material, promptHint: { invalid: true } },
            },
        }],
        files: [],
    };
    const zipBlob = await createZip([{ name: "assets.json", data: JSON.stringify(pkg) }]);
    const file = new File([zipBlob], "broken.zip", { type: "application/zip" });
    await expect(readAssetPackage(file)).rejects.toThrow("Invalid material asset");
});

test("formatNodeCompanionText uses target label without corrupting similar substrings in titles or notes", () => {
    const customPalette: CanvasPaletteData = {
        swatches: [{ id: "s1", code: "C-01", name: "Warm Sand", nameZh: "客厅图10主色", hex: "#D8CBB8", ratio: 60, role: "客厅图10墙面" }],
        note: "参考图10自然光",
    };
    const pNode = node("palette", CanvasNodeType.Palette, { palette: customPalette });
    const text = formatNodeCompanionText(pNode, "图3", "image", [pNode], []);
    expect(text).toContain("图3的 C1");
    expect(text).toContain("客厅图10主色");
    expect(text).toContain("参考图10自然光");
});
