import axios from "axios";

import i18n from "@/i18n";
import { aiHeaders, apiMessage as apiText, delay, readApiErrorMessage, readStatusError } from "./shared";
import { requestAnthropicTools, requestChatTools } from "./text-tool-protocols";
import { buildAiRequestUrl, encodeChannelModel, modelOptionName, resolveModelChannel, resolveModelRequestConfig, resolveModelScript, withLocalProxy, type AiConfig, type ModelChannel } from "@/stores/use-config-store";
import { notifyImageRetry } from "@/lib/image-retry-notice";
import { normalizePluginImages, runModelPlugin } from "./model-plugin";
import { nanoid } from "nanoid";
import { dataUrlToFile } from "@/lib/image-utils";
import { buildImageReferencePromptText } from "@/lib/image-reference-prompt";
import { imageToDataUrl } from "@/services/image-storage";
import { imageSizePresets, inferMediaScale } from "@/lib/media-size";
import type { ReferenceImage } from "@/types/image";

export type AiTextMessage = {
    role: "system" | "user" | "assistant";
    content: string | Array<{ type: "text"; text: string } | { type: "image_url"; image_url: { url: string } }>;
};

type ResponseToolCall = {
    id: string;
    type: "function";
    function: { name: string; arguments: string };
    thoughtSignature?: string;
};

export type ResponseInputMessage =
    | AiTextMessage
    | { type: "function_call"; call_id: string; name: string; arguments: string; thoughtSignature?: string }
    | { role: "tool"; tool_call_id: string; content: string };

export type ResponseFunctionTool = {
    type: "function";
    function: {
        name: string;
        description?: string;
        parameters: Record<string, unknown>;
        strict?: boolean;
    };
};

type ToolResponseResult = {
    content: string;
    toolCalls: ResponseToolCall[];
};

type ToolChoice = "auto" | "required" | { type: "function"; name: string };
type ResponseMessageContent = AiTextMessage["content"] | string;
type ResponseInputContent = { type: "input_text"; text: string } | { type: "input_image"; image_url: string };
type ResponseInputItem =
    | { role: "system" | "user" | "assistant"; content: string | ResponseInputContent[] }
    | { type: "function_call"; call_id: string; name: string; arguments: string }
    | { type: "function_call_output"; call_id: string; output: string };
type ResponseApiToolDefinition = {
    type: "function";
    name: string;
    description?: string;
    parameters: Record<string, unknown>;
    strict?: boolean;
};
type ResponseApiOutputItem =
    | { type?: "message"; content?: Array<{ type?: string; text?: string }> }
    | { type?: "function_call"; id?: string; call_id?: string; name?: string; arguments?: string };
type ResponseApiPayload = {
    id?: string;
    output?: ResponseApiOutputItem[];
    output_text?: string;
    error?: { message?: string };
    code?: number;
    msg?: string;
};
type ResponseStreamState = { buffer: string; text: string; payload?: ResponseApiPayload; complete?: boolean; error?: string };

type ImageApiResponse = string | unknown[] | {
    data?: unknown;
    images?: unknown;
    results?: unknown;
    url?: string;
    error?: { message?: string };
    code?: number;
    msg?: string;
};
type GeminiPart = {
    text?: string;
    inlineData?: { mimeType?: string; data?: string };
    inline_data?: { mime_type?: string; mimeType?: string; data?: string };
    fileData?: { mimeType?: string; fileUri?: string };
    functionCall?: { id?: string; name?: string; args?: Record<string, unknown> };
    functionResponse?: { id?: string; name?: string; response?: Record<string, unknown> };
    thoughtSignature?: string;
    thought_signature?: string;
};
type GeminiContent = { role?: "user" | "model"; parts: GeminiPart[] };
type GeminiPayload = {
    candidates?: Array<{ content?: { parts?: GeminiPart[] }; finishReason?: string }>;
    models?: Array<{ name?: string }>;
    error?: { message?: string };
    promptFeedback?: { blockReason?: string };
};
type GeminiStreamState = { buffer: string; text: string; toolCalls: ResponseToolCall[]; complete?: boolean; error?: string };
type RequestOptions = { signal?: AbortSignal; retryDelaysMs?: number[] };

const IMAGE_QUALITY_VALUES = ["low", "medium", "high", "xhigh", "max"];
const DEFAULT_IMAGE_SHORT_SIDE = 1024;
const IMAGE_SIZE_STEP = 16;
const IMAGE_MIN_PIXELS = 655360;
const IMAGE_MAX_PIXELS = 8294400;
const IMAGE_MAX_EDGE = 3840;
const IMAGE_MAX_RATIO = 3;
const IMAGE_OUTPUT_FORMAT = "png";
// 与 image-storage 的下载超时保持一致，避免接口挂起时节点一直停在生成中。
const IMAGE_REQUEST_TIMEOUT_MS = 10 * 60_000;
const IMAGE_SUBMIT_ATTEMPTS = 3;
const IMAGE_RETRY_DELAYS_MS = [1000, 2000];

const GEMINI_SUPPORTED_RATIOS = ["1:1", "1:4", "1:8", "2:3", "3:2", "3:4", "4:1", "4:3", "4:5", "5:4", "8:1", "9:16", "16:9", "21:9"];

function normalizeQuality(quality: string) {
    const value = quality.trim().toLowerCase();
    return IMAGE_QUALITY_VALUES.includes(value) ? value : undefined;
}

/** Only "transparent" is forwarded; any other value (incl. empty) means keep the default opaque background. */
function normalizeBackground(background: string | undefined) {
    return background?.trim().toLowerCase() === "transparent" ? "transparent" : undefined;
}

/** Map a bare ratio such as "1:1" to an explicit pixel dimension like "1024x1024". */
function resolveSize(ratio: string): string {
    const parsedRatio = parseImageRatio(ratio);
    const preset = imageSizePresets["1k"][ratio];
    if (preset) return preset;
    const isLandscape = parsedRatio.width >= parsedRatio.height;
    const longRatio = isLandscape ? parsedRatio.width / parsedRatio.height : parsedRatio.height / parsedRatio.width;
    const shortSide = DEFAULT_IMAGE_SHORT_SIDE;
    const longSide = Math.round((shortSide * longRatio) / IMAGE_SIZE_STEP) * IMAGE_SIZE_STEP;
    const width = isLandscape ? longSide : shortSide;
    const height = isLandscape ? shortSide : longSide;
    validateImageSize(width, height);
    return `${width}x${height}`;
}

function parseRatioValue(value: string) {
    const parts = value.split(":");
    if (parts.length !== 2) throw new Error(apiText("invalidImageSizeFormat"));
    const w = Number(parts[0]);
    const h = Number(parts[1]);
    if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) throw new Error(apiText("positiveImageRatio"));
    return { width: w, height: h };
}

function parseImageRatio(value: string) {
    const ratio = parseRatioValue(value);
    if (Math.max(ratio.width, ratio.height) / Math.min(ratio.width, ratio.height) > IMAGE_MAX_RATIO) throw new Error(apiText("imageRatioLimit"));
    return ratio;
}

function parseImageDimensions(value: string) {
    const match = value.match(/^(\d+)x(\d+)$/i);
    if (!match) return null;
    return { width: Number(match[1]), height: Number(match[2]) };
}

function validateImageSize(width: number, height: number) {
    if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) throw new Error(apiText("positiveImageDimensions"));
    if (width % IMAGE_SIZE_STEP !== 0 || height % IMAGE_SIZE_STEP !== 0) throw new Error(apiText("imageDimensionStep"));
    if (Math.max(width, height) > IMAGE_MAX_EDGE) throw new Error(apiText("imageEdgeLimit"));
    if (Math.max(width, height) / Math.min(width, height) > IMAGE_MAX_RATIO) throw new Error(apiText("imageRatioLimit"));
    const pixels = width * height;
    if (pixels < IMAGE_MIN_PIXELS || pixels > IMAGE_MAX_PIXELS) throw new Error(apiText("imagePixelLimit"));
}

function resolveRequestSize(size: string) {
    const value = size.trim();
    if (!value || value.toLowerCase() === "auto") return undefined;
    const dimensions = parseImageDimensions(value);
    if (dimensions) {
        validateImageSize(dimensions.width, dimensions.height);
        return `${dimensions.width}x${dimensions.height}`;
    }
    if (value.includes(":")) return resolveSize(value);
    throw new Error(apiText("invalidImageSizeFormat"));
}

function resolveGeminiImageConfig(config: AiConfig) {
    const value = config.size.trim();
    const dimensions = parseImageDimensions(value);
    const ratio = dimensions ? `${dimensions.width}:${dimensions.height}` : value;
    const aspectRatio = value && value.toLowerCase() !== "auto" ? closestGeminiAspectRatio(ratio) : undefined;
    const imageSize = resolveGeminiImageSize(dimensions);
    const image = { ...(aspectRatio ? { aspectRatio } : {}), ...(imageSize ? { imageSize } : {}) };
    return Object.keys(image).length ? { imageConfig: image } : {};
}

function closestGeminiAspectRatio(value: string) {
    const ratio = parseImageRatio(value);
    const target = ratio.width / ratio.height;
    return GEMINI_SUPPORTED_RATIOS.reduce((best, item) => {
        const current = parseRatioValue(item);
        const bestRatio = parseRatioValue(best);
        return Math.abs(current.width / current.height - target) < Math.abs(bestRatio.width / bestRatio.height - target) ? item : best;
    });
}

/** Gemini takes the resolution tier and the ratio separately; the tier comes from the size presets. */
function resolveGeminiImageSize(dimensions: { width: number; height: number } | null) {
    if (!dimensions) return undefined;
    const size = `${dimensions.width}x${dimensions.height}`;
    const scale = Object.keys(imageSizePresets).find((key) => Object.values(imageSizePresets[key]).includes(size));
    if (scale) return scale.toUpperCase();
    const edge = Math.max(dimensions.width, dimensions.height);
    if (edge <= 768) return "512";
    if (edge <= 1536) return "1K";
    if (edge <= 3072) return "2K";
    return "4K";
}

function resolveImageSource(item: unknown) {
    if (isRecord(item) && typeof item.b64_json === "string" && item.b64_json) {
        return `data:image/png;base64,${item.b64_json}`;
    }
    const source = typeof item === "string" ? item : isRecord(item) ? item.url : undefined;
    return typeof source === "string" && /^(https?:\/\/|data:image\/)/i.test(source.trim()) ? source.trim() : null;
}

function parseImagePayload(payload: ImageApiResponse) {
    const record = isRecord(payload) ? payload : undefined;
    if (typeof record?.code === "number" && record.code !== 0) {
        throw markImageError(readApiErrorMessage(record) || apiText("requestFailed"));
    }
    if (record?.error) throw markImageError(readApiErrorMessage(record) || apiText("requestFailed"));
    // Providers may return signed download URLs directly or inside an image list.
    const imageList = record?.data ?? record?.images ?? record?.results ?? payload;
    const images = (Array.isArray(imageList) ? imageList : [imageList])
        .map(resolveImageSource)
        .filter((value): value is string => Boolean(value))
        .map((dataUrl) => ({ id: nanoid(), dataUrl }));

    if (images.length === 0) {
        // Check whether the response contains data in an unrecognized format.
        const rawKeys = Object.keys(record || {}).filter((k) => k !== "code" && k !== "msg" && k !== "error");
        throw markImageError(rawKeys.length > 0
            ? apiText("unknownImageResponse", { fields: rawKeys.join(", ") })
            : apiText("noImageReturned"));
    }

    return images;
}

function readAxiosError(error: unknown, fallback: string) {
    if (axios.isCancel(error)) return apiText("requestCanceled");
    if (axios.isAxiosError(error)) {
        if (error.code === "ECONNABORTED" || error.code === "ETIMEDOUT") return apiText("imageTimeout");
        if (!error.response && error.code === "ERR_NETWORK") return apiText("networkFailed");
        const responseData = error.response?.data;
        // Prefer the API error from the response body.
        const apiMsg = readApiErrorMessage(responseData);
        if (apiMsg) return apiMsg;
        // Infer the error from the HTTP status when the response body has no usable message.
        const statusMsg = readStatusError(error.response?.status, fallback);
        if (statusMsg) return statusMsg;
        // Fall back to Axios's own error message.
        return error.message || fallback;
    }
    if (error instanceof DOMException && error.name === "AbortError") return apiText("requestCanceled");
    return error instanceof Error ? readApiErrorMessage(error.message) || error.message : fallback;
}

type ImageFailureKind = "retryable" | "definitive" | "uncertain";
type MarkedImageError = Error & { imageFailure?: ImageFailureKind };

function markImageError(message: string, kind: ImageFailureKind = "retryable") {
    const error = new Error(message) as MarkedImageError;
    error.imageFailure = kind;
    return error;
}

function imageFailureKind(error: unknown): ImageFailureKind {
    if (axios.isCancel(error) || (error instanceof DOMException && error.name === "AbortError")) return "uncertain";
    if (axios.isAxiosError(error)) {
        if (!error.response) return "uncertain";
        const proxyFailure = error.response.headers?.["x-infinite-canvas-ai-failure"];
        if (proxyFailure === "transport") return "uncertain";
        if (proxyFailure === "configuration") return "definitive";
        const status = error.response.status;
        return [401, 403, 404, 408, 409, 425, 429].includes(status) || status >= 500 ? "retryable" : "definitive";
    }
    const marked = (error as MarkedImageError | undefined)?.imageFailure;
    if (marked) return marked;
    const cause = (error as { cause?: unknown } | undefined)?.cause;
    return cause && cause !== error ? imageFailureKind(cause) : "uncertain";
}

function imageRequestConfigs(config: AiConfig, model: string) {
    const value = model || config.model || config.imageModel;
    const modelName = modelOptionName(value);
    const selected = resolveModelChannel(config, value);
    const matches = (channel: ModelChannel) => Boolean(channel.baseUrl.trim()) && channel.models.some((item) => item.name === modelName && item.capability === "image");
    const ordered = [selected, ...config.channels].filter((channel, index, list) => matches(channel) && list.findIndex((item) => item.id === channel.id) === index);
    return (ordered.length ? ordered : [selected]).map((channel) => resolveModelRequestConfig(config, encodeChannelModel(channel.id, modelName)));
}

function resolveRequestScript(config: AiConfig) {
    return resolveModelScript(config, config.channelId?.trim() ? encodeChannelModel(config.channelId, config.model) : config.model || config.imageModel);
}

async function withImageFailover<T>(config: AiConfig, model: string, options: RequestOptions | undefined, run: (config: AiConfig) => Promise<T>, attempts = IMAGE_SUBMIT_ATTEMPTS) {
    const configs = imageRequestConfigs(config, model);
    const delays = options?.retryDelaysMs?.length ? options.retryDelaysMs : IMAGE_RETRY_DELAYS_MS;
    for (let attempt = 1; attempt <= attempts; attempt += 1) {
        try {
            return await run(configs[(attempt - 1) % configs.length]);
        } catch (error) {
            if (options?.signal?.aborted || imageFailureKind(error) !== "retryable" || attempt >= attempts) throw error;
            notifyImageRetry();
            await delay(delays[Math.min(attempt - 1, delays.length - 1)], options?.signal);
        }
    }
    throw new Error(apiText("requestFailed"));
}

/** Batched browser requests cannot prove which images already succeeded, so only single-image calls retry. */
function browserImageAttempts(config: AiConfig) {
    return Math.abs(Number(config.count)) > 1 ? 1 : IMAGE_SUBMIT_ATTEMPTS;
}

function withSystemPrompt(config: AiConfig, prompt: string) {
    const systemPrompt = config.systemPrompt.trim();
    return systemPrompt ? `${systemPrompt}\n\n${prompt}` : prompt;
}

function geminiBaseUrl(config: Pick<AiConfig, "baseUrl">) {
    const normalizedBaseUrl = config.baseUrl.trim().replace(/\/+$/, "");
    const lowerBaseUrl = normalizedBaseUrl.toLowerCase();
    return lowerBaseUrl.endsWith("/v1") || lowerBaseUrl.endsWith("/v1beta") ? normalizedBaseUrl : `${normalizedBaseUrl}/v1beta`;
}

function geminiModelName(model: string) {
    return model.trim().replace(/^models\//, "");
}

function geminiApiUrl(config: Pick<AiConfig, "baseUrl" | "model"> & Partial<Pick<AiConfig, "channelId" | "apiFormat">>, action?: "generateContent" | "streamGenerateContent") {
    if (config.channelId) {
        const path = action ? `/models/${encodeURIComponent(geminiModelName(config.model))}:${action}` : "/models";
        return buildAiRequestUrl(config, path);
    }
    const baseUrl = geminiBaseUrl(config);
    if (!action) return withLocalProxy(`${baseUrl}/models`);
    return withLocalProxy(`${baseUrl}/models/${encodeURIComponent(geminiModelName(config.model))}:${action}`);
}

function geminiHeaders(config: Pick<AiConfig, "apiKey"> & Partial<Pick<AiConfig, "channelId">>) {
    return {
        ...(config.channelId ? {} : { "x-goog-api-key": config.apiKey }),
        "Content-Type": "application/json",
    };
}

function withSystemMessage<T extends ResponseInputMessage>(config: AiConfig, messages: T[]): ResponseInputMessage[] {
    const systemPrompt = config.systemPrompt.trim();
    return systemPrompt ? [{ role: "system" as const, content: systemPrompt }, ...messages] : messages;
}

function toResponseInput(messages: ResponseInputMessage[]): ResponseInputItem[] {
    return messages.flatMap((message): ResponseInputItem[] => {
        if ("type" in message) return [message];
        if (message.role === "tool") return [{ type: "function_call_output", call_id: message.tool_call_id, output: message.content }];
        return [{ role: message.role, content: toResponseContent(message.content || "") }];
    });
}

function toResponseContent(content: ResponseMessageContent): string | ResponseInputContent[] {
    if (!Array.isArray(content)) return String(content || "");
    return content.map((item) => (item.type === "text" ? { type: "input_text" as const, text: item.text } : { type: "input_image" as const, image_url: item.image_url.url }));
}

function toResponseTool(tool: ResponseFunctionTool): ResponseApiToolDefinition {
    return {
        type: "function",
        name: tool.function.name,
        description: tool.function.description,
        parameters: tool.function.parameters,
        strict: tool.function.strict,
    };
}

function parseToolResponse(payload: ResponseApiPayload): ToolResponseResult {
    const output = payload.output || [];
    const content =
        payload.output_text ||
        output
            .flatMap((item) => (item.type === "message" ? item.content || [] : []))
            .map((item) => item.text || "")
            .join("");
    const toolCalls = output
        .filter((item): item is Extract<ResponseApiOutputItem, { type?: "function_call" }> => item.type === "function_call")
        .map((item) => ({
            id: item.call_id || item.id || "",
            type: "function" as const,
            function: { name: item.name || "", arguments: item.arguments || "{}" },
        }))
        .filter((item) => item.id && item.function.name);
    return { content, toolCalls };
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function responseErrorMessage(value: unknown) {
    if (!isRecord(value)) return "";
    const error = isRecord(value.error) ? value.error : undefined;
    const response = isRecord(value.response) ? value.response : undefined;
    const responseError = response && isRecord(response.error) ? response.error : undefined;
    return stringValue(value.msg) || stringValue(error?.message) || stringValue(responseError?.message);
}

function stringValue(value: unknown) {
    return typeof value === "string" ? value : "";
}

function validateResponsePayload(payload: ResponseApiPayload) {
    if (typeof payload.code === "number" && payload.code !== 0) throw new Error(payload.msg || apiText("requestFailed"));
    if (payload.error?.message) throw new Error(payload.error.message);
}

function validateGeminiPayload(payload: GeminiPayload) {
    if (payload.error?.message) throw new Error(payload.error.message);
    if (payload.promptFeedback?.blockReason) throw new Error(apiText("geminiRejected", { reason: payload.promptFeedback.blockReason }));
}

async function readFetchError(response: Response, fallback: string) {
    const text = await response.text();
    if (!text) return readStatusError(response.status, fallback);
    try {
        return responseErrorMessage(JSON.parse(text)) || readStatusError(response.status, fallback);
    } catch {
        return text.slice(0, 300) || readStatusError(response.status, fallback);
    }
}

function consumeResponseStreamBlock(block: string, state: ResponseStreamState, onDelta?: (text: string) => void) {
    const data = block
        .split(/\r?\n/)
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5).replace(/^ /, ""))
        .join("\n")
        .trim();
    if (!data || data === "[DONE]") return;
    const event = JSON.parse(data) as Record<string, unknown>;
    const type = stringValue(event.type);
    const errorMessage = responseErrorMessage(event);
    if (errorMessage) state.error = errorMessage;
    if (type === "response.failed" || type === "response.incomplete") state.error = "文本模型响应未完整结束";
    if (type === "response.output_text.delta" && typeof event.delta === "string") {
        state.text += event.delta;
        onDelta?.(state.text);
    }
    if (type === "response.output_text.done" && !state.text && typeof event.text === "string") {
        state.text = event.text;
        onDelta?.(state.text);
    }
    if (type === "response.completed" && isRecord(event.response)) {
        state.payload = event.response as ResponseApiPayload;
        state.complete = !event.response.status || event.response.status === "completed";
    } else if (Array.isArray(event.output)) {
        state.payload = event as ResponseApiPayload;
    }
}

function consumeResponseStreamText(state: ResponseStreamState, text: string, onDelta?: (text: string) => void, flush = false) {
    state.buffer += text;
    for (;;) {
        const match = state.buffer.match(/\r?\n\r?\n/);
        if (!match) break;
        const index = match.index ?? 0;
        consumeResponseStreamBlock(state.buffer.slice(0, index), state, onDelta);
        state.buffer = state.buffer.slice(index + match[0].length);
    }
    if (flush && state.buffer.trim()) {
        consumeResponseStreamBlock(state.buffer, state, onDelta);
        state.buffer = "";
    }
}

async function requestStreamingResponse(config: AiConfig, body: Record<string, unknown>, onDelta?: (text: string) => void, options?: RequestOptions): Promise<ToolResponseResult> {
    const response = await fetch(buildAiRequestUrl(config, "/responses"), {
        method: "POST",
        headers: { ...aiHeaders(config, "application/json"), Accept: "text/event-stream" },
        body: JSON.stringify({ ...body, stream: true }),
        signal: options?.signal,
    });
    if (!response.ok) throw new Error(await readFetchError(response, apiText("requestFailed")));
    if (!response.body || response.headers.get("content-type")?.includes("application/json")) {
        const payload = (await response.json()) as ResponseApiPayload;
        validateResponsePayload(payload);
        return parseToolResponse(payload);
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    const state: ResponseStreamState = { buffer: "", text: "" };
    try {
        for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            consumeResponseStreamText(state, decoder.decode(value, { stream: true }), onDelta);
            if (state.error) throw new Error(state.error);
        }
        consumeResponseStreamText(state, decoder.decode(), onDelta, true);
        if (state.error) throw new Error(state.error);
        if (!state.complete || !state.payload) throw new Error("文本模型响应中断，请重试");
        validateResponsePayload(state.payload);
        const result = parseToolResponse(state.payload);
        return { ...result, content: state.text || result.content };
    } finally {
        await reader.cancel().catch(() => undefined);
        reader.releaseLock();
    }
}

function toGeminiBody(config: AiConfig, messages: ResponseInputMessage[], extra?: Record<string, unknown>) {
    const systemText = [
        config.systemPrompt.trim(),
        ...messages.flatMap((message) => (!("type" in message) && message.role === "system" ? [geminiTextContent(message.content)] : [])),
    ]
        .filter(Boolean)
        .join("\n\n");
    const contents = toGeminiContents(messages.filter((message) => ("type" in message ? true : message.role !== "system")));
    return {
        contents,
        ...(systemText ? { systemInstruction: { parts: [{ text: systemText }] } } : {}),
        ...extra,
    };
}

function toGeminiContents(messages: ResponseInputMessage[]): GeminiContent[] {
    const callNameById = new Map<string, string>();
    return messages.flatMap((message): GeminiContent[] => {
        if ("type" in message) {
            callNameById.set(message.call_id, message.name);
            return [{ role: "model", parts: [{ functionCall: { id: message.call_id, name: message.name, args: jsonObject(message.arguments) }, ...(message.thoughtSignature ? { thoughtSignature: message.thoughtSignature } : {}) }] }];
        }
        if (message.role === "tool") {
            const name = callNameById.get(message.tool_call_id) || "tool_result";
            return [{ role: "user", parts: [{ functionResponse: { id: message.tool_call_id, name, response: { result: jsonValue(message.content) } } }] }];
        }
        return [{ role: message.role === "assistant" ? "model" : "user", parts: toGeminiParts(message.content) }];
    });
}

function toGeminiParts(content: ResponseMessageContent): GeminiPart[] {
    if (!Array.isArray(content)) return [{ text: String(content || "") }];
    return content.map((item) => (item.type === "text" ? { text: item.text } : toGeminiImagePart(item.image_url.url)));
}

function toGeminiImagePart(url: string): GeminiPart {
    const match = url.match(/^data:([^;,]+);base64,(.+)$/);
    if (match) return { inlineData: { mimeType: match[1], data: match[2] } };
    return { fileData: { fileUri: url, mimeType: "image/png" } };
}

function geminiTextContent(content: ResponseMessageContent) {
    if (!Array.isArray(content)) return String(content || "");
    return content.map((item) => (item.type === "text" ? item.text : item.image_url.url)).join("\n");
}

function jsonObject(value: string): Record<string, unknown> {
    const parsed = jsonValue(value);
    return isRecord(parsed) ? parsed : {};
}

function jsonValue(value: string): unknown {
    try {
        return JSON.parse(value);
    } catch {
        return value;
    }
}

function toGeminiToolOptions(tools: ResponseFunctionTool[], toolChoice: ToolChoice) {
    if (!tools.length) return {};
    const functionDeclarations = tools.map((tool) => ({
        name: tool.function.name,
        description: tool.function.description,
        parameters: tool.function.parameters,
    }));
    const functionCallingConfig =
        typeof toolChoice === "object"
            ? { mode: "ANY", allowedFunctionNames: [toolChoice.name] }
            : { mode: toolChoice === "required" ? "ANY" : "AUTO" };
    return {
        tools: [{ functionDeclarations }],
        toolConfig: { functionCallingConfig },
    };
}

async function requestGeminiStreamingResponse(config: AiConfig, body: Record<string, unknown>, onDelta?: (text: string) => void, options?: RequestOptions): Promise<ToolResponseResult> {
    const response = await fetch(`${geminiApiUrl(config, "streamGenerateContent")}?alt=sse`, {
        method: "POST",
        headers: geminiHeaders(config),
        body: JSON.stringify(body),
        signal: options?.signal,
    });
    if (!response.ok) throw new Error(await readFetchError(response, apiText("requestFailed")));
    if (!response.body || response.headers.get("content-type")?.includes("application/json")) {
        const payload = (await response.json()) as GeminiPayload;
        return parseGeminiToolResponse(payload);
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    const state: GeminiStreamState = { buffer: "", text: "", toolCalls: [] };
    try {
        for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            consumeGeminiStreamText(state, decoder.decode(value, { stream: true }), onDelta);
            if (state.error) throw new Error(state.error);
        }
        consumeGeminiStreamText(state, decoder.decode(), onDelta, true);
        if (state.error) throw new Error(state.error);
        if (!state.complete) throw new Error("文本模型响应中断，请重试");
        return { content: state.text, toolCalls: state.toolCalls };
    } finally {
        await reader.cancel().catch(() => undefined);
        reader.releaseLock();
    }
}

function consumeGeminiStreamText(state: GeminiStreamState, text: string, onDelta?: (text: string) => void, flush = false) {
    state.buffer += text;
    for (;;) {
        const match = state.buffer.match(/\r?\n\r?\n/);
        if (!match) break;
        const index = match.index ?? 0;
        consumeGeminiStreamBlock(state.buffer.slice(0, index), state, onDelta);
        state.buffer = state.buffer.slice(index + match[0].length);
    }
    if (flush && state.buffer.trim()) {
        consumeGeminiStreamBlock(state.buffer, state, onDelta);
        state.buffer = "";
    }
}

function consumeGeminiStreamBlock(block: string, state: GeminiStreamState, onDelta?: (text: string) => void) {
    const data = block
        .split(/\r?\n/)
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5).replace(/^ /, ""))
        .join("\n")
        .trim();
    if (!data || data === "[DONE]") return;
    const payload = JSON.parse(data) as GeminiPayload;
    const result = parseGeminiToolResponse(payload);
    if (result.content) {
        state.text += result.content;
        onDelta?.(state.text);
    }
    state.toolCalls.push(...result.toolCalls);
    const finishReason = payload.candidates?.[0]?.finishReason;
    if (finishReason === "STOP") state.complete = true;
    else if (finishReason) state.error = "文本模型响应未完整结束";
}

function parseGeminiToolResponse(payload: GeminiPayload): ToolResponseResult {
    validateGeminiPayload(payload);
    const parts = payload.candidates?.flatMap((candidate) => candidate.content?.parts || []) || [];
    const content = parts.map((part) => part.text || "").join("");
    const toolCalls = parts
        .map((part) => part.functionCall)
        .filter((call): call is NonNullable<GeminiPart["functionCall"]> => Boolean(call?.name))
        .map((call) => {
            const part = parts.find((item) => item.functionCall === call);
            const thoughtSignature = part?.thoughtSignature || part?.thought_signature;
            return {
                id: call.id || nanoid(),
                type: "function" as const,
                function: { name: call.name || "", arguments: JSON.stringify(call.args || {}) },
                ...(thoughtSignature ? { thoughtSignature } : {}),
            };
        });
    return { content, toolCalls };
}

async function requestGeminiImages(config: AiConfig, prompt: string, references: ReferenceImage[], count: number, options?: RequestOptions) {
    const requests = Array.from({ length: count }, () => requestGeminiImagesOnce(config, prompt, references, options));
    return (await Promise.all(requests)).flat();
}

async function requestGeminiImagesOnce(config: AiConfig, prompt: string, references: ReferenceImage[], options?: RequestOptions) {
    const parts: GeminiPart[] = [{ text: prompt }];
    for (const image of references) {
        parts.push(toGeminiImagePart(await imageToDataUrl(image)));
    }
    const response = await axios.post<GeminiPayload>(
        geminiApiUrl(config, "generateContent"),
        {
            ...toGeminiBody(config, [{ role: "user", content: prompt }], { generationConfig: { responseModalities: ["TEXT", "IMAGE"], ...resolveGeminiImageConfig(config) } }),
            contents: [{ role: "user", parts }],
        },
        { headers: geminiHeaders(config), signal: options?.signal, timeout: IMAGE_REQUEST_TIMEOUT_MS },
    );
    return parseGeminiImagePayload(response.data);
}

const ATLAS_SEEDREAM_SIZES = ["2048*2048", "2368*1776", "1776*2368", "2816*1584", "1584*2816", "2496*1664", "1664*2496", "3136*1344", "1024*1024", "1536*1536", "1776*1328", "1328*1776", "2048*1152", "1152*2048"];

const ATLAS_RATIOS: Record<string, { ratios: string[]; resolutions: string[]; maxImages: number; base64: boolean }> = {
    "google/nano-banana-": { ratios: ["1:1", "3:2", "2:3", "3:4", "4:3", "4:5", "5:4", "9:16", "16:9", "21:9"], resolutions: ["1k", "2k", "4k"], maxImages: 10, base64: true },
    "xai/grok-imagine-image-": { ratios: ["1:1", "3:4", "4:3", "9:16", "16:9", "2:3", "3:2", "9:20", "20:9"], resolutions: ["1k", "2k"], maxImages: 0, base64: true },
};

const ATLAS_PIXEL_MODELS: Array<{ prefix: string; format: string; max: number; maxImages: number; sizes?: string[]; base64: boolean }> = [
    { prefix: "bytedance/seedream-", format: "*", max: 4096, maxImages: 10, sizes: ATLAS_SEEDREAM_SIZES, base64: true },
    { prefix: "black-forest-labs/flux-", format: "*", max: 2048, maxImages: 8, base64: true },
    { prefix: "qwen-image-", format: "*", max: 2048, maxImages: 0, base64: false },
    { prefix: "openai/gpt-image-", format: "x", max: 4096, maxImages: 16, base64: false },
];

const ATLAS_GPT_QUALITY = ["auto", "low", "medium", "high", "xhigh", "max"];

/** 按目标尺寸选最接近比例的取值；比例相同时比较总像素，避免静默升到更贵的档位。 */
function atlasClosest(value: string, options: string[], separator: string) {
    const [width, height] = value.split("x").map(Number);
    const distance = (option: string) => {
        const [candidateWidth, candidateHeight] = option.split(separator).map(Number);
        return Math.abs(candidateWidth / candidateHeight - width / height);
    };
    return options.reduce((best, option) => {
        const difference = distance(option) - distance(best);
        if (Math.abs(difference) > 1e-9) return difference < 0 ? option : best;
        if (separator === ":") return best;
        const pixels = (item: string) => item.split(separator).map(Number).reduce((a, b) => a * b, 1);
        return Math.abs(pixels(option) - width * height) < Math.abs(pixels(best) - width * height) ? option : best;
    });
}

function atlasPixelSize(size: string, separator: string, max: number) {
    const [width, height] = size.split("x").map(Number);
    const scale = Math.min(1, max / Math.max(width, height));
    const round = (value: number) => Math.max(256, Math.round((value * scale) / 8) * 8);
    return `${round(width)}${separator}${round(height)}`;
}

function atlasData<T>(payload: { code?: number | string; data?: T; error?: unknown; msg?: string; message?: string }) {
    if (payload.code !== undefined && !["0", "200"].includes(String(payload.code))) {
        throw markImageError(payload.message || payload.msg || apiText("requestFailed"));
    }
    if (payload.error) throw markImageError(readApiErrorMessage(payload.error) || apiText("requestFailed"));
    return payload.data;
}

/** AtlasCloud 各模型参数由模型 schema 决定，只对已核对过的模型家族发送可选字段。 */
function atlasImageBody(config: AiConfig, prompt: string, dataUrls: string[]) {
    const model = config.model;
    const modelType = model.endsWith("/text-to-image") ? "text-to-image" : model.endsWith("/edit") ? "edit" : model.endsWith("/reference-to-image") ? "reference-to-image" : "";
    if (!modelType) throw markImageError("AtlasCloud 该模型的生成类型尚未适配", "definitive");
    const ratioFamily = Object.entries(ATLAS_RATIOS).find(([prefix]) => model.startsWith(prefix));
    const pixelFamily = ATLAS_PIXEL_MODELS.find((entry) => model.startsWith(entry.prefix));
    if (!ratioFamily && !pixelFamily) throw markImageError("该 AtlasCloud 图像模型的参数尚未适配", "definitive");
    const maxImages = ratioFamily ? ratioFamily[1].maxImages : pixelFamily!.maxImages;
    if (modelType === "text-to-image" && dataUrls.length) throw markImageError("该 AtlasCloud 文生图模型不接受参考图", "definitive");
    if (dataUrls.length && !maxImages) throw markImageError("该 AtlasCloud 模型不支持参考图", "definitive");
    if (dataUrls.length > maxImages) throw markImageError(`该 AtlasCloud 模型最多支持 ${maxImages} 张参考图`, "definitive");
    if (modelType === "edit" && !dataUrls.length) throw markImageError("该 AtlasCloud 图生图模型需要参考图", "definitive");
    const base64 = ratioFamily ? ratioFamily[1].base64 : pixelFamily!.base64;
    const common = { model, prompt, ...(base64 ? { enable_base64_output: true } : {}), ...(dataUrls.length ? { images: dataUrls } : {}) };
    const target = resolveRequestSize(config.size);
    if (ratioFamily) {
        const ratio = target ? atlasClosest(target, ratioFamily[1].ratios, ":") : undefined;
        const longSide = target ? Math.max(...target.split("x").map(Number)) : 0;
        const resolution = !target ? undefined : longSide >= 3000 ? ratioFamily[1].resolutions[ratioFamily[1].resolutions.length - 1] : longSide >= 1600 ? "2k" : "1k";
        return { ...common, output_format: "png", ...(ratio ? { aspect_ratio: ratio } : {}), ...(resolution ? { resolution } : {}) };
    }
    const family = pixelFamily!;
    const pixel = target ? atlasPixelSize(target, family.format, family.max) : undefined;
    const size = family.sizes ? (target ? atlasClosest(target, family.sizes, "*") : undefined) : pixel;
    if (family.prefix === "bytedance/seedream-") {
        const transparent = normalizeBackground(config.background) === "transparent" && dataUrls.length === 1;
        return { ...common, output_format: "png", ...(size ? { size } : {}), ...(transparent ? { background: "transparent" } : {}) };
    }
    const quality = normalizeQuality(config.quality);
    const gptQuality = quality && ATLAS_GPT_QUALITY.includes(quality) ? quality : undefined;
    const background = normalizeBackground(config.background);
    const gptBackground = background && ["opaque", "transparent"].includes(background) ? background : undefined;
    return { ...common, output_format: "png", ...(size ? { size } : {}), ...(gptQuality ? { quality: gptQuality } : {}), ...(gptBackground ? { background: gptBackground } : {}) };
}

/** 兼容 AtlasCloud 的 data URL、裸 base64 与公网地址三种返回；裸 base64 交给下游按真实字节嗅探类型。 */
function atlasOutput(value: unknown): string {
    if (typeof value !== "string" || !value) return "";
    if (value.startsWith("data:")) return value;
    if (/^https:\/\//i.test(value)) return value;
    if (!/^[a-z0-9+/=\r\n]+$/i.test(value)) return "";
    return `data:application/octet-stream;base64,${value.replace(/\s+/g, "")}`;
}

async function requestAtlasImageOnce(config: AiConfig, prompt: string, dataUrls: string[], options?: RequestOptions) {
    const timeoutSignal = AbortSignal.timeout(180_000);
    const signal = options?.signal ? AbortSignal.any([options.signal, timeoutSignal]) : timeoutSignal;
    const body = atlasImageBody(config, prompt, dataUrls);
    try {
        const submitted = await axios.post<{ code?: number | string; data?: { id?: string }; error?: unknown; msg?: string; message?: string }>(
            buildAiRequestUrl(config, "/model/generateImage"), body,
            { headers: aiHeaders(config, "application/json"), signal },
        );
        const task = atlasData(submitted.data);
        if (!task || typeof task.id !== "string" || !task.id) throw markImageError("AtlasCloud 未返回预测任务 ID");

        for (;;) {
            signal.throwIfAborted();
            const response = await axios.get<{ code?: number | string; data?: { status?: string; outputs?: unknown[]; error?: unknown }; error?: unknown; msg?: string; message?: string }>(
                buildAiRequestUrl(config, `/model/prediction/${encodeURIComponent(task.id)}`),
                { headers: aiHeaders(config), signal },
            );
            const state = atlasData(response.data);
            if (state?.status === "failed") {
                throw markImageError(readApiErrorMessage(state.error) || apiText("requestFailed"), "definitive");
            }
            if (state?.status === "completed") {
                const output = atlasOutput(state.outputs?.[0]);
                if (!output) throw markImageError("AtlasCloud 已完成但未返回可保存的图片");
                return [{ id: nanoid(), dataUrl: output }];
            }
            await delay(2000, signal);
        }
    } catch (error) {
        if (options?.signal?.aborted) throw markImageError("AtlasCloud 图片任务已取消");
        if (timeoutSignal.aborted) throw markImageError("AtlasCloud 图片生成超过 180 秒");
        throw error;
    }
}

async function requestAtlasImages(config: AiConfig, prompt: string, dataUrls: string[], count: number, options?: RequestOptions) {
    return (await Promise.all(Array.from({ length: count }, () => requestAtlasImageOnce(config, prompt, dataUrls, options)))).flat();
}

const GEMINI_DEFINITIVE_FINISH_REASONS = new Set([
    "SAFETY",
    "IMAGE_SAFETY",
    "PROHIBITED_CONTENT",
    "IMAGE_PROHIBITED_CONTENT",
    "RECITATION",
    "IMAGE_RECITATION",
    "BLOCKLIST",
    "SPII",
]);

function parseGeminiImagePayload(payload: GeminiPayload) {
    if (payload.error?.message) throw markImageError(payload.error.message);
    if (payload.promptFeedback?.blockReason) throw markImageError(apiText("geminiRejected", { reason: payload.promptFeedback.blockReason }), "definitive");
    const images =
        payload.candidates
            ?.flatMap((candidate) => candidate.content?.parts || [])
            .map((part) => {
                const inlineData = part.inlineData || (part.inline_data ? { mimeType: part.inline_data.mimeType || part.inline_data.mime_type, data: part.inline_data.data } : undefined);
                if (inlineData?.data) return `data:${inlineData.mimeType || "image/png"};base64,${inlineData.data}`;
                return part.fileData?.fileUri || null;
            })
            .filter((value): value is string => Boolean(value))
            .map((dataUrl) => ({ id: nanoid(), dataUrl })) || [];
    if (!images.length) {
        const blockedFinish = payload.candidates
            ?.map((candidate) => (typeof (candidate as { finishReason?: unknown }).finishReason === "string" ? (candidate as { finishReason: string }).finishReason.trim().toUpperCase() : ""))
            .find((reason) => reason && GEMINI_DEFINITIVE_FINISH_REASONS.has(reason));
        if (blockedFinish) throw markImageError(apiText("geminiRejected", { reason: blockedFinish }), "definitive");
        throw markImageError(apiText("geminiNoImage"));
    }
    return images;
}

export async function requestScriptImage(config: AiConfig, prompt: string, references: ReferenceImage[] = [], options?: RequestOptions & { workspaceId: string; beforeRun: () => void }) {
    const requestConfig = resolveModelRequestConfig(config, config.model || config.imageModel);
    if (!resolveRequestScript(requestConfig)) throw new Error("生成脚本已变化，请重新确认");
    return references.length ? requestEditOnce(requestConfig, prompt, references, options) : requestGenerationOnce(requestConfig, prompt, options);
}

export async function requestGeneration(config: AiConfig, prompt: string, options?: RequestOptions) {
    try {
        return await withImageFailover(config, config.model || config.imageModel, options, (requestConfig) => requestGenerationOnce(requestConfig, prompt, options), browserImageAttempts(config));
    } catch (error) {
        throw new Error(readAxiosError(error, apiText("requestFailed")));
    }
}

async function requestGenerationOnce(config: AiConfig, prompt: string, options?: RequestOptions) {
    const n = Math.max(1, Math.min(15, Math.floor(Math.abs(Number(config.count)) || 1)));
    const script = resolveRequestScript(config);
    if (script) {
        const background = normalizeBackground(config.background);
        const result = await runModelPlugin({
            capability: "image",
            script,
            config,
            prompt: withSystemPrompt(config, prompt),
            images: [],
            params: { size: resolveRequestSize(config.size), resolution: inferMediaScale(config.size), quality: normalizeQuality(config.quality), count: n, ...(background ? { background } : {}) },
            signal: options?.signal,
        });
        return normalizePluginImages(result).map((dataUrl) => ({ id: nanoid(), dataUrl }));
    }
    if (config.apiFormat === "gemini") return requestGeminiImages(config, prompt, [], n, options);
    if (config.apiFormat === "atlas") return requestAtlasImages(config, withSystemPrompt(config, prompt), [], n, options);
    const quality = normalizeQuality(config.quality);
    const requestSize = resolveRequestSize(config.size);
    const background = normalizeBackground(config.background);
    const response = await axios.post<ImageApiResponse>(
        buildAiRequestUrl(config, "/images/generations"),
        {
            model: config.model,
            prompt: withSystemPrompt(config, prompt),
            n,
            ...(quality ? { quality } : {}),
            ...(requestSize ? { size: requestSize } : {}),
            ...(background ? { background } : {}),
            // gpt-image models reject response_format; they always return b64.
            ...(/gpt-image/.test(config.model) ? {} : { response_format: "b64_json" }),
            output_format: IMAGE_OUTPUT_FORMAT,
        },
        {
            headers: aiHeaders(config, "application/json"),
            signal: options?.signal,
            timeout: IMAGE_REQUEST_TIMEOUT_MS,
        },
    );
    return parseImagePayload(response.data);
}

export async function requestEdit(config: AiConfig, prompt: string, references: ReferenceImage[], options?: RequestOptions) {
    try {
        return await withImageFailover(config, config.model || config.imageModel, options, (requestConfig) => requestEditOnce(requestConfig, prompt, references, options), browserImageAttempts(config));
    } catch (error) {
        throw new Error(readAxiosError(error, apiText("requestFailed")));
    }
}

async function requestEditOnce(config: AiConfig, prompt: string, references: ReferenceImage[], options?: RequestOptions & { workspaceId?: string; beforeRun?: () => void }) {
    const n = Math.max(1, Math.min(15, Math.floor(Math.abs(Number(config.count)) || 1)));
    const requestPrompt = buildImageReferencePromptText(prompt, references);
    const script = resolveRequestScript(config);
    if (script) {
        const refs = await Promise.all(references.map((image) => imageToDataUrl(image, options)));
        options?.beforeRun?.();
        const quality = normalizeQuality(config.quality);
        const requestSize = resolveRequestSize(config.size);
        const background = normalizeBackground(config.background);
        const result = await runModelPlugin({
            capability: "image",
            script,
            config,
            prompt: withSystemPrompt(config, requestPrompt),
            images: refs,
            params: { size: requestSize, resolution: inferMediaScale(config.size), quality, count: n, ...(background ? { background } : {}) },
            signal: options?.signal,
        });
        return normalizePluginImages(result).map((dataUrl) => ({ id: nanoid(), dataUrl }));
    }
    if (config.apiFormat === "gemini") return requestGeminiImages(config, requestPrompt, references, n, options);
    if (config.apiFormat === "atlas") {
        const dataUrls = (await Promise.all(references.map((image) => imageToDataUrl(image, options)))).filter((url) => url.startsWith("data:"));
        if (dataUrls.length !== references.length) throw markImageError("AtlasCloud 参考图读取失败", "definitive");
        return requestAtlasImages(config, withSystemPrompt(config, requestPrompt), dataUrls, n, options);
    }

    const quality = normalizeQuality(config.quality);
    const requestSize = resolveRequestSize(config.size);
    const background = normalizeBackground(config.background);
    if (config.apiFormat === "ark") {
        const refs = await Promise.all(references.map((image) => imageToDataUrl(image)));
        const response = await axios.post<ImageApiResponse>(
            buildAiRequestUrl(config, "/images/generations"),
            {
                model: config.model,
                prompt: withSystemPrompt(config, requestPrompt),
                n,
                response_format: "b64_json",
                output_format: IMAGE_OUTPUT_FORMAT,
                image: refs,
                ...(quality ? { quality } : {}),
                ...(requestSize ? { size: requestSize } : {}),
                ...(background ? { background } : {}),
            },
            {
                headers: aiHeaders(config, "application/json"),
                signal: options?.signal,
                timeout: IMAGE_REQUEST_TIMEOUT_MS,
            },
        );
        return parseImagePayload(response.data);
    }

    const formData = new FormData();
    formData.set("model", config.model);
    formData.set("prompt", withSystemPrompt(config, requestPrompt));
    formData.set("n", String(n));
    // gpt-image models reject response_format; they always return b64.
    if (!/gpt-image/.test(config.model)) {
        formData.set("response_format", "b64_json");
    }
    formData.set("output_format", IMAGE_OUTPUT_FORMAT);
    if (quality) {
        formData.set("quality", quality);
    }
    if (requestSize) {
        formData.set("size", requestSize);
    }
    if (background) {
        formData.set("background", background);
    }
    const files = await Promise.all(references.map(async (image) => dataUrlToFile({ ...image, dataUrl: await imageToDataUrl(image) })));
    const imageField = files.length > 1 ? "image[]" : "image";
    files.forEach((file) => formData.append(imageField, file));

    const response = await axios.post<ImageApiResponse>(buildAiRequestUrl(config, "/images/edits"), formData, { headers: aiHeaders(config), signal: options?.signal, timeout: IMAGE_REQUEST_TIMEOUT_MS });
    return parseImagePayload(response.data);
}

export async function requestTextTools(config: AiConfig, messages: ResponseInputMessage[], tools: ResponseFunctionTool[], options?: { signal?: AbortSignal; onDelta?: (text: string) => void }) {
    const model = config.model || config.textModel;
    if (resolveModelScript(config, model)) throw new Error(i18n.t("channelAssistant.textToolsUnsupported"));
    const requestConfig = resolveModelRequestConfig(config, model);
    if (requestConfig.apiFormat === "gemini") {
        return requestGeminiStreamingResponse(requestConfig, toGeminiBody(requestConfig, messages, toGeminiToolOptions(tools, "auto")), options?.onDelta, options);
    }
    if (requestConfig.apiFormat === "atlas") throw new Error("AtlasCloud 当前仅支持图片生成");
    if (requestConfig.textProtocol === "chat-completions") {
        return requestChatTools(requestConfig, withSystemMessage(requestConfig, messages), tools, options?.onDelta, options?.signal);
    }
    if (requestConfig.textProtocol === "anthropic") {
        return requestAnthropicTools(requestConfig, withSystemMessage(requestConfig, messages), tools, options?.onDelta, options?.signal);
    }
    return requestStreamingResponse(requestConfig, {
        model: requestConfig.model,
        input: toResponseInput(withSystemMessage(requestConfig, messages)),
        ...(tools.length ? { tools: tools.map(toResponseTool), tool_choice: "auto" } : {}),
        ...(requestConfig.reasoningEffort === "auto" ? {} : { reasoning: { effort: requestConfig.reasoningEffort } }),
    }, options?.onDelta, options);
}

export async function requestImageQuestion(config: AiConfig, messages: AiTextMessage[], onDelta: (text: string) => void, options?: RequestOptions) {
    const requestConfig = resolveModelRequestConfig(config, config.model || config.textModel);
    const script = resolveModelScript(config, config.model || config.textModel);
    if (script) {
        try {
            const answer = await runModelPlugin<string>({
                capability: "text",
                script,
                config: requestConfig,
                messages: withSystemMessage(requestConfig, messages),
                signal: options?.signal,
                onDelta,
            });
            const text = String(answer ?? "").trim() || apiText("noContent");
            if (text === apiText("noContent")) onDelta(text);
            return text;
        } catch (error) {
            throw new Error(readAxiosError(error, apiText("requestFailed")));
        }
    }
    if (requestConfig.apiFormat === "atlas") throw new Error("AtlasCloud 当前仅支持图片生成");
    try {
        if (requestConfig.apiFormat !== "gemini" && requestConfig.textProtocol !== "responses") {
            const answer = (await requestTextTools(config, messages, [], { signal: options?.signal, onDelta })).content || apiText("noContent");
            if (answer === apiText("noContent")) onDelta(answer);
            return answer;
        }
        if (requestConfig.apiFormat === "gemini") {
            const answer = (await requestGeminiStreamingResponse(requestConfig, toGeminiBody(requestConfig, messages), onDelta, options)).content || apiText("noContent");
            if (answer === apiText("noContent")) onDelta(answer);
            return answer;
        }
        const answer = (await requestStreamingResponse(requestConfig, {
            model: requestConfig.model,
            input: toResponseInput(withSystemMessage(requestConfig, messages)),
            ...(requestConfig.reasoningEffort === "auto" ? {} : { reasoning: { effort: requestConfig.reasoningEffort } }),
        }, onDelta, options)).content || apiText("noContent");
        if (answer === apiText("noContent")) onDelta(answer);
        return answer;
    } catch (error) {
        throw new Error(readAxiosError(error, apiText("requestFailed")));
    }
}

export async function fetchImageModels(config: Pick<AiConfig, "baseUrl" | "apiKey" | "apiFormat"> & Partial<Pick<AiConfig, "channelId">>) {
    try {
        if (config.apiFormat === "gemini") {
            const response = await axios.get<GeminiPayload>(geminiApiUrl({ ...defaultGeminiConfig, ...config }), { headers: geminiHeaders({ ...defaultGeminiConfig, ...config }) });
            validateGeminiPayload(response.data);
            return (response.data.models || [])
                .map((model) => model.name?.replace(/^models\//, ""))
                .filter((id): id is string => Boolean(id))
                .sort((a, b) => a.localeCompare(b));
        }
        if (config.apiFormat === "atlas") {
            const response = await axios.get<{ data?: Array<{ model?: string; type?: string }>; error?: { message?: string } }>(buildAiRequestUrl(config, "/models"), {
                headers: config.channelId ? undefined : { Authorization: `Bearer ${config.apiKey}` },
            });
            const models = atlasData<Array<{ model?: string; type?: string }>>(response.data);
            if (!Array.isArray(models)) throw markImageError(apiText("modelReadFailed"));
            return models
                .filter((model) => model.type === "Image")
                .map((model) => model.model)
                .filter((id): id is string => Boolean(id))
                .sort((a, b) => a.localeCompare(b));
        }
        const response = await axios.get<{ data?: Array<{ id?: string }>; error?: { message?: string } }>(buildAiRequestUrl(config, "/models"), {
            headers: config.channelId ? undefined : { Authorization: `Bearer ${config.apiKey}` },
        });
        return (response.data.data || [])
            .map((model) => model.id)
            .filter((id): id is string => Boolean(id))
            .sort((a, b) => a.localeCompare(b));
    } catch (error) {
        throw new Error(readAxiosError(error, apiText("modelReadFailed")));
    }
}

export async function fetchChannelModels(channel: ModelChannel) {
    return fetchImageModels({ channelId: channel.id, baseUrl: channel.baseUrl, apiKey: channel.apiKey, apiFormat: channel.apiFormat });
}

const defaultGeminiConfig: Pick<AiConfig, "baseUrl" | "apiKey" | "apiFormat" | "model" | "systemPrompt"> = {
    baseUrl: "https://generativelanguage.googleapis.com",
    apiKey: "",
    apiFormat: "gemini",
    model: "",
    systemPrompt: "",
};
