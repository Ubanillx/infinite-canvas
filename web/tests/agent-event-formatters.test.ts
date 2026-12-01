import { expect, test } from "bun:test";

test("prompt search details prefer keyword and still display legacy query values", async () => {
    const previous = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
    Object.defineProperty(globalThis, "localStorage", { configurable: true, value: { getItem: () => null } });
    try {
        const { toolCallDetail } = await import("../src/components/agent/agent-event-formatters");
        expect(toolCallDetail("prompts_search", { keyword: "chair", query: "table" }, "completed").rows).toMatchObject([{ value: "chair" }]);
        expect(toolCallDetail("prompts_search", { query: "table" }, "completed").rows).toMatchObject([{ value: "table" }]);
    } finally {
        if (previous) Object.defineProperty(globalThis, "localStorage", previous);
        else Reflect.deleteProperty(globalThis, "localStorage");
    }
});
