import assert from "node:assert/strict";
import { test } from "node:test";

import { buildCanvasToolRequest } from "./operations.js";
import { toolInputSchemas } from "./schemas.js";
import { parseToolInput } from "./tools.js";

function opsOf(name: Parameters<typeof buildCanvasToolRequest>[0], input: Record<string, unknown>) {
    const request = buildCanvasToolRequest(name, input, null);
    return (request.input as { ops: Array<Record<string, any>> }).ops;
}

test("CMF tools create normalized nodes, including texture references and material defaults", () => {
    const palette = opsOf("canvas_create_palette_node", parseToolInput("canvas_create_palette_node", {
        title: "Dining", x: 10, y: 20, width: 300, swatches: [{ name: "  Oak  ", hex: "aBc" }, { id: "second", name: "Sage", hex: "#A2A890", ratio: 2 }], note: "Daylight",
    }))[0];
    assert.equal(palette.nodeType, "palette");
    assert.deepEqual(palette.position, { x: 10, y: 20 });
    assert.equal(palette.width, 300);
    assert.equal(palette.metadata.status, "success");
    assert.deepEqual(palette.metadata.palette, { swatches: [
        { id: palette.metadata.palette.swatches[0].id, name: "Oak", hex: "#AABBCC", ratio: 1 }, { id: "second", name: "Sage", hex: "#A2A890", ratio: 2 },
    ], note: "Daylight" });
    assert.match(palette.metadata.palette.swatches[0].id, /^[\da-f-]{36}$/);

    const material = opsOf("canvas_create_material_node", parseToolInput("canvas_create_material_node", { category: "fabric", storageKey: "image:texture", tintColor: { hex: "#fe0" }, dyeable: false }))[0];
    assert.equal(material.nodeType, "material");
    assert.deepEqual(material.metadata, { storageKey: "image:texture", content: "image:texture", status: "success", material: { category: "fabric", finish: "matte", scale: "medium", dyeable: false, followUpstreamPalette: true, tintColor: { hex: "#FFEE00" } } });
    assert.equal(opsOf("canvas_create_material_node", { category: "stone", tintColor: null })[0].metadata.status, "idle");
    assert.equal(opsOf("canvas_create_material_node", { category: "wood", imageUrl: "https://example.com/wood.png" })[0].metadata.content, "https://example.com/wood.png");
    const generation = opsOf("canvas_generate_image", { prompt: "Chair", referenceNodeIds: ["palette-id", "material-id"] });
    const config = generation.find((op) => op.nodeType === "config");
    assert.deepEqual(generation.filter((op) => op.type === "connect_nodes").slice(-2).map(({ fromNodeId, toNodeId }) => [fromNodeId, toNodeId]), [["palette-id", config?.id], ["material-id", config?.id]]);
    assert.match(config?.metadata.composerContent, /@\[node:palette-id\]\n@\[node:material-id\]/);
});

test("CMF schemas validate swatches, tint colors, and material enums", () => {
    const target = { workspaceId: "workspace" };
    const swatch = { name: "Oak", hex: "#abc" };
    for (const nodeType of ["palette", "material"]) {
        assert.ok(toolInputSchemas.canvas_create_node.safeParse({ nodeType }).success);
        assert.ok(toolInputSchemas.canvas_apply_ops.safeParse({ ops: [{ type: "add_node", nodeType }] }).success);
        assert.ok(toolInputSchemas.assets_list.safeParse({ ...target, kind: nodeType }).success);
    }
    for (const swatches of [[], [{ ...swatch, name: "   " }], [{ ...swatch, hex: "bad color" }], [{ ...swatch, ratio: 0 }]]) {
        assert.ok(!toolInputSchemas.canvas_create_palette_node.safeParse({ swatches }).success);
        assert.ok(!toolInputSchemas.assets_create.safeParse({ ...target, title: "Test", kind: "palette", palette: { swatches } }).success);
    }
    const update = { ...target, assetId: "sample" };
    assert.ok(toolInputSchemas.assets_update.safeParse({ ...update, material: { tintColor: null, finish: "brushed" } }).success);
    assert.ok(!toolInputSchemas.assets_update.safeParse({ ...update, title: "Edited", data: { url: "blob:replacement" } }).success);
    assert.ok(!toolInputSchemas.assets_update.safeParse({ ...update, material: { category: "plastic" } }).success);
    assert.ok(!toolInputSchemas.canvas_create_material_node.safeParse({ category: "wood", tintColor: { hex: "#abcd" } }).success);
    assert.ok(!toolInputSchemas.color_books_query.safeParse({ matchHex: "#abcd", limit: 51 }).success);
});

test("asset schemas support sharing scopes and exclude video while canvas media retains video", () => {
    const target = { workspaceId: "workspace" };
    for (const scope of ["all", "workspace", "shared"]) assert.ok(toolInputSchemas.assets_list.safeParse({ ...target, scope }).success);
    assert.ok(!toolInputSchemas.assets_list.safeParse({ ...target, scope: "foreign" }).success);
    assert.ok(!toolInputSchemas.assets_list.safeParse({ ...target, kind: "video" }).success);
    assert.ok(!toolInputSchemas.assets_create.safeParse({ ...target, kind: "video", title: "Clip" }).success);
    for (const shared of [true, false]) {
        assert.equal(parseToolInput("assets_create", { ...target, kind: "text", title: "Text", content: "Body", shared }).shared, shared);
        assert.equal(parseToolInput("assets_update", { ...target, assetId: "own", shared }).shared, shared);
    }
    assert.ok(!toolInputSchemas.assets_update.safeParse({ ...target, assetId: "own", shared: "true" }).success);
    assert.ok(toolInputSchemas.canvas_create_node.safeParse({ nodeType: "video" }).success);
    assert.ok(toolInputSchemas.media_import.safeParse({ ...target, kind: "video", dataUrl: "data:video/mp4;base64,AA==" }).success);
});

test("canvas generation forwards the original request ID for receipt reconciliation", () => {
    assert.deepEqual(opsOf("canvas_run_generation", { nodeId: "canvas-node", mode: "image", prompt: "one attempt", requestId: "original-request" }), [
        { type: "run_generation", nodeId: "canvas-node", mode: "image", prompt: "one attempt", requestId: "original-request" },
    ]);
});

test("text and audio generation preserve request IDs and accept durable result queries", () => {
    for (const kind of ["text", "audio"] as const) {
        assert.deepEqual(opsOf("canvas_run_generation", { nodeId: "node", mode: kind, requestId: `request-${kind}` }), [{ type: "run_generation", nodeId: "node", mode: kind, prompt: undefined, requestId: `request-${kind}` }]);
        assert.equal(toolInputSchemas.generation_get_status.safeParse({ workspaceId: "workspace", scope: kind, requestId: `request-${kind}` }).success, true);
        assert.equal(toolInputSchemas.generation_list_results.safeParse({ workspaceId: "workspace", source: kind, origin: "canvas" }).success, true);
        assert.equal(toolInputSchemas.generation_get_result.safeParse({ workspaceId: "workspace", source: kind, id: "task" }).success, true);
    }
});

test("generation flow forwards explicit transparency without changing its default", () => {
    const config = opsOf("canvas_generate_image", { prompt: "isolated umbrella", background: "transparent" }).find((op) => op.nodeType === "config");
    assert.equal(config?.metadata.background, "transparent");
    const defaultConfig = opsOf("canvas_generate_image", { prompt: "background" }).find((op) => op.nodeType === "config");
    assert.equal("background" in defaultConfig?.metadata, false);
});

test("generation flow reuses referenced nodes when the prompt only mentions them", () => {
    const ops = opsOf("canvas_generate_image", { prompt: "@[node:text-1]", referenceNodeIds: ["text-1"], title: "Flow", autoRun: true });
    const addedTextNodes = ops.filter((op) => op.type === "add_node" && op.nodeType === "text");
    const config = ops.find((op) => op.type === "add_node" && op.nodeType === "config");
    const runs = ops.filter((op) => op.type === "run_generation");
    assert.equal(addedTextNodes.length, 0);
    assert.equal(ops.filter((op) => op.type === "connect_nodes" && op.fromNodeId === "text-1" && String(op.toNodeId).startsWith("config-")).length, 1);
    assert.match(String(config?.metadata?.prompt), /^@\[node:text-1\]$/);
    assert.equal(runs.length, 1);
});

test("generation flow still creates a prompt node for prose prompts", () => {
    const ops = opsOf("canvas_generate_image", { prompt: "a cat on a roof", referenceNodeIds: ["text-1"], autoRun: true });
    assert.equal(ops.filter((op) => op.type === "add_node" && op.nodeType === "text").length, 1);
    const config = ops.find((op) => op.type === "add_node" && op.nodeType === "config");
    assert.match(String(config?.metadata?.prompt), /@\[node:text-/);
});

test("generation schemas expose only their modality options and accept request IDs and autoRun", () => {
    const options = { model: "test", count: 1, size: "16:9", quality: "high", background: "transparent", seconds: 6, vquality: "720", resolution: "1080", generateAudio: false, watermark: true, videoMode: "reference", audioVoice: "voice", audioFormat: "mp3", audioSpeed: 1.25, audioInstructions: "calm" };
    const common = { prompt: "test", requestId: "original-request", autoRun: true };
    const fields = {
        canvas_generate_text: ["model", "count"],
        canvas_generate_image: ["model", "size", "quality", "background", "count"],
        canvas_generate_video: ["model", "size", "seconds", "vquality", "resolution", "generateAudio", "watermark", "videoMode"],
        canvas_generate_audio: ["model", "audioVoice", "audioFormat", "audioSpeed", "audioInstructions"],
    } as const;
    for (const name of Object.keys(fields) as Array<keyof typeof fields>) {
        const parsed = parseToolInput(name, { ...options, ...common });
        assert.deepEqual(parsed, { ...common, ...Object.fromEntries(fields[name].map((field) => [field, options[field]])) });
        assert.equal(opsOf(name, { ...parsed, autoRun: false }).find((op) => op.type === "run_generation")?.requestId, common.requestId);
    }
    for (const name of ["canvas_create_config_node", "canvas_create_generation_flow"] as const) {
        const parsed = parseToolInput(name, { ...options, ...common, mode: "video" });
        assert.deepEqual(parsed, { ...options, ...common, mode: "video" });
        assert.equal(opsOf(name, parsed).find((op) => op.type === "run_generation")?.requestId, common.requestId);
        assert.ok(!opsOf(name, { ...parsed, autoRun: false }).some((op) => op.type === "run_generation"));
    }
    assert.equal(opsOf("canvas_create_image_prompt_flow", parseToolInput("canvas_create_image_prompt_flow", common)).find((op) => op.type === "run_generation")?.requestId, common.requestId);
    for (const seconds of [6, "6"]) assert.ok(toolInputSchemas.workbench_video_generate.safeParse({ prompt: "test", workspaceId: "workspace", seconds }).success);
});

test("video and audio settings are strings in canvas metadata and explicit vquality takes priority", () => {
    const metadata = (name: Parameters<typeof buildCanvasToolRequest>[0], input: Record<string, unknown>) => opsOf(name, { prompt: "test", ...input }).find((op) => op.nodeType === "config")?.metadata;
    const videoSettings = ({ seconds, vquality, generateAudio, watermark }: Record<string, unknown>) => ({ seconds, vquality, generateAudio, watermark });
    const expected = { seconds: "6", vquality: "1080", generateAudio: "false", watermark: "true" };
    assert.deepEqual(videoSettings(metadata("canvas_generate_video", { seconds: 6, resolution: "1080", generateAudio: false, watermark: true })), expected);
    assert.deepEqual(videoSettings(metadata("canvas_generate_video", { seconds: "6", vquality: "1080", generateAudio: "false", watermark: "true" })), expected);
    assert.equal(metadata("canvas_generate_video", { resolution: "1080", vquality: "720" }).vquality, "720");
    assert.equal(metadata("canvas_generate_audio", { audioSpeed: 1.25 }).audioSpeed, "1.25");
});

test("tool input errors explain parameter paths, types, choices and identifier hints", () => {
    assert.throws(() => parseToolInput("workbench_video_generate", { seconds: false, mode: "unknown" }), /工具 workbench_video_generate 参数错误：.*workspaceId.*platform_get_context.*workspace.id.*seconds 应为 string 或 number.*mode 可选值为 frames、reference/);
    assert.throws(() => parseToolInput("canvas_get_tool_result", {}), /requestId.*请提供唯一 requestId，重试或核对时复用同一 ID/);
    assert.throws(() => parseToolInput("canvas_apply_ops", { ops: [{ type: "connect_nodes", fromNodeId: 10 }] }), /ops.0.fromNodeId 应为 string.*ops.0.toNodeId 为必填项/);
    for (const name of ["workbench_image_generate", "workbench_video_generate"] as const) {
        const input = { workspaceId: "workspace", prompt: "test" };
        assert.throws(() => parseToolInput(name, input), /requestId 为必填项.*复用同一 ID/);
        assert.deepEqual(parseToolInput(name, { ...input, run: false }), { ...input, run: false });
    }
});
