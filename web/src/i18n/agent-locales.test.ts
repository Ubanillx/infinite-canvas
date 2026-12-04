import { expect, test } from "bun:test";

import enUS from "./locales/en-US";
import zhCN from "./locales/zh-CN";

test("压缩上下文的进行中状态在中英文均有文案", () => {
    expect(zhCN.agent.composer.compactingContext).toBe("正在压缩上下文");
    expect(enUS.agent.composer.compactingContext).toBe("Compacting context");
});

const STATUS_KEYS = [
    "common.mediaTooLarge",
    "prompts.saved",
    "prompts.exported",
    "canvas.templates.saved",
    "config.serverStorage.saved",
    "config.serverStorage.saving",
    "config.serverStorage.loadFailed",
    "config.serverStorage.saveFailed",
    "config.saved",
    "config.savedContinue",
    "config.imported",
    "config.webdav.connectionDescription",
    "config.webdav.connectionAutoSave",
    "config.webdav.autoSyncDescription",
];

function read(source: unknown, path: string) {
    return path.split(".").reduce<unknown>((value, part) => (value as Record<string, unknown>)?.[part], source);
}

test("canvas reference controls and summaries have both locale variants", () => {
    const keys = ["selectResource", "resourceShortcut", "referenceSelected", "selected", "addToChat", "removeReference", "emptyMedia", "generating", "generationFailed", "emptyPalette", "emptyText", "promptSummary", "defaultModel", "modelSummary", "sizeSummary", "upstreamSummary", "groupSummary"];
    for (const key of keys) {
        expect(read(zhCN.agent.composer.mentions, key)).toEqual(expect.any(String));
        expect(read(enUS.agent.composer.mentions, key)).toEqual(expect.any(String));
    }
});

test("CMF tool labels and query summaries are available in both locales", () => {
    for (const key of ["siteTools.colorBooksQuery", "eventExtra.tools.createPalette", "eventExtra.tools.createMaterial", "eventMore.colorMatches"]) {
        expect(read(zhCN.agent, key)).toEqual(expect.any(String));
        expect(read(enUS.agent, key)).toEqual(expect.any(String));
    }
    expect(zhCN.agent.eventMore.colorMatches).toContain("{{count}}");
    expect(enUS.agent.eventMore.colorMatches).toContain("{{count}}");
});

test("保存类状态提示只说明状态，不带存储位置", () => {
    for (const key of STATUS_KEYS) {
        const zh = read(zhCN, key);
        const en = read(enUS, key);
        expect(typeof zh).toBe("string");
        expect(typeof en).toBe("string");
        expect(zh as string).not.toMatch(/服务器|工作区|本地/);
        expect(en as string).not.toMatch(/\bserver\b|\bworkspace\b|\blocal\b/i);
    }
});
