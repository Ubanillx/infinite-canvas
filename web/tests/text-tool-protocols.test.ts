import { expect, test } from "bun:test";

globalThis.localStorage = { getItem: () => null } as Storage;
const { defaultConfig } = await import("../src/stores/use-config-store");
const { requestAnthropicTools, requestChatTools } = await import("../src/services/api/text-tool-protocols");

const event = (value: unknown) => `data: ${JSON.stringify(value)}\n\n`;
const sse = (body: string) => new Response(body, { headers: { "content-type": "text/event-stream" } });
const config = { ...defaultConfig, baseUrl: "https://fixture.invalid/v1", apiKey: "fixture", channelId: "fixture", model: "text-model" };

test("Chat Completions reconstructs tool arguments and rejects truncated JSON", async () => {
    const original = globalThis.fetch;
    let posted: any;
    globalThis.fetch = (async (_url, init) => {
        posted = JSON.parse(String(init?.body));
        return sse(event({ choices: [{ delta: { tool_calls: [{ index: 0, id: "call", function: { name: "canvas_add", arguments: '{"name":' } }] } }] })
            + event({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '"one"}' } }] }, finish_reason: "tool_calls" }] }));
    }) as typeof fetch;
    try {
        expect((await requestChatTools({ ...config, textProtocol: "chat-completions" }, [], [])).toolCalls).toEqual([{ id: "call", type: "function", function: { name: "canvas_add", arguments: '{"name":"one"}' } }]);
        expect(posted).toMatchObject({ model: "text-model", messages: [], stream: true });
        globalThis.fetch = (async () => sse(event({ choices: [{ delta: { tool_calls: [{ index: 0, id: "call", function: { name: "canvas_add", arguments: '{"name":' } }] }, finish_reason: "tool_calls" }] }))) as typeof fetch;
        await expect(requestChatTools({ ...config, textProtocol: "chat-completions" }, [], [])).rejects.toThrow();
    } finally { globalThis.fetch = original; }
});

test("Anthropic Messages sends tool schema and rejects max_tokens or missing message_stop", async () => {
    const original = globalThis.fetch;
    let posted: any;
    globalThis.fetch = (async (_url, init) => {
        posted = JSON.parse(String(init?.body));
        return sse(event({ type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "call", name: "canvas_add" } })
            + event({ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: '{"name":"one"}' } })
            + event({ type: "content_block_stop", index: 0 }) + event({ type: "message_delta", delta: { stop_reason: "tool_use" } }) + event({ type: "message_stop" }));
    }) as typeof fetch;
    try {
        const anthropic = { ...config, textProtocol: "anthropic" as const, textMaxTokens: 1024 };
        expect((await requestAnthropicTools(anthropic, [{ role: "system", content: "System" }], [{ type: "function", function: { name: "canvas_add", parameters: { type: "object" } } }])).toolCalls[0].function.arguments).toBe('{"name":"one"}');
        expect(posted).toMatchObject({ system: "System", max_tokens: 1024, tools: [{ name: "canvas_add", input_schema: { type: "object" } }] });
        globalThis.fetch = (async () => sse(event({ type: "message_delta", delta: { stop_reason: "max_tokens" } }) + event({ type: "message_stop" }))) as typeof fetch;
        await expect(requestAnthropicTools(anthropic, [], [])).rejects.toThrow("中断");
        globalThis.fetch = (async () => sse(event({ type: "message_delta", delta: { stop_reason: "end_turn" } }))) as typeof fetch;
        await expect(requestAnthropicTools(anthropic, [], [])).rejects.toThrow("中断");
    } finally { globalThis.fetch = original; }
});
