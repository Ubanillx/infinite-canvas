import { expect, test } from "bun:test";

import { collectProviderUsage } from "../src/server/model-statistics";

const bytes = new TextEncoder();
const event = (value: unknown) => bytes.encode(`data: ${JSON.stringify(value)}\n\n`);

test("Anthropic usage combines message start and delta counts before the terminal event", () => {
    const usage = collectProviderUsage("text/event-stream; charset=utf-8");
    usage.observe(event({ type: "message_start", message: { usage: { input_tokens: 12, output_tokens: 0 } } }));
    usage.observe(event({ type: "message_delta", usage: { output_tokens: 5 } }));
    expect(usage.result()).toEqual({ inputTokens: 12, outputTokens: 5, terminal: false, failed: false });
    usage.observe(event({ type: "message_stop" }));
    expect(usage.result()).toEqual({ inputTokens: 12, outputTokens: 5, terminal: true, failed: false });
});

test("Responses terminal events retain token usage, while provider errors stay failed", () => {
    const completed = collectProviderUsage("text/event-stream");
    completed.observe(event({ type: "response.completed", response: { usage: { input_tokens: 7, output_tokens: 3 } } }));
    expect(completed.result()).toEqual({ inputTokens: 7, outputTokens: 3, terminal: true, failed: false });

    const failed = collectProviderUsage("application/json");
    failed.observe(bytes.encode(JSON.stringify({ error: { message: "Fixture failure" } })));
    expect(failed.result()).toEqual({ inputTokens: null, outputTokens: null, terminal: true, failed: true });
});

test("large JSON responses do not retain a full copy for telemetry", () => {
    const usage = collectProviderUsage("application/json");
    usage.observe(bytes.encode(JSON.stringify({ output_text: "x".repeat(1024 * 1024), usage: { input_tokens: 8, output_tokens: 2 } })));
    expect(usage.result()).toEqual({ inputTokens: null, outputTokens: null, terminal: true, failed: false });
});
