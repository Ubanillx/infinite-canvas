import { expect, test } from "bun:test";

const previousStorage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
if (!previousStorage) Object.defineProperty(globalThis, "localStorage", { configurable: true, value: { getItem: () => null } });
const { resolveToolCardStateKind } = await import("../src/components/agent/agent-chat-message").finally(() => {
    if (!previousStorage) Reflect.deleteProperty(globalThis, "localStorage");
});

test.each([
    ["completed", "运行中 1，成功 0，失败 0", "completed"],
    ["succeeded", "1 running, 0 succeeded, failed 0", "completed"],
    ["success", "已取消 0 项", "completed"],
    ["failed", "查询完成，无需重试", "failed"],
    ["error", "查询成功", "failed"],
    ["inProgress", "运行中 1，失败 0", "running"],
    ["pending", "等待查询，失败 0", "running"],
    ["cancelled", "查询失败", "canceled"],
    ["noop", "查询已完成", "noEffect"],
    [undefined, "查询失败", "failed"],
    ["unknown", "查询成功", "completed"],
] as const)("resolves tool status %s before summary %s", (status, text, expected) => {
    expect(resolveToolCardStateKind("生成任务状态", text, { status })).toBe(expected);
});

test("a structured error takes priority over a success status", () => {
    expect(resolveToolCardStateKind("生成任务状态", "查询成功", { status: "completed", error: { message: "连接中断" } })).toBe("failed");
    expect(resolveToolCardStateKind("生成任务状态", "查询成功", { status: "completed", error: "" })).toBe("completed");
});
