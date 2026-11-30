import { createParser } from "eventsource-parser";

import { buildAiRequestUrl, type AiConfig } from "@/stores/use-config-store";
import { aiHeaders, apiMessage, readApiErrorMessage, readStatusError } from "./shared";
import type { ResponseFunctionTool, ResponseInputMessage } from "./image";

type ToolCall = { id: string; type: "function"; function: { name: string; arguments: string } };
type ToolResult = { content: string; toolCalls: ToolCall[] };

function errorText(value: unknown) {
    return readApiErrorMessage(value) || apiMessage("requestFailed");
}

async function openProtocolStream(config: AiConfig, path: string, body: Record<string, unknown>, signal?: AbortSignal) {
    const headers = config.textProtocol === "anthropic" && !config.channelId
        ? { "x-api-key": config.apiKey, "anthropic-version": "2023-06-01", "Content-Type": "application/json", Accept: "text/event-stream" }
        : { ...aiHeaders(config, "application/json"), Accept: "text/event-stream" };
    const response = await fetch(buildAiRequestUrl(config, path), { method: "POST", headers, body: JSON.stringify({ ...body, stream: true }), signal });
    if (!response.ok) {
        const text = await response.text();
        let message = "";
        try { message = readApiErrorMessage(JSON.parse(text)); } catch { message = text.slice(0, 300); }
        throw new Error(message || readStatusError(response.status, apiMessage("requestFailed")));
    }
    return response;
}

async function consumeProtocolStream(response: Response, onEvent: (value: Record<string, any>) => void) {
    if (!response.body || response.headers.get("content-type")?.includes("application/json")) return false;
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    const events: string[] = [];
    const parser = createParser({ onEvent: (event) => events.push(event.data) });
    const drain = () => {
        for (const data of events.splice(0)) {
            if (data === "[DONE]") continue;
            const value = JSON.parse(data);
            if (value.type === "error" || value.error) throw new Error(errorText(value));
            onEvent(value);
        }
    };
    try {
        for (;;) {
            const chunk = await reader.read();
            if (chunk.done) break;
            parser.feed(decoder.decode(chunk.value, { stream: true }));
            drain();
        }
        parser.feed(decoder.decode());
        parser.reset({ consume: true });
        drain();
        return true;
    } finally {
        await reader.cancel().catch(() => undefined);
        reader.releaseLock();
    }
}

function chatMessages(messages: ResponseInputMessage[]) {
    return messages.map((message) => {
        if ("type" in message) return { role: "assistant", tool_calls: [{ id: message.call_id, type: "function", function: { name: message.name, arguments: message.arguments } }] };
        if (message.role === "tool") return message;
        return { role: message.role, content: message.content };
    });
}

export async function requestChatTools(config: AiConfig, messages: ResponseInputMessage[], tools: ResponseFunctionTool[], onDelta?: (text: string) => void, signal?: AbortSignal): Promise<ToolResult> {
    const response = await openProtocolStream(config, "/chat/completions", {
        model: config.model,
        messages: chatMessages(messages),
        ...(tools.length ? { tools, tool_choice: "auto" } : {}),
    }, signal);
    const calls = new Map<number, ToolCall>();
    let content = "";
    let complete = false;
    const streamed = await consumeProtocolStream(response, (event) => {
        const choice = event.choices?.[0];
        if (!choice) return;
        const delta = choice.delta;
        if (typeof delta?.content === "string") {
            content += delta.content;
            onDelta?.(content);
        }
        for (const part of delta?.tool_calls || []) {
            const index = Number(part.index);
            if (!Number.isInteger(index)) continue;
            const previous = calls.get(index) || { id: "", type: "function" as const, function: { name: "", arguments: "" } };
            if (part.id) previous.id = part.id;
            if (part.function?.name) previous.function.name += part.function.name;
            if (part.function?.arguments) previous.function.arguments += part.function.arguments;
            calls.set(index, previous);
        }
        if (choice.finish_reason) {
            if (!["stop", "tool_calls"].includes(choice.finish_reason)) throw new Error("文本模型响应未完整结束");
            complete = true;
        }
    });
    if (!streamed) {
        const payload = await response.json();
        if (payload.error) throw new Error(errorText(payload));
        const choice = payload.choices?.[0];
        if (!["stop", "tool_calls"].includes(choice?.finish_reason)) throw new Error("文本模型响应未完整结束");
        const toolCalls: ToolCall[] = choice.message?.tool_calls || [];
        if (toolCalls.some((call) => !call.id || !call.function?.name)) throw new Error("文本模型工具调用未完整返回");
        for (const call of toolCalls) JSON.parse(call.function.arguments);
        return { content: choice.message?.content || "", toolCalls };
    }
    if (!complete) throw new Error("文本模型响应中断，请核对原请求");
    const toolCalls = [...calls.entries()].sort(([a], [b]) => a - b).map(([, call]) => call);
    if (toolCalls.some((call) => !call.id || !call.function.name)) throw new Error("文本模型工具调用未完整返回");
    for (const call of toolCalls) JSON.parse(call.function.arguments);
    return { content, toolCalls };
}

function anthropicMessages(messages: ResponseInputMessage[]) {
    const result: Array<{ role: "user" | "assistant"; content: Array<Record<string, unknown>> }> = [];
    for (const message of messages) {
        if (!("type" in message) && message.role === "system") continue;
        const role = "type" in message ? "assistant" : message.role === "assistant" ? "assistant" : "user";
        const parts: Array<Record<string, unknown>> = "type" in message
            ? [{ type: "tool_use", id: message.call_id, name: message.name, input: JSON.parse(message.arguments) }]
            : message.role === "tool"
                ? [{ type: "tool_result", tool_use_id: message.tool_call_id, content: message.content }]
                : Array.isArray(message.content)
                    ? message.content.map((item) => {
                        if (item.type === "text") return { type: "text", text: item.text };
                        const match = item.image_url.url.match(/^data:(image\/(?:jpeg|png|gif|webp));base64,(.+)$/);
                        if (!match) throw new Error("参考图片必须是 JPEG、PNG、GIF 或 WebP 数据");
                        return { type: "image", source: { type: "base64", media_type: match[1], data: match[2] } };
                    })
                    : [{ type: "text", text: message.content }];
        const previous = result.at(-1);
        if (previous?.role === role) previous.content.push(...parts);
        else result.push({ role, content: parts });
    }
    return result;
}

export async function requestAnthropicTools(config: AiConfig, messages: ResponseInputMessage[], tools: ResponseFunctionTool[], onDelta?: (text: string) => void, signal?: AbortSignal): Promise<ToolResult> {
    if (!Number.isSafeInteger(config.textMaxTokens) || (config.textMaxTokens || 0) < 1) throw new Error("Anthropic 渠道需要配置最大输出 Token");
    const system = messages.filter((message) => !("type" in message) && message.role === "system").map((message) => typeof message.content === "string" ? message.content : "").filter(Boolean).join("\n\n");
    const response = await openProtocolStream(config, "/messages", {
        model: config.model,
        max_tokens: config.textMaxTokens,
        ...(system ? { system } : {}),
        messages: anthropicMessages(messages),
        ...(tools.length ? { tools: tools.map((tool) => ({ name: tool.function.name, description: tool.function.description, input_schema: tool.function.parameters })), tool_choice: { type: "auto" } } : {}),
    }, signal);
    const blocks = new Map<number, { id: string; name: string; input: string }>();
    const calls: ToolCall[] = [];
    let content = "";
    let complete = false;
    let stopReason = "";
    const streamed = await consumeProtocolStream(response, (event) => {
        if (event.type === "content_block_start" && event.content_block?.type === "tool_use") {
            blocks.set(event.index, { id: event.content_block.id || "", name: event.content_block.name || "", input: "" });
        }
        if (event.type === "content_block_start" && event.content_block?.type === "text" && event.content_block.text) {
            content += event.content_block.text;
            onDelta?.(content);
        }
        if (event.type === "content_block_delta" && event.delta?.type === "text_delta") {
            content += event.delta.text || "";
            onDelta?.(content);
        }
        if (event.type === "content_block_delta" && event.delta?.type === "input_json_delta") {
            const block = blocks.get(event.index);
            if (block) block.input += event.delta.partial_json || "";
        }
        if (event.type === "content_block_stop") {
            const block = blocks.get(event.index);
            if (block) {
                calls.push({ id: block.id, type: "function", function: { name: block.name, arguments: block.input || "{}" } });
                blocks.delete(event.index);
            }
        }
        if (event.type === "message_delta") stopReason = event.delta?.stop_reason || stopReason;
        if (event.type === "message_stop") complete = true;
    });
    if (!streamed) {
        const payload = await response.json();
        if (payload.error) throw new Error(errorText(payload));
        if (!["end_turn", "tool_use"].includes(payload.stop_reason)) throw new Error("文本模型响应未完整结束");
        const result = {
            content: (payload.content || []).filter((part: any) => part.type === "text").map((part: any) => part.text || "").join(""),
            toolCalls: (payload.content || []).filter((part: any) => part.type === "tool_use").map((part: any) => ({ id: part.id, type: "function" as const, function: { name: part.name, arguments: JSON.stringify(part.input || {}) } })),
        };
        if (result.toolCalls.some((call: ToolCall) => !call.id || !call.function.name)) throw new Error("文本模型工具调用未完整返回");
        return result;
    }
    if (!complete || !["end_turn", "tool_use"].includes(stopReason) || blocks.size) throw new Error("文本模型响应中断，请核对原请求");
    if (calls.some((call) => !call.id || !call.function.name)) throw new Error("文本模型工具调用未完整返回");
    for (const call of calls) JSON.parse(call.function.arguments);
    return { content, toolCalls: calls };
}
