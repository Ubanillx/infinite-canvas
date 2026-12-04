import { beforeAll, expect, test } from "bun:test";

import { CanvasNodeType as Type, type CanvasNodeData, type CanvasNodeMetadata } from "../src/types/canvas";
import { parseAgentInlineTokens } from "../src/components/agent/agent-chat-inline-tokens";

let resources: typeof import("../src/lib/canvas/canvas-resource-references");
let registry: typeof import("../src/lib/canvas/node-registry");
let store: typeof import("../src/stores/use-agent-store").useAgentStore;
let promptWithCanvasReferences: typeof import("../src/components/agent/agent-event-formatters").promptWithCanvasReferences;

beforeAll(async () => {
    const previous = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
    Object.defineProperty(globalThis, "localStorage", { configurable: true, value: { getItem: () => null } });
    try {
        resources = await import("../src/lib/canvas/canvas-resource-references");
        registry = await import("../src/lib/canvas/node-registry");
        ({ useAgentStore: store } = await import("../src/stores/use-agent-store"));
        ({ promptWithCanvasReferences } = await import("../src/components/agent/agent-event-formatters"));
    } finally {
        if (previous) Object.defineProperty(globalThis, "localStorage", previous);
        else Reflect.deleteProperty(globalThis, "localStorage");
    }
});

function node(id: string, type: CanvasNodeData["type"], title = "", metadata?: CanvasNodeMetadata): CanvasNodeData {
    return { id, type, title, metadata, width: 100, height: 100, position: { x: 0, y: 0 } };
}

const image = node("image", Type.Image, "椅子", { content: "/chair.png" });
const text = node("text", Type.Text, "椅子", { content: "保留木纹", groupId: "group" });
const emptyImage = node("empty-image", Type.Image);
const config = node("config", Type.Config, "", { model: "test-model", size: "4:3", vquality: "1080p", generationMode: "video", prompt: "慢速环绕" });

test("Agent references include every built-in node type, empty placeholders and plugin resources", async () => {
    const material = { category: "fabric", finish: "matte", scale: "fine", dyeable: false, code: "FB-01" } as const;
    const nodes = [image, text, emptyImage, config,
        node("group", Type.Group), node("loading", Type.Image, "", { status: "loading", prompt: "准备渲染", content: "/old.png" }),
        node("stored", Type.Image, "", { storageKey: "image:chair", content: "image:chair" }),
        node("text-empty", Type.Text), node("video", Type.Video, "", { content: "/film.mp4" }),
        node("audio", Type.Audio, "", { content: "/music.mp3" }), node("video-empty", Type.Video, "", { status: "loading" }),
        node("audio-empty", Type.Audio, "", { status: "error", prompt: "配乐" }), node("palette-empty", Type.Palette),
        node("palette", Type.Palette, "夏季色卡", { palette: { swatches: [{ id: "oat", name: "Oat", ratio: 1, hex: "#D7C5AA" }] } }),
        node("material-text", Type.Material, "", { material }), node("material-image", Type.Material, "", { material, content: "/fabric.png" }),
        node("plugin", "mention-test:document"), node("unknown", "mention-test:placeholder")];
    registry.registerNodeDefinitions([{ type: "mention-test:document", title: "插件文档", icon: null, defaultMetadata: {}, defaultSize: { width: 100, height: 100 }, resource: () => ({ kind: "text", text: "插件资源" }) }], "mention-test");
    try {
        const refs = resources.buildAgentCanvasReferences(nodes, [{ id: "link", fromNodeId: text.id, toNodeId: config.id }]);
        expect(refs).toHaveLength(nodes.length);
        const byId = Object.fromEntries(refs.map((ref) => [ref.nodeId, ref]));
        expect(byId.image).toMatchObject({ nodeType: Type.Image, kind: "image", attachImage: true, previewUrl: "/chair.png" });
        expect(byId.stored).toMatchObject({ kind: "image", attachImage: true, previewUrl: undefined });
        expect(byId["empty-image"]).toMatchObject({ kind: "image", attachImage: false, summary: "暂无媒体内容" });
        expect(byId.loading).toMatchObject({ kind: "image", attachImage: false, summary: "正在生成 · 提示词：准备渲染" });
        expect(byId.text).toMatchObject({ kind: "text", text: "保留木纹" });
        expect(byId["text-empty"].summary).toBe("暂无文本");
        expect(byId.video).toMatchObject({ kind: "video", previewUrl: "/film.mp4" });
        expect(byId.audio).toMatchObject({ kind: "audio", previewUrl: "/music.mp3" });
        expect(byId["video-empty"]).toMatchObject({ kind: "video", summary: "正在生成" });
        expect(byId["audio-empty"]).toMatchObject({ kind: "audio", summary: "生成失败 · 提示词：配乐" });
        expect(byId.palette).toMatchObject({ kind: "image", attachImage: true, companionText: expect.stringContaining("#D7C5AA") });
        expect(byId["palette-empty"]).toMatchObject({ kind: "text", attachImage: false });
        expect(byId["material-text"]).toMatchObject({ kind: "text", attachImage: false, companionText: expect.stringContaining("FB-01") });
        expect(byId["material-image"]).toMatchObject({ kind: "image", attachImage: true, previewUrl: "/fabric.png", companionText: expect.stringContaining("FB-01") });
        expect(byId.config.summary).toBe("模型：test-model · 比例 / 分辨率：4:3 / 1080p · 提示词：慢速环绕 · 上游节点：1 个");
        expect(byId.group.text).toBe("分组成员：1 个\n椅子 (text)");
        expect(byId.plugin).toMatchObject({ title: "插件文档", kind: "text", text: "插件资源" });
        expect(byId.unknown).toMatchObject({ kind: "text", summary: "mention-test:placeholder" });
        expect(await resources.resolveCanvasReferenceImages([byId["empty-image"], byId.loading, byId.text], [])).toEqual([]);
    } finally {
        registry.unregisterPluginNodes("mention-test");
    }
});

test("Agent labels deduplicate, preserve existing drafts and keep generation numbering independent", () => {
    const secondBlank = node("blank-2", Type.Image);
    const long = node("long", Type.Text, " @户外\n  餐椅  明亮空间中的超长标题  继续补充完整信息 ");
    const all = [image, text, emptyImage, secondBlank, long];
    const refs = resources.buildAgentCanvasReferencesForNodes(all, all);
    expect(refs.map(({ label }) => label)).toEqual(["椅子", "椅子 #2", "图片1", "图片2", "户外 餐椅 明亮空间中的超长标题 …"]);
    const renamed = { ...image, title: "更新后的标题" };
    expect(resources.buildAgentCanvasReferencesForNodes([text], all)[0].label).toBe(refs[1].label);
    const picked = resources.buildAgentCanvasReferencesForNodes([text, renamed, text], [text, renamed], [], [refs[0]]);
    expect(picked.map(({ title, label }) => [title, label])).toEqual([["椅子", "椅子 #2"], ["更新后的标题", "椅子"]]);
    expect(resources.buildCanvasResourceReferences(all).map(({ label }) => label)).toEqual(["图片1", "文本1"]);
    expect(resources.buildNodeMentionReferences(config, all, [{ id: "edge", fromNodeId: image.id, toNodeId: config.id }]).map(({ label }) => label)).toEqual(["图片1"]);
});

test("inline parsing treats disambiguated labels as whole tokens and retains skill and text tokens", () => {
    const [first, second] = resources.buildAgentCanvasReferences([image, text]);
    const skill = { name: "design", path: "/skill" };
    expect(parseAgentInlineTokens("比较 @椅子 #2 与 @椅子，结合 $design", [first, second], skill)).toEqual([
        { type: "text", value: "比较 " }, { type: "reference", reference: second }, { type: "text", value: " 与 " },
        { type: "reference", reference: first }, { type: "text", value: "，结合 " }, { type: "skill", skill },
    ]);
    expect(parseAgentInlineTokens("@椅子 #2 @椅子架", [first])).toEqual([{ type: "text", value: "@椅子 #2 @椅子架" }]);
});

test("Agent prompt includes concise context and describes attached images only when applicable", () => {
    const [blank, configuration, paragraph] = resources.buildAgentCanvasReferences([emptyImage, config, node("paragraph", Type.Text, "笔记", { content: "1234567890".repeat(52) })]);
    const [photo] = resources.buildAgentCanvasReferences([image]);
    const withoutImage = promptWithCanvasReferences("对照", [blank, configuration, paragraph]);
    expect(withoutImage).toContain('mention="@图片1", nodeId="empty-image", title="图片", type=image, summary="暂无媒体内容"');
    expect(withoutImage).toContain('type=text, nodeType="config", summary="模型：test-model');
    expect(withoutImage).toContain(`${"1234567890".repeat(40)}…`);
    expect(withoutImage).not.toContain("本轮图片附件");
    expect(promptWithCanvasReferences("对照", [photo])).toContain("本轮图片附件");
    expect(promptWithCanvasReferences("对照", [{ ...photo, attachImage: undefined }])).toContain("本轮图片附件");
});

test("store adds unique references in order, opens and focuses chat, and fills missing markers", () => {
    const original = store.getState();
    const snapshot = { projectId: "project", title: "Project", nodes: [image, text, emptyImage], connections: [], selectedNodeIds: [], viewport: { x: 0, y: 0, k: 1 } };
    const context = { instanceId: "test", snapshot, applyOps: () => snapshot, finishTurn: async () => null, discardTurn: () => {}, undoOps: () => null, canUndo: false };
    try {
        store.setState({ canvasContext: context, prompt: "对照", canvasReferences: [], panelOpen: false, panelMounted: false, panelClosing: true, activeTab: "log", composerFocusNonce: 0 });
        const add = store.getState().addCanvasNodeReferences;
        expect(add(["missing"])).toEqual({ added: 0, total: 0 });
        expect(add([image.id, image.id, text.id])).toEqual({ added: 2, total: 2 });
        expect(store.getState()).toMatchObject({ prompt: "对照 @椅子 @椅子 #2 ", panelOpen: true, panelMounted: true, panelClosing: false, activeTab: "chat", composerFocusNonce: 1 });
        expect(add([image.id])).toEqual({ added: 0, total: 2 });
        expect(store.getState()).toMatchObject({ prompt: "对照 @椅子 @椅子 #2 ", composerFocusNonce: 2 });
        store.setState({ prompt: "对照 @椅子 #2\n", activeTab: "history" });
        expect(add([image.id, emptyImage.id])).toEqual({ added: 2, total: 3 });
        expect(store.getState()).toMatchObject({ prompt: "对照 @椅子 #2\n@椅子 @图片1 ", activeTab: "chat", composerFocusNonce: 3 });
    } finally {
        store.setState(original);
    }
});
