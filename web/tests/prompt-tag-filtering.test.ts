import { afterEach, beforeEach, expect, test } from "bun:test";

import type { Prompt } from "../src/services/api/prompts";

const originalStorage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
if (!originalStorage) Object.defineProperty(globalThis, "localStorage", { configurable: true, value: { getItem: () => null } });
const { ALL_PROMPTS_OPTION, fetchPrompts, filterPrompts } = await import("../src/services/api/prompts");
const { runSiteTool } = await import("../src/lib/agent/agent-site-tools");
if (!originalStorage) Reflect.deleteProperty(globalThis, "localStorage");

const base = { sourceId: "catalog", category: "Catalog", githubUrl: "", title: "Chair", prompt: "Furniture", description: "", coverUrl: "", referenceImageUrls: [], preview: "", createdAt: "", updatedAt: "", author: "", sourceUrl: "" };
const prompts: Prompt[] = [
    { ...base, id: "both", tags: ["outdoor", "fabric", "all"] },
    { ...base, id: "outdoor", tags: ["outdoor"] },
    { ...base, id: "fabric", tags: ["fabric"], category: "Other" },
    { ...base, id: "untagged", tags: [] },
];

let originalFetch: typeof fetch;
let originalWindow: PropertyDescriptor | undefined;
beforeEach(() => {
    originalFetch = globalThis.fetch;
    originalWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
    Object.defineProperty(globalThis, "window", { configurable: true, value: {
        localStorage: { getItem: (key: string) => key === "infinite-canvas:active-workspace" ? JSON.stringify({ id: "test", name: "Test", role: "editor" }) : null },
    } });
    globalThis.fetch = async () => Response.json({ items: prompts.map((item) => ({ ...item, workspaceId: "test", workspaceName: "Test" })) });
});
afterEach(() => {
    globalThis.fetch = originalFetch;
    if (originalWindow) Object.defineProperty(globalThis, "window", originalWindow);
    else Reflect.deleteProperty(globalThis, "window");
});

test.each([
    { tags: [], ids: ["both", "outdoor", "fabric", "untagged"] },
    { tags: ["outdoor"], ids: ["both", "outdoor"] },
    { tags: ["outdoor", "fabric"], ids: ["both"] },
    { tags: [" outdoor ", "outdoor", " ", "fabric"], ids: ["both"] },
    { tags: ["outdoor", "missing"], ids: [] },
    { tags: ["all"], ids: ["both"] },
])("prompt filtering intersects $tags", ({ tags, ids }) => {
    expect(filterPrompts(prompts, { keyword: "chair", category: ALL_PROMPTS_OPTION, tags }).map(({ id }) => id)).toEqual(ids);
});

test("keyword and category filters combine with tags", () => {
    expect(filterPrompts(prompts, { keyword: "chair", category: "Other", tags: ["fabric"] }).map(({ id }) => id)).toEqual(["fabric"]);
    expect(filterPrompts(prompts, { keyword: "table", category: "Catalog", tags: ["outdoor"] })).toEqual([]);
});

test("empty intersections retain tag choices for the prompt library and picker", async () => {
    const result = await fetchPrompts({ keyword: "chair", tag: ["outdoor", "missing"] });
    expect(result).toMatchObject({ items: [], total: 0, tags: ["outdoor", "fabric", "all"] });
});

test("prompts_search applies tags without requiring a category", async () => {
    const result = await runSiteTool("prompts_search", { tags: [" outdoor ", "fabric", "outdoor"] }, () => undefined);
    expect(result).toMatchObject({ total: 1, items: [{ id: "both" }] });
});
